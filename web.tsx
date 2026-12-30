import { Button, ButtonLink } from "@earendil-works/elanor-react";
import { type Context, defineFacet, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ErrorLine, type Held, SearchIcon, SheetFrame, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { type ModalRouteProps, modalRouteView, useModalRouteHref } from "@earendil-works/pi-roam/v1/web/kit";
import { TranscriptEntryLink } from "@earendil-works/pi-roam/v1/web/transcript";
import { type FormEvent, useEffect, useEffectEvent, useState } from "react";
import {
	Finder,
	FinderAudit,
	type RunSummary,
	type SearchSummary,
	type Source,
	type Thread,
	type Turn,
} from "./contract.ts";
import { PublicDoors, protectionPage } from "./doors-web.tsx";
import styles from "./finder.module.css";
import { finderPlugin } from "./plugin.ts";

/** The finder lives in the rail's modal route, not in the session navigation tree. */
const ROUTE = finderPlugin.modalRoute("finder");

export default defineFacet((_host, self) => {
	self.contribute(CodingRailSections, [
		{ slot: "header", part: finderPlugin.id("button"), order: 4, component: RailButton },
	]);
	modalRouteView(self, { id: ROUTE, component: FinderSheet });
	protectionPage(self);
});

/** The user's one entry point, alongside Roam's ordinary text search. */
function RailButton() {
	const href = useModalRouteHref()(ROUTE);
	return (
		<ButtonLink hierarchy="tertiary" iconStart={<SearchIcon />} href={href}>
			Search sessions
		</ButtonLink>
	);
}

/** The route mounts one conversation view; closing does not add a sidebar row. */
function FinderSheet({ close }: ModalRouteProps) {
	const hold = useHeld(Finder, {}, []);
	return (
		<SheetFrame title="Search sessions" onClose={close}>
			{hold.kind === "ready" ? (
				<FinderPanel held={hold.held} />
			) : (
				<output>{hold.kind === "loading" ? "Opening search…" : "Search is unavailable."}</output>
			)}
		</SheetFrame>
	);
}

/** One composer, one chain of answers, and one private history list. */
function FinderPanel({ held }: { held: Held<typeof Finder> }) {
	const action = useAction(held);
	const [hits, setHits] = useState<Source[]>();
	const [thread, setThread] = useState<Thread>();
	const [draft, setDraft] = useState("");
	const [refresh, setRefresh] = useState(0);
	const history = useHistory(held.plain.list, refresh);
	const audit = useHeld(FinderAudit, {}, []);
	const [showAudit, setShowAudit] = useState(false);
	const [showDoors, setShowDoors] = useState(false);

	/** Keep local searches out of both the provider and saved conversations. */
	async function words() {
		setHits(undefined);
		const reply = await action.run((ctx) => held.plain.words({ query: draft.trim() }, ctx));
		if (reply.kind === "done") setHits(reply.value);
	}
	/** Submit without switching from lookup into a different chat UI. */
	async function ask(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const question = draft.trim();
		if (question === "") return;
		const answer = await action.run((ctx) =>
			held.plain.ask(thread === undefined ? { question } : { question, thread: thread.id }, ctx),
		);
		setRefresh((n) => n + 1);
		if (answer.kind !== "done") return;
		setThread({ id: answer.value.id, turns: [...(thread?.turns ?? []), answer.value.turn] });
		setDraft("");
		setHits(undefined);
	}

	/** Opening a saved answer round-trips the server's current access check. */
	async function reopen(id: string) {
		const answer = await action.run((ctx) => held.plain.open({ id }, ctx));
		if (answer.kind === "done") {
			setThread(answer.value);
			setDraft("");
			setHits(undefined);
		}
	}

	return (
		<div className={styles.finder}>
			{thread === undefined ? (
				<p>Find words locally in messages, notes and branches, or ask AI for an answer with sources.</p>
			) : (
				<ol className={styles.turns} aria-label="Search conversation">
					{thread.turns.map((turn, i) => (
						<li key={`${thread.id}/${i}`}>
							<TurnView turn={turn} />
						</li>
					))}
				</ol>
			)}
			<form className={styles.composer} onSubmit={(event) => void ask(event)}>
				<label htmlFor="finder-question">
					{thread === undefined ? "What are you looking for?" : "Ask a follow-up"}
				</label>
				<textarea
					id="finder-question"
					rows={2}
					maxLength={4000}
					value={draft}
					onChange={(event) => {
						setDraft(event.currentTarget.value);
						setHits(undefined);
					}}
					disabled={action.pending}
				/>
				<small>
					Ask AI and follow-ups may send excerpts of tool calls and results, such as commands, their output and
					file contents, to OpenCode.
				</small>
				<div className={styles.actions}>
					{thread === undefined ? (
						<Button
							type="button"
							hierarchy="secondary"
							disabled={action.pending || !draft.trim() || draft.trim().length > 256}
							onClick={() => void words()}
						>
							Find words
						</Button>
					) : null}
					<Button type="submit" disabled={action.pending || draft.trim() === ""}>
						{action.pending ? "Searching…" : thread === undefined ? "Ask AI" : "Send"}
					</Button>
				</div>
			</form>
			{hits ? hits.length ? <Sources rows={hits} /> : <p>No matches found.</p> : null}
			{action.error ? <ErrorLine text={action.error} /> : null}
			<details>
				<summary>Search history</summary>
				{thread === undefined ? null : (
					<Button
						hierarchy="secondary"
						disabled={action.pending}
						onClick={() => {
							setThread(undefined);
							setDraft("");
							setHits(undefined);
						}}
					>
						New search
					</Button>
				)}
				<HistoryList history={history} disabled={action.pending} open={(id) => void reopen(id)} />
			</details>
			<Button hierarchy="tertiary" onClick={() => setShowDoors((shown) => !shown)}>
				{showDoors ? "Hide protected sessions" : "Protected sessions"}
			</Button>
			{showDoors ? <PublicDoors /> : null}
			{audit.kind === "ready" ? (
				<>
					<Button hierarchy="tertiary" onClick={() => setShowAudit((shown) => !shown)}>
						{showAudit ? "Hide admin audit" : "Admin audit"}
					</Button>
					{showAudit ? <AuditPanel held={audit.held} refresh={refresh} /> : null}
				</>
			) : null}
		</div>
	);
}

/** The model gets no markup control; only the host builds verified source links. */
function TurnView({ turn }: { turn: Turn }) {
	return (
		<article>
			<h3>{turn.question}</h3>
			{turn.answer === null ? (
				<p>Not shown because access to its sources changed.</p>
			) : (
				<>
					<p className={styles.answer}>{turn.answer.text}</p>
					{turn.answer.sources.length === 0 ? null : <Sources rows={turn.answer.sources} />}
				</>
			)}
		</article>
	);
}

/** Conversation ids, not display numbers, open branches other than the one shown. */
function Sources({ rows }: { rows: Source[] }) {
	return (
		<ol className={styles.sources} aria-label="Sources">
			{rows.map((source, i) => (
				<li key={`${source.session}/${source.entry}/${i}`}>
					<TranscriptEntryLink session={source.session} conversation={source.conversation} entry={source.entry}>
						{(href) => (
							<a href={href}>
								{source.title}
								<small className={styles.address}>
									{[
										source.kind ?? "message",
										source.note,
										source.branch &&
											`· ${source.name === `Branch ${source.branch}` ? source.name : `${source.branch} ${source.name ?? ""}`}`,
										`· #${source.entry}`,
									]
										.filter(Boolean)
										.join(" ")}
								</small>
							</a>
						)}
					</TranscriptEntryLink>
					<p>{source.why}</p>
				</li>
			))}
		</ol>
	);
}
/** The history request lives only as long as its current read scope. */
function useHistory<Row>(list: (args: Record<string, never>, ctx: Context) => Promise<Row[]>, refresh: number) {
	const { overlap } = useAction();
	const run = useEffectEvent(overlap);
	const [loaded, setLoaded] = useState<{
		refresh: number;
		result: { kind: "ready"; rows: Row[] } | { kind: "error"; error: string };
	}>();
	useEffect(() => {
		const abort = new AbortController();
		void run((ctx) => list({}, withAbortSignal(abort.signal, ctx))).then((result) => {
			if (abort.signal.aborted) return;
			setLoaded({
				refresh,
				result:
					result.kind === "done" ? { kind: "ready", rows: result.value } : { kind: "error", error: result.error },
			});
		});
		return () => abort.abort();
	}, [list, refresh]);
	return loaded?.refresh === refresh ? loaded.result : { kind: "loading" as const };
}

/** Show only caller-owned search prompts or the admin's explicit audit list. */
function HistoryList({
	history,
	disabled,
	open,
}: {
	history: ReturnType<typeof useHistory<SearchSummary>>;
	disabled: boolean;
	open: (id: string) => void;
}) {
	if (history.kind === "loading") return <output>Loading history…</output>;
	if (history.kind === "error") return <ErrorLine text={history.error} />;
	if (history.rows.length === 0) return <p>No searches yet.</p>;
	return (
		<ul className={styles.history}>
			{history.rows.map((row) => (
				<li key={row.id}>
					<Button hierarchy="tertiary" disabled={disabled} onClick={() => open(row.id)}>
						{row.title}
					</Button>
				</li>
			))}
		</ul>
	);
}

/** Show the outcome and the fallback independently, without exposing search content in the list. */
function labelRun(row: RunSummary): SearchSummary {
	const outcomes = {
		answered: "Answered",
		"step-limit": "No final report",
		timeout: "Timed out",
		failed: "Failed",
		cancelled: "Cancelled",
	};
	const status = row.limit === "steps" ? " · Hit step limit" : row.limit === "time" ? " · Hit time limit" : "";
	return { ...row, title: `${new Date(row.updatedAt).toLocaleString()} · ${outcomes[row.outcome]}${status}` };
}

/** Only an admitted global admin can mount the trace reader. */
function AuditPanel({ held, refresh }: { held: Held<typeof FinderAudit>; refresh: number }) {
	const history = useHistory(held.plain.list, refresh);
	const runs = useHistory(held.plain.runs, refresh);
	const action = useAction(held);
	const [trace, setTrace] = useState<unknown>();
	const recent = runs.kind === "ready" ? { ...runs, rows: runs.rows.map(labelRun) } : runs;

	/** Always replace the previous transcript when opening a different item. */
	async function open(id: string, recentRun: boolean) {
		setTrace(undefined);
		const result = await action.run(async (ctx) =>
			recentRun ? held.plain.run({ id }, ctx) : held.plain.open({ id }, ctx),
		);
		if (result.kind === "done") setTrace(result.value);
	}

	return (
		<section aria-label="Admin search audit">
			<h3>Recent runs</h3>
			<HistoryList history={recent} disabled={action.pending} open={(id) => void open(id, true)} />
			<details>
				<summary>Saved search audits</summary>
				<HistoryList history={history} disabled={action.pending} open={(id) => void open(id, false)} />
			</details>
			{action.error ? <ErrorLine text={action.error} /> : null}
			{trace === null ? (
				<p>This run is no longer retained.</p>
			) : trace === undefined ? null : (
				<pre className={styles.trace}>{JSON.stringify(trace, null, 2)}</pre>
			)}
		</section>
	);
}
