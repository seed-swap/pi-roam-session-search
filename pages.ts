import { invalid } from "@earendil-works/pi-roam/v1";
import type { ReadArgs } from "./reader-contract.ts";
import { cost, type Step, type Volume } from "./volume.ts";

/** Retain the command and its outcome. */
function shorten(text: string, size = 1000) {
	return text.length <= size ? text : `${text.slice(0, size / 2)} … ${text.slice(-size / 2)}`;
}
/** Drop empty annotations before budgeting. */
function project(s: Step, detail: NonNullable<ReadArgs["detail"]>, images: boolean, thinking = false) {
	const full = detail === "full";
	const tools = detail === "tools";
	const pictures = images ? [...s.images, ...s.calls.flatMap((c) => c.images)] : [];
	const calls = s.calls.map((c) => {
		const a = c.input;
		const target = a.path ?? a.command ?? a.query ?? a.name ?? a.url ?? a.code;
		return {
			tool: c.tool,
			target: typeof target === "string" ? shorten(target, 100) : undefined,
			ok: c.ok,
			tokens: c.tokens,
			input: full ? a : tools ? shorten(JSON.stringify(a)) : undefined,
			result: full ? c.result : tools && c.result ? shorten(c.result) : undefined,
		};
	});
	return {
		step: s.step,
		branch: s.branch,
		at: s.at,
		by: s.by,
		kind: s.kind,
		text: full ? s.text : s.words,
		tokens: s.tokens,
		window: s.window,
		thinking: s.thinking || undefined,
		thinking_text: thinking && (tools || full) ? s.recorded : undefined,
		calls: calls.length ? calls : undefined,
		images: pictures.length ? pictures : undefined,
		checkpoints: s.checkpoints.length ? s.checkpoints : undefined,
		notes: s.notes.length ? s.notes : undefined,
		branches: s.branches.length ? s.branches : undefined,
	};
}
/** Explicit step ids can cross lines; ranges and around stay on a path. */
function select(v: Volume, a: ReadArgs) {
	const { steps, around, branch, from, to } = a;
	if (
		(steps && (around || from || to)) ||
		(around && (from || to)) ||
		(from && to && from > to) ||
		(a.before && a.after) ||
		(a.offset && steps?.length !== 1)
	)
		throw invalid("args", "Give steps, around or a range. Offset needs one step.");
	const address = branch ?? (around ? v.all.get(around)?.branch : v.shown);
	const path = v.branches.find((b) => b.detail.address === address)?.path;
	if (branch && !path) throw invalid("args", "Unknown branch. Check map.");
	if (steps) {
		const chosen = [...new Set(steps)]
			.sort((a, b) => a - b)
			.map((id) => {
				const s = v.all.get(id);
				if (!s || (branch && !path?.includes(s)))
					throw invalid("args", "Step unavailable. Check map or read a range.");
				return s;
			});
		return { address: branch, chosen };
	}
	if (around && !path?.some((s) => s.step === around))
		throw invalid("args", "No such step on this branch. Check map.");
	return { address, chosen: (path ?? []).filter((s) => s.step >= (from ?? 0) && s.step <= (to ?? Infinity)) };
}
/** Keep the structure when one long string can be paged by itself. Only a huge envelope needs JSON fragments. */
function cut(item: ReturnType<typeof project>, offset: number, budget: number) {
	const { images, ...row } = item;
	let field = "text",
		source = row.text;
	let put = (value: string) => {
		row.text = value;
	};
	if (row.thinking_text && row.thinking_text.length > source.length) {
		field = "thinking_text";
		source = row.thinking_text;
		put = (value) => {
			row.thinking_text = value;
		};
	}
	for (const [i, call] of (row.calls ?? []).entries())
		if (call.result && call.result.length > source.length) {
			field = `calls[${i}].result`;
			source = call.result;
			put = (value) => {
				call.result = value;
			};
		}
	const json = JSON.stringify(row);
	put("");
	const room = budget - cost(JSON.stringify(row)) - 24;
	if (room < 64) {
		source = json;
		field = "json";
	}
	if (offset >= source.length) throw invalid("args", "Offset past this step. Read it again without offset.");
	const space = field === "json" ? budget - 24 : room;
	let n = Math.min(source.length - offset, Math.floor(space * 3.5));
	while (cost(JSON.stringify(source.slice(offset, offset + n))) > space) n = Math.floor(n * 0.9);
	if (/[\uD800-\uDBFF]/.test(source.charAt(offset + n - 1)) && offset + n < source.length) n--;
	const value = source.slice(offset, offset + n);
	put(value);
	const part = { field, offset, total: source.length };
	const step = {
		...(field === "json" ? { step: row.step, fragment: value } : row),
		part,
		images: offset ? undefined : images,
	};
	return { step, next: offset + n < source.length ? offset + n : undefined };
}
/** Take whole steps outward from an anchor. Previous and next are exclusive boundaries, not row offsets. */
export function readPage(v: Volume, args: ReadArgs) {
	const { address, chosen } = select(v, args);
	const { detail = "talk", max_tokens = 6000, before, after, around, offset = 0, ...scope } = args;
	const body = chosen
		.filter((s) => detail !== "answers" || s.kind !== "work")
		.map((s) =>
			project(s, detail, detail === "full" && args.steps?.length === 1 && args.as !== "text", args.thinking),
		);
	const sizes = body.map(({ images, ...s }) => cost(JSON.stringify(s)) + 1);
	const session = v.info.session;
	const base = { ...scope, session, branch: address, detail, max_tokens };
	const forward = !!(after || (!before && args.from));
	const center = around && !after && !before;
	const anchor = center
		? body.findIndex((s) => s.step >= around)
		: forward
			? body.findIndex((s) => s.step > (after ?? 0))
			: body.findLastIndex((s) => s.step < (before ?? Infinity));
	const at = anchor < 0 && center ? body.length - 1 : anchor;
	let lo = at < 0 && forward ? body.length : Math.max(0, at),
		hi = lo,
		used = 0;
	if (at >= 0) {
		hi++;
		used = sizes[at]!;
		for (;;) {
			const left = lo > 0 && (!forward || center) && used + sizes[lo - 1]! <= max_tokens;
			const right = hi < body.length && (forward || center) && used + sizes[hi]! <= max_tokens;
			if (!left && !right) break;
			if (left && (!right || at - lo < hi - at)) used += sizes[--lo]!;
			else used += sizes[hi++]!;
		}
	}
	const steps: ({ step: number; fragment?: string; part?: { field: string; offset: number; total: number } } & Partial<
		ReturnType<typeof project>
	>)[] = body.slice(lo, hi);
	let rest: ReadArgs | undefined;
	// A pathological step still advances the page. Return lossless pieces with an independent continuation.
	if (steps.length && (used > max_tokens || offset)) {
		const { step, next } = cut(body[lo]!, offset, max_tokens);
		steps[0] = step;
		if (next !== undefined)
			rest = { session, steps: [step.step], detail, max_tokens, offset: next, as: args.as, thinking: args.thinking };
	}
	const remaining = (start: number, end: number) => ({
		steps: end - start,
		tokens: sizes.slice(start, end).reduce((a, b) => a + b, 0),
	});
	return {
		session,
		branch: address,
		detail,
		steps,
		rest,
		previous: lo && steps.length ? { ...base, before: body[lo]!.step } : undefined,
		next: hi < body.length && steps.length ? { ...base, after: body[hi - 1]!.step } : undefined,
		left: { before: remaining(0, lo), after: remaining(hi, body.length) },
	};
}
/** Text is opt-in. The last line can be copied into the next call. */
export function pageText(page: ReturnType<typeof readPage>) {
	const lines = page.steps.map(
		(s) =>
			s.fragment ??
			[
				`#${s.step} [${s.branch}] ${s.by} · ${s.at} · ~${s.tokens} tokens${s.window ? ` · window ${s.window}` : ""} ${[...(s.notes ?? []), ...(s.checkpoints ?? []), ...(s.branches ?? [])].join(" ")}`,
				s.text,
				...(s.thinking_text ? [`Thinking recorded with this step: ${s.thinking_text}`] : []),
				...(s.calls?.map(
					(c) =>
						`${c.tool} ${c.ok === undefined ? "pending" : c.ok ? "ok" : "failed"} ~${c.tokens} ${c.input ? (typeof c.input === "string" ? c.input : JSON.stringify(c.input)) : (c.target ?? "")}${c.result ? `\n${c.result}` : ""}`,
				) ?? []),
			].join("\n"),
	);
	return [
		...lines,
		`Left ${JSON.stringify(page.left)}`,
		...(["rest", "previous", "next"] as const).flatMap((k) =>
			page[k] ? [`${k}: read(${JSON.stringify(page[k])})`] : [],
		),
	].join("\n");
}
