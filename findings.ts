import type { Turn } from "./contract.ts";
import type { Disclosure } from "./disclosure.ts";
import type { StoredTurn } from "./history.ts";

/** Reopened results must still be readable after every live dependency has settled. */
export function visibleTurns(history: readonly StoredTurn[], access: Disclosure): Turn[] {
	return history.map(({ turn, disclosed }) => {
		if (turn.answer === null || disclosed.some((session) => access.read(session) === null))
			return { question: turn.question, answer: null };
		// Update navigational titles without trusting persisted metadata or arbitrary model-produced URLs.
		const sources = turn.answer.sources.flatMap((source) => {
			const accessible = access.read(source.session);
			return accessible ? [{ ...source, title: accessible.title }] : [];
		});
		return { question: turn.question, answer: { ...turn.answer, sources } };
	});
}
