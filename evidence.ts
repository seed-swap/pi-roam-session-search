import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { Source } from "./contract.ts";
import { matches } from "./matches.ts";
import type { Step, Volume } from "./volume.ts";
/** The two consumers share a narrow projection, never a tool-capable reader page. */
export type Lookup = { session?: SessionId; query?: string; around?: number; limit?: number };
/** Writers stay on the server for revocation, never in the provider payload. */
export type Passage = Omit<Source, "why"> & {
	text: string;
	at: number;
	writers: SessionId[];
	/** From an earlier search, so it holds the words looked for whatever it found. Server only. */
	echo?: boolean;
};
/** Explicit outcomes before incidental mentions, talk before tool results. */
const WEIGHT = { result: 3, note: 2, branch: 1, message: 0, tool: -1 };
/** Originals come before what an earlier search quoted. */
export function rank(a: Passage, b: Passage) {
	const weight = (p: Passage) => (p.echo ? -2 : WEIGHT[p.kind ?? "message"]);
	return (
		weight(b) - weight(a) ||
		b.at - a.at ||
		a.session.localeCompare(b.session) ||
		a.entry - b.entry ||
		(a.note ?? "").localeCompare(b.note ?? "")
	);
}
/** The best few, with up to a third kept for tool results: common words would otherwise fill the list with talk alone. */
export function best(rows: readonly Passage[], limit: number) {
	const ranked = rows.toSorted(rank);
	const tools = ranked.filter((r) => r.kind === "tool");
	const talk = ranked.filter((r) => r.kind !== "tool").slice(0, limit - Math.min(tools.length, Math.floor(limit / 3)));
	return [...talk, ...tools.slice(0, limit - talk.length)];
}
/** In a neighbourhood keep both ends of a dump and leave room for nearby steps. */
function excerpt(text: string, limit: number) {
	return text.length <= limit ? text : `${text.slice(0, limit / 2)} … ${text.slice(-limit / 2)}`;
}
/** Parallel calls share one small step allowance. Their original step is the citation. */
function activity(s: Step, anchor: boolean) {
	const calls = s.calls.slice(0, 4);
	const share = Math.floor((anchor ? 1600 : 560) / calls.length / 8) * 2;
	return calls
		.map(
			(c) =>
				`${c.tool} ${excerpt(JSON.stringify(c.input), share)}\n${c.ok === undefined ? "pending" : c.ok ? "result" : "error"}: ${excerpt(c.result ?? "", share * 3)}`,
		)
		.join("\n");
}
/** Code mode names the search tools in its script. */
function searched(c: Step["calls"][number]) {
	return JSON.stringify([c.tool, c.input]).includes("janbam__sessionfinder__");
}
/** Project only quoted words, authorized tool excerpts, branch names and visible notes. Resolve actual conversation keys before making links. */
export function passages(v: Volume, args: Lookup, terms: RegExp[]) {
	const rows: Passage[] = [];
	const branches = new Map(v.branches.map((b) => [b.detail.address, b]));
	// A result may describe a different branch from the one on which the author called describe_branch.
	const outcomes = new Map(v.branches.flatMap((b) => (b.detail.result ? [[b.detail.result.note, b] as const] : [])));
	const add = (step: number, text: string, at: number, kind: Passage["kind"], note?: string) => {
		const s = v.all.get(step);
		if (!s) return;
		const outcome = note ? outcomes.get(note) : undefined;
		const b = outcome ?? branches.get(s.branch)!;
		const entry = b.detail.address === s.branch ? step : b.detail.first;
		rows.push({
			session: v.info.session as SessionId,
			title: v.info.title.slice(0, 200),
			conversation: b.conversation,
			branch: b.detail.address,
			name: b.detail.name,
			entry: entry as Passage["entry"],
			at,
			kind: outcome ? "result" : kind,
			text: text.slice(0, 1800),
			...(note ? { note } : {}),
			writers: note ? v.notes.find((n) => n.note === note)!.writers : [],
		});
	};
	if (args.around !== undefined) {
		const anchor = v.all.get(args.around);
		if (!anchor) return [];
		const path = branches
			.get(anchor.branch)!
			.path.filter((s) => s === anchor || s.words || s.notes.length || (v.hosted && s.calls.length));
		const i = path.indexOf(anchor);
		// Closest first so a shrinking budget drops distant context, not the requested step.
		for (const delta of [0, -1, 1, -2, 2, -3, 3]) {
			const s = path[i + delta];
			if (!s) continue;
			if (v.hosted && s.calls.length) add(s.step, activity(s, s === anchor), s.at, "tool");
			for (const n of v.notes.filter((n) => n.step === s.step))
				add(s.step, `${n.headline}\n${n.text}`, n.at, "note", n.note);
			if (s.words) add(s.step, s.words, s.at, "message");
		}
		return rows;
	}
	for (const { detail: b } of v.branches) {
		if (!args.query || terms.every((t) => t.test(b.name))) add(b.first, b.name, b.last_active, "branch");
		if (!args.query && b.result) {
			const n = v.notes.find((n) => n.note === b.result!.note);
			if (n) add(n.step, n.headline, n.at, "result", n.note);
		}
	}
	if (args.query)
		for (const h of matches(v, { query: args.query }, terms)) {
			add(h.step, h.quote, h.at, h.note ? "note" : "message", h.note);
		}
	// Match the entire call, but send only the neighbourhood of the hit, even deep in a file.
	if (v.hosted && args.query) {
		const seen = new Set<number>();
		for (const h of matches(v, { query: args.query, in: "tools" }, terms)) {
			if (seen.has(h.step)) continue;
			seen.add(h.step);
			add(h.step, `${h.tool}: ${h.quote}`, h.at, "tool");
			const row = rows.at(-1);
			if (row && v.all.get(h.step)?.calls.some((c) => c.tool === h.tool && searched(c))) row.echo = true;
		}
	}
	return rows.sort(rank);
}
