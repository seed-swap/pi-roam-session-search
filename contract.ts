import {
	arr,
	CallerKey,
	int,
	lit,
	method,
	nul,
	obj,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { HistoryEntryId } from "@earendil-works/pi-roam/v1/search";
import { finderPlugin } from "./plugin.ts";

/** Opaque identifier of a private finder conversation, not a Roam session. */
export const SearchId = str({ pattern: "^[a-f0-9-]{36}$" });
/** Search questions and replies are plain text. */
export const Question = str({ min: 1, max: 4000 });
/** A verified jump target; the model never supplies a URL or a session title. */
export const Source = obj({
	session: SessionId,
	conversation: ConversationKey,
	entry: HistoryEntryId,
	branch: opt(str()),
	note: opt(str()),
	kind: opt(union([lit("message"), lit("tool"), lit("branch"), lit("note"), lit("result")])),
	name: opt(str()),
	title: str(),
	why: str({ max: 1000 }),
});
/** A verified jump target and the model's reason to open it. */
export type Source = Static<typeof Source>;
/** The entire result surface visible to a non-admin caller. */
export const Answer = obj({ text: str({ min: 1, max: 8000 }), sources: arr(Source, { max: 10 }) });
/** The public answer to a single turn. */
export type Answer = Static<typeof Answer>;
/** An index row for the caller's own search history. */
export const SearchSummary = obj({ id: SearchId, title: str(), updatedAt: int({ min: 0 }) });
/** An index row for the caller's own search history. */
export type SearchSummary = Static<typeof SearchSummary>;
/** One public turn; a revoked answer is withheld rather than edited to guess what was derived from it. */
export const Turn = obj({ question: Question, answer: union([Answer, nul()]) });
/** One public turn. */
export type Turn = Static<typeof Turn>;
/** Saved messages, for the caller who asked them. */
export const Thread = obj({ id: SearchId, turns: arr(Turn, { max: 16 }) });
/** Saved messages, for the caller who asked them. */
export type Thread = Static<typeof Thread>;

/** One admission-bound service for people and workers, with no supplied caller or role. */
export const Finder = finderPlugin.remote("finder", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ asker: CallerKey }),
	methods: {
		words: method(obj({ query: str({ min: 1, max: 256 }) }), arr(Source, { max: 30 })),
		ask: method(obj({ question: Question, thread: opt(SearchId) }), obj({ id: SearchId, turn: Turn })),
		list: method(obj({}), arr(SearchSummary, { max: 60 })),
		open: method(obj({ id: SearchId }), Thread),
	},
});

/** Final outcome is independent of whether the run needed a report-only fallback. */
export const RunOutcome = union([lit("answered"), lit("step-limit"), lit("timeout"), lit("cancelled"), lit("failed")]);
/** Stable terminal outcome or safe failure reason, never a provider error message. */
export type RunOutcome = Static<typeof RunOutcome>;
/** The first limit that triggered report-only mode, if any. */
export const RunLimit = union([lit("steps"), lit("time"), nul()]);
/** The first limit that triggered report-only mode, if any. */
export type RunLimit = Static<typeof RunLimit>;
/** A metadata-only recent run row; sensitive transcript content loads only on open. */
export const RunSummary = obj({ id: SearchId, updatedAt: int({ min: 0 }), outcome: RunOutcome, limit: RunLimit });
/** A metadata-only recent run row. */
export type RunSummary = Static<typeof RunSummary>;
/** Keep the same rolling bound in the archive and its list contract. */
export const RUN_RETENTION = 100;

/** Separate owner-only admission so tools and ordinary pages cannot retrieve model activity. */
export const FinderAudit = finderPlugin.remote("audit", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		list: method(obj({}), arr(SearchSummary, { max: 60 })),
		open: method(obj({ id: SearchId }), arr(unknown(), { max: 16 })),
		runs: method(obj({}), arr(RunSummary, { max: RUN_RETENTION })),
		run: method(obj({ id: SearchId }), unknown()),
	},
});
