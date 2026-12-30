import { invalid } from "@earendil-works/pi-roam/v1";
import type { FindArgs, ReadArgs } from "./reader-contract.ts";
import type { Volume } from "./volume.ts";

/** CJK characters can begin and end words without spaces. Keep real punctuation in the literal. */
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc\uff70]/u;
/** Compile literals only; a star opens the right word boundary. */
export function keywords(query: string) {
	const terms = Array.from(query.matchAll(/"([^"]+)"|(\S+)/gu), (m) => {
		const raw = m[1] ?? m[2]!;
		const prefix = !m[1] && raw.endsWith("*");
		const term = prefix ? raw.slice(0, -1) : raw;
		if (!term.trim()) throw invalid("args", 'Give words, "phrases" or word* prefixes.');
		const chars = Array.from(term);
		const left = !cjk.test(chars[0]!) && /^[\p{L}\p{N}]/u.test(term) ? "(?<![\\p{L}\\p{N}])" : "";
		const right = !cjk.test(chars.at(-1)!) && !prefix && /[\p{L}\p{N}]$/u.test(term) ? "(?![\\p{L}\\p{N}])" : "";
		return new RegExp(left + term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + right, "iu");
	});
	if (!terms.length || terms.length > 16) throw invalid("args", "Use 1–16 keywords.");
	return terms;
}
/** Each result names the owning branch, even on an inherited path. */
export function matches(v: Volume, a: FindArgs, terms = keywords(a.query), ownSearch = false) {
	const path = a.branch ? v.branches.find((b) => b.detail.address === a.branch)?.path : undefined;
	if (a.branch && !path) throw invalid("args", "Unknown branch. Check map.");
	const allowed = path && new Set(path.map((s) => s.step));
	const { session, title } = v.info;
	// Work steps can follow the question; an answer ends the turn.
	const latest = ownSearch
		? v.branches.find((b) => b.detail.address === v.shown)?.own.findLast((s) => s.kind !== "work")
		: undefined;
	const hit = (step: number, at: number, by: string, text: string, extra: { note?: string; tool?: string } = {}) => {
		if (
			(allowed && !allowed.has(step)) ||
			at < (a.since ?? 0) ||
			at > (a.until ?? Infinity) ||
			(a.by && by.toLowerCase() !== a.by.toLowerCase())
		)
			return [];
		const index = text.search(terms[0]!);
		if (index < 0 || !terms.every((t) => t.test(text))) return [];
		const branch = v.all.get(step)?.branch;
		if (!branch) return [];
		const read: ReadArgs = { session, steps: [step], detail: extra.tool ? "full" : "talk" };
		return [
			{
				session,
				title,
				branch,
				name: v.branches.find((b) => b.detail.address === branch)?.detail.name,
				shown: branch === v.shown,
				step,
				at,
				by,
				...extra,
				...(latest?.kind === "input" && branch === v.shown && step >= latest.step && !extra.note
					? { question: true }
					: {}),
				quote: text.slice(Math.max(0, index - 90), index + 190),
				read,
			},
		];
	};
	const hits: ReturnType<typeof hit> = [];
	if (!a.in || a.in === "notes")
		for (const n of v.notes) hits.push(...hit(n.step, n.at, n.by, `${n.headline}\n${n.text}`, { note: n.note }));
	if (a.in !== "notes")
		for (const s of v.all.values()) {
			if (a.in === "tools")
				for (const c of s.calls)
					hits.push(
						...hit(s.step, s.at, s.by, `${c.tool} ${JSON.stringify(c.input)}\n${c.result ?? ""}`, {
							tool: c.tool,
						}),
					);
			else hits.push(...hit(s.step, s.at, s.by, s.words));
		}
	return hits.sort((x, y) => Number(!!x.question) - Number(!!y.question) || y.at - x.at);
}
