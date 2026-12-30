import {
	type CallerKey,
	isChordError,
	Locate,
	NOT_ASKED,
	type Reference,
	type SessionId,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MessagesId, MessagesKind } from "@earendil-works/pi-roam/v1/agent-to-agent";
import { callerKey, Gives, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { facts } from "janbam-notes/facts";
import { configuredMember, type FinderConfig } from "./config.ts";
import type { ProtectionBook } from "./protection-book.ts";

/** A verified disclosure decision as it stands synchronously at the point of use. */
export type TranscriptRead = { title: string; protected: boolean };
/** Native access, location and membership holds that remain live until their owning scope closes. */
export type TranscriptPermit = { now(): TranscriptRead | null; release(): void };

/** Configured ceilings and the participant-managed room ledger share a single policy projection. */
export type Protection = {
	marked(scope: WorkspaceId): boolean;
	enrolled(scope: WorkspaceId, caller: CallerKey): boolean;
};

/** Server visibility identifies live agent things and networks, never the right to read protected evidence. */
const SERVER = callerKey({ kind: "server" });

/** Resolve the nearest active Agent to agent thing, not an inbox setting or the name of its workspace. */
function network(given: Reference<typeof Gives>): MessagesId | null {
	if (given.state.value.kind !== "live") return null;
	let nearest: MessagesId | null = null;
	let depth = Infinity;
	for (const [id, answer] of Object.entries(given.answers.value)) {
		if (answer.kind === MessagesKind.name && answer.depth < depth) {
			nearest = id as MessagesId;
			depth = answer.depth;
		}
	}
	return nearest;
}

/** Keep both sides live: an override, hide or move can separate two workers mid-search. */
async function sharedNetwork(ctx: ReturnType<typeof facts>, caller: CallerKey, origin: SessionId, target: SessionId) {
	const from = await ctx.get(Gives, { workspace: origin, callerKey: SERVER });
	const to = await ctx.get(Gives, { workspace: target, callerKey: SERVER });
	// Resolve overrides as the server first: being excluded from a nearer network must not revive its parent.
	const id = network(from);
	if (id === null || id !== network(to)) return () => false;
	const grants = await ctx.get(Gives, { workspace: origin, callerKey: caller });
	const tools = await ctx.get(MessagesKind.contract, { workspace: origin, thing: id });
	return () => {
		if (network(from) !== id || network(to) !== id) return false;
		if (grants.state.value.kind !== "live" || !grants.answers.value[id]?.ticks.includes("use")) return false;
		// Match Roam's network disclosure in Share; a list-only network is not active.
		if (tools.state.value.kind !== "live" || !tools.disabled) return false;
		const off = tools.disabled.value;
		return !(off.includes("send") && off.includes("answer") && off.includes("stop"));
	};
}

/** Network-only access requires the entire target path to remain shared, including any enclosing project. */
async function sharedPath(ctx: ReturnType<typeof facts>, path: readonly WorkspaceId[]) {
	const places: Reference<typeof Workspace>[] = [];
	for (const workspace of path) {
		const place = await ctx.get(Workspace, { workspace });
		places.push(place);
	}
	return () =>
		places.every((place, i) => {
			if (place.state.value.kind !== "live") return false;
			const info = place.info.value;
			return info.present && !info.private && info.parent === (path[i - 1] ?? null);
		});
}

/** Only cross-session workers can use the network route; it never grants native Read or protection membership. */
export async function transcriptPermit(
	host: import("@earendil-works/pi-roam/v1/server").ServerRuntime["host"],
	caller: CallerKey,
	session: SessionId,
	protection: () => Protection | null,
): Promise<TranscriptPermit | null> {
	if (protection() === null) return null;
	const ctx = facts(host);
	let kept = false;
	try {
		const access = await ctx.get(SessionAccess, { callerKey: caller, session });
		const origin = workerSession(caller);
		const cross = origin !== null && origin !== session;
		const native = access.state.value.kind === "live" && access.answer.value?.ticks.includes("read") === true;
		if (!native && !cross) return null;
		const together = cross ? await sharedNetwork(ctx, caller, origin, session) : null;
		if (together && !together()) return null;

		// Pin the original route. Revoking native Read cannot silently downgrade an in-flight permit to network access.
		const target = native ? access : await ctx.get(SessionAccess, { callerKey: SERVER, session });
		const readable = target.state.value.kind === "live" ? target.answer.value : null;
		if (readable?.ticks.includes("read") !== true) return null;
		const location = await ctx.get(Locate, { ...NOT_ASKED, workspace: session, thing: readable.agentThing });
		const answer = located(location);
		const policy = protection();
		if (policy === null || answer === null) return null;
		const scopes = new Set(
			answer.path.filter(({ workspace }) => policy.marked(workspace)).map(({ workspace }) => workspace),
		);
		if (!native && scopes.size > 0) return null;
		const shared = native
			? null
			: await sharedPath(
					ctx,
					answer.path.map(({ workspace }) => workspace),
				);
		const belongs = await membership(ctx, caller, scopes);
		const now = (): TranscriptRead | null => {
			// A move or policy edit could introduce a boundary we did not hold. Fail closed, then a later request can reopen.
			const latest = protection();
			const at = located(location);
			if (latest === null || at === null || target.state.value.kind !== "live") return null;
			if (together && !together()) return null;
			if (shared && !shared()) return null;
			const grants = target.answer.value;
			const end = at.path.at(-1);
			if (end?.workspace !== session || grants?.agentThing !== readable.agentThing || !grants.ticks.includes("read"))
				return null;
			const blocked = at.path.filter(({ workspace }) => latest.marked(workspace));
			if (blocked.some(({ workspace }) => !scopes.has(workspace) || !belongs(latest, workspace))) return null;
			return { title: end.name || "Untitled session", protected: blocked.length > 0 };
		};
		if (now() === null) return null;
		kept = true;
		return { now, release: ctx.close };
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") return null;
		throw error;
	} finally {
		if (!kept) ctx.close();
	}
}

/** One initiating worker's identity is already fenced by Chord admission. */
export function workerSession(caller: CallerKey): SessionId | null {
	return caller.startsWith("worker:") ? (caller.slice("worker:".length) as SessionId) : null;
}

/** A worker must be inside; people must appear in every applicable enrollment ledger. */
async function membership(
	ctx: ReturnType<typeof facts>,
	caller: CallerKey,
	scopes: ReadonlySet<WorkspaceId>,
): Promise<(policy: Protection, scope: WorkspaceId) => boolean> {
	if (scopes.size === 0) return () => false;
	const workspace = workerSession(caller);
	if (workspace !== null) {
		const origin = await ctx.get(Locate, { ...NOT_ASKED, workspace });
		return (_policy, scope) => {
			const here = located(origin);
			return here?.path.at(-1)?.workspace === workspace && here.path.some((place) => place.workspace === scope);
		};
	}
	return (policy, scope) => policy.enrolled(scope, caller);
}

/** A closed or revoked Chord reference never supplies cached authority. */
function located(hold: Reference<typeof Locate>) {
	const answer = hold.state.value.kind === "live" ? hold.located.value : null;
	return answer?.kind === "ready" ? answer : null;
}

/** Each independently set ceiling must admit the person; neither native Admin nor a room invite overrides another ceiling. */
export function protectionOf(
	book: ProtectionBook,
	config: FinderConfig,
	boundaries: ReadonlySet<WorkspaceId>,
): Protection {
	return {
		marked: (scope) => boundaries.has(scope) || book.marked(scope),
		enrolled: (scope, caller) =>
			(!boundaries.has(scope) || configuredMember(config, scope, caller)) &&
			(!book.marked(scope) || book.enrolled(scope, caller)),
	};
}
