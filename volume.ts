import type { Reference } from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	drawnInput,
	INPUT_ENTRY,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { addresses, openingWords } from "janbam-notes/addresses";
import type { Margins } from "janbam-notes/contract";
import type { snapshot } from "./snapshot.ts";

/** Approximate text tokens, not the provider's context window. */
export function cost(text: string) {
	return Math.ceil(Buffer.byteLength(text) / 3.5);
}
/** Images travel only on a deliberate single-step read. */
type Image = { type: "image"; mimeType: string; data: string };
/** A call stays with its assistant step, even when parallel calls finish out of order. */
export type Call = {
	tool: string;
	input: Record<string, unknown>;
	result?: string;
	ok?: boolean;
	images: Image[];
	tokens: number;
};
/** One target for navigation. */
export type Step = {
	step: number;
	at: number;
	by: string;
	kind: "input" | "answer" | "work";
	text: string;
	words: string;
	window?: number;
	calls: Call[];
	images: Image[];
	tokens: number;
	thinking: number;
	recorded?: string;
	checkpoints: string[];
	notes: string[];
	branches: string[];
	branch: string;
};
/** Join text blocks without including signatures or provider metadata. */
function content(parts: string | readonly { type: string }[]) {
	if (typeof parts === "string") return { text: parts, images: [] as Image[] };
	const images: Image[] = [];
	let text = "";
	for (const p of parts) {
		if (p.type === "text" && "text" in p && typeof p.text === "string") text += p.text;
		if (
			p.type === "image" &&
			"data" in p &&
			"mimeType" in p &&
			typeof p.data === "string" &&
			typeof p.mimeType === "string"
		) {
			images.push({ type: "image", mimeType: p.mimeType, data: p.data });
			text += `[${p.mimeType}, ${Buffer.byteLength(p.data, "base64")} bytes]`;
		}
	}
	return { text, images };
}
/** No hosted or local search projection can enable recorded text. */
type Projection = "reader" | "recorded" | "words" | "hosted";
/** One pass per line; a checkpoint only exists after a successful result. */
function rounds(entries: EntryRecord[], projection: Projection) {
	const evidence = projection === "words" || projection === "hosted";
	const steps: Step[] = [];
	const pending = new Map<string, { step: Step; call: Call }>();
	for (const entry of entries)
		for (const m of entry.model ?? []) {
			if (m.role === "system") continue;
			if (m.role === "toolResult") {
				if (evidence && entry.kind !== "pi.tool-result") continue;
				const found = pending.get(m.toolCallId);
				if (!found || (evidence && found.call.tool !== m.toolName)) continue;
				const { step, call } = found;
				const out = content(m.content);
				call.result = out.text;
				call.images = out.images;
				call.ok = !m.isError;
				call.tokens += cost(out.text);
				step.tokens += cost(out.text);
				if (call.ok && call.tool === "checkpoint" && typeof call.input.name === "string")
					step.checkpoints.push(call.input.name);
				pending.delete(m.toolCallId);
				continue;
			}
			const author = inputAuthor(entry);
			const out = content(m.content);
			const words =
				author && Array.isArray(m.content) ? content(saidParts<{ type: string }>(m.content, entry)).text : out.text;
			// Match Roam search’s provenance boundary. Synthetic inputs can replay arbitrary tools or private context.
			const message =
				m.role === "assistant"
					? entry.kind === "pi.assistant"
					: entry.kind === INPUT_ENTRY || entry.kind === "pi.user";
			const step: Step = {
				step: entry.id,
				at: m.timestamp,
				by: m.role === "assistant" ? "Pi" : (author?.name ?? "Input"),
				kind: m.role === "assistant" ? "answer" : "input",
				...out,
				words: evidence && !message ? "" : words,
				tokens: cost(out.text),
				calls: [],
				thinking: 0,
				checkpoints: [],
				notes: [],
				branches: [],
				branch: "",
			};
			steps.push(step);
			if (m.role !== "assistant") continue;
			step.window = m.usage.totalTokens;
			for (const part of m.content) {
				if (part.type === "thinking") {
					if (!part.redacted) {
						step.thinking += cost(part.thinking);
						if (projection === "recorded" && part.thinking)
							step.recorded = step.recorded ? `${step.recorded}\n${part.thinking}` : part.thinking;
					}
					continue;
				}
				if (part.type !== "toolCall") continue;
				// Access to a session includes everything it called and got back, code mode too.
				if (evidence && (projection !== "hosted" || !message)) continue;
				const call: Call = {
					tool: part.name,
					input: part.arguments,
					images: [],
					tokens: cost(JSON.stringify(part.arguments)),
				};
				step.kind = "work";
				step.tokens += call.tokens;
				step.calls.push(call);
				pending.set(part.id, { step, call });
			}
		}
	return steps;
}
/** An authorized server projection; absent when Notes isn't installed. */
type Annotations = Awaited<ReturnType<Reference<typeof Margins>["get"]>>;
/** Session facts from the server selection and current access permit. */
export type Info = { session: string; title: string; summary: string; state: string };
/** Rebuild inherited cuts without duplicating prefixes in the map or search. */
export function volume(
	info: Info,
	data: Awaited<ReturnType<typeof snapshot>>,
	margins?: Annotations,
	projection: Projection = "reader",
) {
	const lines = data.lines.map((line) => {
		const steps = rounds(line.entries, projection);
		return { ...line, first: steps[0]?.step, steps };
	});
	const numbers = addresses(lines);
	const all = new Map<number, Step>();
	const paths = new Map<ConversationKey, Step[]>();
	for (const line of lines) {
		const prefix = line.left ? paths.get(line.left.conversation)!.filter((s) => s.step <= line.left!.after) : [];
		paths.set(line.conversation, prefix.concat(line.steps));
		const number = numbers.get(line.conversation);
		if (!number) continue;
		prefix.at(-1)?.branches.push(number.address);
		for (const s of line.steps) {
			s.branch = number.address;
			all.set(s.step, s);
		}
	}
	const notes = margins?.notes ?? [];
	for (const note of notes) all.get(note.step)?.notes.push(note.note);
	const branches = lines
		.filter((l) => l.first)
		.sort((a, b) => a.first! - b.first!)
		.map((l) => {
			const { address, parent, color } = numbers.get(l.conversation)!;
			// Opening the tree may supply a name, but must never promote a note to a result.
			const legacy = notes.find((n) => n.outcome?.conversation === l.conversation);
			const chapter = margins?.chapters.find((c) => c.conversation === l.conversation);
			const first = l.steps[0]!;
			const last = l.steps.at(-1)!;
			const path = paths.get(l.conversation)!;
			// Sleeping sessions can predate the branch index. Use the same initial label as the tree.
			const entry = l.entries.find((e) => e.id === first.step);
			const drawn = drawnInput(entry);
			const letter =
				drawn?.author.kind === "plugin" && drawn.author.plugin === "janbam.sessiontree"
					? (drawn.data as { name?: string; from?: number })
					: undefined;
			const source = data.sources[l.conversation];
			const fallback = letter?.name ?? openingWords(inputAuthor(entry) ? first.words : "");
			const name = chapter?.name ?? (numbers.size === 1 ? info.title : fallback || `Branch ${address}`);
			const from = parent
				? { branch: numbers.get(parent)!.address, step: path[path.indexOf(first) - 1]?.step }
				: undefined;
			const detail = {
				address,
				name,
				from,
				came_from: from
					? undefined
					: (chapter?.from ?? (source ? numbers.get(source)?.address : all.get(letter?.from ?? 0)?.branch)),
				result:
					chapter?.result ??
					(legacy?.outcome
						? {
								note: legacy.note,
								headline: legacy.headline,
								version: legacy.outcome.version,
								entry: legacy.outcome.entry,
								editedAt: legacy.outcome.editedAt,
							}
						: undefined),
				first: first.step,
				last: last.step,
				messages: l.steps.filter((s) => s.kind === "input").length,
				steps: l.steps.filter((s) => s.kind !== "input").length,
				tokens: l.steps.reduce((n, s) => n + s.tokens, 0),
				window: path.findLast((s) => s.window !== undefined)?.window,
				started: first.at,
				last_active: last.at,
				checkpoints: l.steps.flatMap((s) => s.checkpoints.map((name) => ({ name, step: s.step }))),
				notes: l.steps.flatMap((s) => s.notes),
			};
			return { conversation: l.conversation, detail, color, path, own: l.steps };
		});
	return {
		info,
		branches,
		all,
		notes,
		hosted: projection === "hosted",
		shown: numbers.get(data.shown)?.address,
		annotations: !!margins,
	};
}
/** One immutable view for an operation. */
export type Volume = ReturnType<typeof volume>;
/** Keep the shown path and divide spare space between large and recent lines. */
export function overview(v: Volume) {
	const rows = v.branches.map((b) => b.detail);
	const keep = new Set(rows.filter((r) => `${v.shown}.`.startsWith(`${r.address}.`)));
	const recent = rows.toSorted((a, b) => b.last_active - a.last_active);
	const large = rows.toSorted((a, b) => b.tokens - a.tokens);
	for (let i = 0; i < rows.length && keep.size < 30; i++) {
		keep.add(recent[i]!);
		if (keep.size < 30) keep.add(large[i]!);
	}
	const branches = rows.filter((b) => keep.has(b));
	const omitted = rows.length - branches.length;
	const text = branches
		.map(
			(b) =>
				`${v.shown === b.address ? "→" : " "} ${b.address} ${b.name}${b.from ? ` ← ${b.from.branch} #${b.from.step}` : b.came_from ? ` fresh from ${b.came_from}` : ""} · #${b.first}–${b.last} · ${b.messages} messages, ${b.steps} steps, ~${b.tokens} tokens${b.window ? `, window ${b.window}` : ""}${b.result ? `\n  ${b.result.note} ${b.result.headline}` : ""}`,
		)
		.join("\n");
	return {
		...v.info,
		shown: v.shown,
		branches,
		omitted,
		tokens: rows.reduce((n, b) => n + b.tokens, 0),
		annotations: v.annotations,
		text: text + (omitted ? `\n… ${omitted} other branches` : ""),
	};
}
