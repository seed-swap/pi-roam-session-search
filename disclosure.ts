import { awaitWithContext, BACKGROUND_CONTEXT, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { TranscriptPermit, TranscriptRead } from "./policy.ts";

/** Hold candidate permissions for this request. Only disclosed evidence becomes a saved dependency. */
export class Disclosure {
	readonly #held = new Map<SessionId, TranscriptPermit | null>();
	readonly #open: (session: SessionId) => Promise<TranscriptPermit | null>;
	readonly #live: () => boolean;

	/** The scope owns each successful hold until dispatch or projection is finished. */
	constructor(open: (session: SessionId) => Promise<TranscriptPermit | null>, live: () => boolean) {
		this.#open = open;
		this.#live = live;
	}

	/** Hold dependencies long enough to make one synchronous decision after all subscriptions have settled. */
	async hold(sessions: Iterable<SessionId>, signal?: AbortSignal): Promise<void> {
		for (const session of new Set(sessions))
			if (!this.#held.has(session)) this.#held.set(session, await this.#openPermit(session, signal));
	}

	/** Stop waiting at the research cutoff; a late permit must be released, not added to the report's scope. */
	async #openPermit(session: SessionId, signal?: AbortSignal): Promise<TranscriptPermit | null> {
		if (signal === undefined) return this.#open(session);
		signal.throwIfAborted();
		const pending = this.#open(session);
		try {
			const permit = await awaitWithContext(pending, withAbortSignal(signal, BACKGROUND_CONTEXT));
			signal.throwIfAborted();
			return permit;
		} catch (error) {
			if (signal.aborted)
				void pending.then(
					(permit) => permit?.release(),
					() => {},
				);
			throw error;
		}
	}

	/** Fresh effective authority, never the answer a previous asynchronous check returned. */
	read(session: SessionId): TranscriptRead | null {
		return this.#live() ? (this.#held.get(session)?.now() ?? null) : null;
	}

	/** Approved hosted research still requires live authorization for every source, including protected ones. */
	assertHosted(sessions: Iterable<SessionId>, signal: AbortSignal): void {
		signal.throwIfAborted();
		if (!this.#live()) throw new Error("Search protection changed. Start a new search.");
		for (const session of sessions) {
			if (this.read(session) === null) throw new Error("Search access changed. Start a new search.");
		}
	}

	/** The call owner releases all held dependencies even on a refused or interrupted request. */
	close(): void {
		for (const permit of this.#held.values()) permit?.release();
		this.#held.clear();
	}
}
