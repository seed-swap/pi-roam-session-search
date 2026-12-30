import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
	awaitWithContext,
	type Ctx,
	invalid,
	type JsonValue,
	Locate,
	NOT_ASKED,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	SelectionList,
	type SessionId,
	sessionOf,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Margins } from "janbam-notes/contract";
import { StoreReader, StoreUnavailable } from "./database.ts";
import type { Disclosure } from "./disclosure.ts";
import { best, type Lookup, type Passage, passages } from "./evidence.ts";
import { keywords, matches } from "./matches.ts";
import { pageText, readPage } from "./pages.ts";
import { picture } from "./picture.ts";
import { finderPlugin } from "./plugin.ts";
import type { FindArgs, ReadArgs } from "./reader-contract.ts";
import { snapshot } from "./snapshot.ts";
import { overview, volume } from "./volume.ts";

/** Server workspace facts only, never a worker-routed AgentConversation. */
export const Sessions = finderPlugin.selection("reader-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	sort: [],
});
/** Missing and inaccessible ids must be indistinguishable. */
function unavailable(): never {
	throw invalid("args", "No unique readable session. Check the id or use a longer prefix.");
}
/** An agent can choose the target, never the source of authority. */
export type Request =
	| ({ kind: "evidence"; hosted?: boolean } & Lookup)
	| { kind: "picture"; session?: string; spacing?: "tokens" | "equal" }
	| ({ kind: "find" } & FindArgs)
	| { kind: "map"; session?: string }
	| ({ kind: "read" } & ReadArgs);
/** No worker store yet is an empty session, not a reason to create a database. */
async function open(
	reader: StoreReader,
	file: string,
	signal: AbortSignal | undefined,
	mode: "words" | "hosted" | "reader",
) {
	try {
		await stat(file);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new StoreUnavailable();
	}
	return snapshot(file, { signal, messagesOnly: mode === "words", hosted: mode === "hosted", reader });
}
/** Compare workspace ids rather than project titles. */
async function project(ctx: Ctx<PiRoamPrincipal>, workspace: SessionId) {
	const hold = await ctx.get(Locate, { ...NOT_ASKED, workspace });
	try {
		const a = hold.located.value;
		return a.kind === "ready" ? a.path.findLast((p) => p.kind === Project.name)?.workspace : undefined;
	} finally {
		hold.release();
	}
}
/** Limit simultaneous whole-network reads, never queue a stale authorization. */
let scans = 0,
	readers = 0;
const waiting = new Set<() => void>();
/** Reserve capacity synchronously when woken; an impatient caller leaves no job behind. */
async function reserve(across: boolean, signal?: AbortSignal) {
	// Avoid provisioning a timer and cancellation listeners on the common path.
	const claim = () => {
		if (readers >= 6 || (across && scans >= 2)) return false;
		readers++;
		if (across) scans++;
		return true;
	};
	signal?.throwIfAborted();
	if (claim()) return;
	const deadline = AbortSignal.timeout(15000);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	await new Promise<void>((resolve, reject) => {
		const cancel = () => {
			waiting.delete(tryStart);
			reject(signal?.reason ?? invalid("args", "Readers busy. Retry shortly."));
		};
		const tryStart = () => {
			if (stop.aborted) return cancel();
			if (!claim()) return;
			waiting.delete(tryStart);
			stop.removeEventListener("abort", cancel);
			resolve();
		};
		waiting.add(tryStart);
		stop.addEventListener("abort", cancel, { once: true });
		tryStart();
	});
}
/** Only active requests may own a SQLite thread. */
export async function explore(
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	access: Disclosure,
	own: SessionId | null,
	request: Request,
) {
	const across = (request.kind === "find" || request.kind === "evidence") && !request.session;
	await reserve(across, ctx.abortSignal);
	const reader = new StoreReader();
	try {
		return await run(ctx, runtime, access, own, request, reader);
	} finally {
		if (across) scans--;
		readers--;
		void reader.dispose();
		for (const next of waiting) next();
	}
}
/** Resolve only authorized prefixes and hold through serialization, including failures. */
async function run(
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	access: Disclosure,
	own: SessionId | null,
	request: Request,
	reader: StoreReader,
): Promise<JsonValue> {
	const across = (request.kind === "find" || request.kind === "evidence") && !request.session;
	if (across && request.kind === "find" && (request.in === "tools" || request.branch))
		throw invalid("args", 'Give a session id or "here".');
	const prefix = across ? "" : request.session === "here" ? own : (request.session ?? own);
	const list = await ctx.get(SelectionList, {
		screen: finderPlugin.id("reader"),
		selection: Sessions.name,
		workspace: PI_WORKSPACE,
	});
	const watch = await list.list.watch(ctx);
	watch.start(async () => {});
	const candidates = new Map<SessionId, SessionSummary | null>();
	try {
		while (list.list.value.moreAfter) await list.more(ctx);
		for (const row of list.list.value.rows) {
			const id = sessionOf(row.row as WorkspaceId);
			if (prefix !== null && id.startsWith(prefix)) candidates.set(id, row.summary as SessionSummary | null);
		}
	} finally {
		await watch.stop();
	}
	await access.hold(candidates.keys(), ctx.abortSignal);
	const ids = [...candidates.keys()].filter((id) => access.read(id));
	if (!across && ids.length !== 1) {
		if (request.kind === "evidence") return [];
		unavailable();
	}

	const withNotes = runtime.plugins
		.rows()
		.applied()
		.kinds.server?.some((s) => s.name === "janbam.notes");
	// A missing or upgrading Notes server must not strand the reader on a Chord hold.
	const terms =
		request.kind === "find" || (request.kind === "evidence" && request.query) ? keywords(request.query!) : [];
	const limit = () => withAbortSignal(AbortSignal.timeout(1500), ctx);
	let annotations = withNotes
		? await awaitWithContext(ctx.get(Margins, {}), limit()).catch(() => undefined)
		: undefined;
	// A note may have been edited in another session. Keep those live permits too, even on a single-session read.
	const dependencies = new Map<SessionId, SessionId[]>();
	const authorized = (session: SessionId) =>
		access.read(session) && dependencies.get(session)?.every((id) => access.read(id));
	// Only the server's hosted lookup enables tool excerpts. Words stays local and messages-only.
	const projection =
		request.kind === "evidence"
			? request.hosted && (request.query || request.around)
				? "hosted"
				: "words"
			: request.kind === "read" && request.thinking && (request.detail === "tools" || request.detail === "full")
				? "recorded"
				: "reader";
	const load = async (session: SessionId, title: string) => {
		ctx.abortSignal?.throwIfAborted();
		const limited = limit();
		const margins = annotations
			? await awaitWithContext(annotations.get({ session, title }, limited), limited).catch(() => {
					annotations = undefined;
					return undefined;
				})
			: undefined;
		ctx.abortSignal?.throwIfAborted();
		if (margins) {
			await access.hold(
				margins.notes.flatMap((n) => n.writers),
				ctx.abortSignal,
			);
			margins.notes = margins.notes.filter((n) => n.writers.every((id) => access.read(id)));
			const visible = new Set(margins.notes.map((n) => n.note));
			margins.chapters = margins.chapters.map((c) =>
				c.result && !visible.has(c.result.note) ? { ...c, result: undefined } : c,
			);
		}
		dependencies.set(session, margins?.notes.flatMap((n) => n.writers) ?? []);
		const summary = candidates.get(session);
		const info = {
			session,
			title,
			summary: summary && "description" in summary ? String(summary.description ?? "") : "",
			state: summary?.busy ? "busy" : (summary?.run ?? "idle"),
		};

		const skip =
			across &&
			request.kind === "find" &&
			request.in === "notes" &&
			!margins?.notes.some((n) => terms.every((t) => t.test(`${n.headline}\n${n.text}`)));
		const data = skip
			? undefined
			: await open(
					reader,
					join(runtime.dataDir, "workers", session, "store.sqlite"),
					ctx.abortSignal,
					projection === "words" || (across && request.kind === "find")
						? "words"
						: projection === "hosted"
							? "hosted"
							: "reader",
				);
		return volume(
			info,
			data ?? { lines: [], shown: "1" as import("@earendil-works/pi-roam/v1/harness").ConversationKey, sources: {} },
			margins,
			projection,
		);
	};
	const error = (e: unknown) =>
		e instanceof StoreUnavailable
			? invalid("args", "Session store busy or unavailable. Retry shortly.")
			: invalid("args", "Unreadable or unknown transcript format. Check this Roam build before reading.");
	const session = ids[0]!;
	if (request.kind === "evidence") {
		const rows: Passage[] = [];
		const limit = request.limit ?? (request.query ? 10 : 30);
		for (const id of ids) {
			ctx.abortSignal?.throwIfAborted();
			const title = access.read(id)?.title;
			if (title === undefined) continue;
			try {
				const v = await load(id, title);
				const found = passages(v, request, terms);
				rows.push(...(request.query ? best(found, limit) : found.slice(0, limit)));
			} catch (e) {
				ctx.abortSignal?.throwIfAborted();
				if (!across) throw error(e);
			}
		}
		const open = rows.filter((r) => authorized(r.session));
		return request.query ? best(open, limit) : open.slice(0, limit);
	}
	if (request.kind === "find") {
		const limit = request.limit ?? 20;
		const home = across && own ? await project(ctx, own) : undefined;
		const groups = [];
		for (const id of ids) {
			ctx.abortSignal?.throwIfAborted();
			const title = access.read(id)?.title;
			if (title === undefined) continue;
			try {
				const local = across && home !== undefined && home === (await project(ctx, id));
				const v = await load(id, title);
				groups.push({
					id,
					local,
					hits: matches(v, request, terms, across && id === own).slice(0, limit),
					failed: false,
					annotations: v.annotations,
				});
			} catch (e) {
				ctx.abortSignal?.throwIfAborted();
				if (!across) {
					if (!access.read(id)) unavailable();
					if (request.branch && e instanceof Error && e.message.includes("Unknown branch")) throw e;
					throw error(e);
				}
				groups.push({ id, local: false, hits: [], failed: true, annotations: false });
			}
		}
		if (!across && !access.read(session)) unavailable();
		const visible = groups.filter((g) => authorized(g.id));
		const hits = visible
			.flatMap((g) => g.hits.map((h) => ({ ...h, local: g.local })))
			.sort(
				(a, b) => Number(!!a.question) - Number(!!b.question) || Number(b.local) - Number(a.local) || b.at - a.at,
			)
			.slice(0, limit);
		return JSON.parse(
			JSON.stringify({
				scope: across ? "readable sessions, this project first" : session,
				incomplete: visible.some((g) => g.failed || (!g.annotations && (!request.in || request.in === "notes"))),
				hits,
			}),
		);
	}
	const v = await load(session, access.read(session)?.title ?? unavailable()).catch((e) => {
		ctx.abortSignal?.throwIfAborted();
		if (!access.read(session)) unavailable();
		throw error(e);
	});
	if (!authorized(session)) unavailable();
	if (request.kind === "picture") {
		const image = await picture(v, request.spacing === "equal");
		if (!authorized(session)) unavailable();
		return image;
	}
	// Strip absent optional fields once at the JSON boundary.
	if (request.kind === "map") return JSON.parse(JSON.stringify(overview(v)));
	const { kind: _kind, ...args } = request;
	const page = readPage(v, args);
	return args.as === "text" ? pageText(page) : JSON.parse(JSON.stringify(page));
}
