import { join } from "node:path";
import {
	allow,
	type CallerKey,
	type Context,
	type Ctx,
	constant,
	defineFacet,
	deny,
	forbidden,
	invalid,
	method,
	obj,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	SessionId,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	ConfigFiles,
	callerKey,
	configFile,
	Gives,
	ServerRuntime,
	serveSelections,
	uuidv7,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { approvedSettings, blockedPlaces, type FinderConfig, FinderFile } from "./config.ts";
import { type Answer, Finder, FinderAudit, type RunOutcome } from "./contract.ts";
import { Disclosure } from "./disclosure.ts";
import { holdProtection, serveDoors } from "./doors-server.ts";
import type { Passage } from "./evidence.ts";
import { explore, type Request, Sessions } from "./explore.ts";
import { visibleTurns } from "./findings.ts";
import { History } from "./history.ts";
import { openCodeInfer } from "./opencode.ts";
import { finderPlugin } from "./plugin.ts";
import { protectionOf, transcriptPermit, workerSession } from "./policy.ts";
import { TranscriptAccess } from "./policy-contract.ts";
import type { ProtectionBook } from "./protection-book.ts";
import { Reader } from "./reader-contract.ts";
import { DEFAULT_STRATEGY, research, SearchStepLimitError, SearchTimeLimitError } from "./research.ts";
import { RunTrace } from "./run-trace.ts";

/** Stop gathering evidence after this many milliseconds, including time spent waiting on the provider. */
const TIMEOUT = 100_000;
/** Leave this many milliseconds after the research cutoff for one final report. */
const REPORT_GRACE = 20_000;

/** The native permanent-removal hook alone sends these requests. */
const HistoryCleanup = finderPlugin.local("history-cleanup", {
	version: 1,
	params: {},
	members: { remove: method(obj({ session: SessionId })) },
});

export default defineFacet((host, facet) => {
	facet.contribute(ConfigFiles, [FinderFile]);
	serveDoors(host);
	serveSelections(host, [Sessions]);
	// Reader and hosted research share live network, native and protection checks; reading needs no inference key.
	host.serve(
		Reader,
		(_params, principal, _admitted, self) => {
			if (principal.kind !== "worker") throw forbidden("Session only");
			const runtime = self.registry(ServerRuntime);
			const file = self.follow(configFile(self, FinderFile).attach);
			const book = holdProtection(self);
			const run = (request: Request, ctx: Context) =>
				inScope(
					runtime.value,
					callerKey(principal),
					ctx,
					() => file.value,
					book.value,
					(access, root) => explore(root, runtime.value, access, principal.session, request),
				);
			return {
				picture: (args, ctx) => run({ ...args, kind: "picture" }, ctx),
				find: (args, ctx) => run({ ...args, kind: "find" }, ctx),
				map: (args, ctx) => run({ ...args, kind: "map" }, ctx),
				read: (args, ctx) => run({ ...args, kind: "read" }, ctx),
			};
		},
		{ admit: (_params, p) => constant(p.kind === "worker" ? allow({}) : deny("Session only")), untraced: true },
	);
	facet.contribute(SessionRemoved, async (session, ctx) => {
		await (await ctx.get(HistoryCleanup, {})).remove({ session }, ctx);
	});
	host.serve(
		HistoryCleanup,
		(_params, self) => {
			const runtime = self.registry(ServerRuntime);
			const history = self.open(
				async () => historyAt(runtime.value),
				(db) => db.close(),
			);
			const book = holdProtection(self);
			return {
				remove: async ({ session }) => {
					history.value.purge(session);
					book.value.unprotect(session);
					return null;
				},
			};
		},
		{ untraced: true },
	);
	// Hot-reload and client lifetimes do not grant any authority. Principal identity comes only from admission.
	host.serve(
		TranscriptAccess,
		(_params, self) => {
			const runtime = self.registry(ServerRuntime);
			const file = self.follow(configFile(self, FinderFile).attach);
			const book = holdProtection(self);
			return {
				// Evaluate the entire directory at one instant, not one stale answer per session.
				directory: async ({ caller, sessions, archives }, ctx) => {
					const config = file.value;
					return inScope(
						runtime.value,
						caller,
						ctx,
						() => file.value,
						book.value,
						async (access) => {
							await access.hold(sessions, ctx.abortSignal);
							const walls = blockedPlaces(config);
							if (!walls || config?.generation !== file.value?.generation) throw forbidden("Protection changed");
							const policy = protectionOf(book.value, config, walls);
							// Both lists must describe the same live read, including denied rooms marked directly.
							const allowed: SessionId[] = [],
								marked: SessionId[] = [];
							for (const id of sessions) {
								const read = access.read(id);
								if (read) allowed.push(id);
								if (read?.protected || policy.marked(id)) marked.push(id);
							}
							return {
								allowed: [
									...allowed,
									...archives
										.filter(
											({ id, place }) =>
												!policy.marked(id) && !policy.marked(place) && !policy.marked(PI_WORKSPACE),
										)
										.map((a) => a.id),
								],
								marked,
							};
						},
					);
				},
				readable: async ({ caller, session }, ctx) => {
					const current = file.value;
					const boundaries = blockedPlaces(current);
					const valid = await holdBoundaries(ctx, boundaries);
					const held = await transcriptPermit(runtime.value.host, caller, session, () =>
						current?.generation === file.value?.generation && valid() && boundaries !== null
							? protectionOf(book.value, current, boundaries)
							: null,
					);
					try {
						return held?.now() ?? null;
					} finally {
						held?.release();
					}
				},
			};
		},
		{ untraced: true },
	);

	// Person and worker calls share one service; only the separate audit contract returns internals.
	const running = new Set<string>();
	host.serve(
		Finder,
		(_params, _principal, { asker }, self) => {
			const runtime = self.registry(ServerRuntime);
			const file = self.follow(configFile(self, FinderFile).attach);
			const book = holdProtection(self);
			const history = self.open(
				async () => historyAt(runtime.value),
				(db) => db.close(),
			);
			return {
				// No model, approval or search history needed for a literal lookup.
				words: ({ query }, ctx) =>
					inScope(
						runtime.value,
						asker,
						ctx,
						() => file.value,
						book.value,
						async (access, root) => {
							const rows = (await explore(root, runtime.value, access, workerSession(asker), {
								kind: "evidence",
								query,
								limit: 30,
							})) as Passage[];
							return rows
								.filter((r) => access.read(r.session) && r.writers.every((id) => access.read(id)))
								.map(({ writers: _writers, at: _at, text, ...source }) => ({ ...source, why: text }));
						},
					),
				list: async () => history.value.list(asker),
				open: async ({ id }, ctx) => {
					const saved = history.value.open(asker, id);
					if (saved === null) throw forbidden("Search is not available");
					return inScope(
						runtime.value,
						asker,
						ctx,
						() => file.value,
						book.value,
						async (access) => {
							await access.hold(saved.flatMap(({ disclosed }) => disclosed));
							return { id, turns: visibleTurns(saved, access) };
						},
					);
				},
				ask: async ({ question: input, thread }, ctx) => {
					const question = input.trim();
					if (question === "") throw invalid("args", "Enter a search question");
					if (running.has(asker)) throw invalid("args", "A search is already running");
					const apiKey = process.env.PI_SESSION_SEARCH_OPENCODE_KEY;
					const config = file.value;
					const current = !apiKey ? null : approvedSettings(config, Date.now(), apiKey);
					if (current === null || !apiKey)
						throw forbidden(
							"Search is disabled until the owner approves and configures a no-training model workspace",
						);
					const saved = thread === undefined ? [] : history.value.open(asker, thread);
					if (saved === null) throw forbidden("Search is not available");
					if (saved.length >= 16) throw invalid("args", "This search is full. Start a new search.");
					const id = thread ?? uuidv7();
					const runId = uuidv7();
					// Worker questions and follow-up context are source-derived even if model setup fails before the first request.
					const disclosed = saved.flatMap((entry) => entry.disclosed);
					const origin = workerSession(asker);
					if (origin !== null) disclosed.push(origin);
					const trace = new RunTrace(question, disclosed);
					let outcome: RunOutcome = "failed";
					let answer: Answer | null = null;
					// The research cutoff stops model requests, but must not abort the shared evidence scope before the report.
					const context = ctx.abortSignal;
					const startedAt = performance.now();
					const cutoff = AbortSignal.timeout(TIMEOUT);
					const deadline = AbortSignal.timeout(TIMEOUT + REPORT_GRACE);
					const signal = context === undefined ? deadline : AbortSignal.any([context, deadline]);
					running.add(asker);
					try {
						const completed = await inScope(
							runtime.value,
							asker,
							withAbortSignal(signal, ctx),
							() => file.value,
							book.value,
							async (access, root) => {
								const approved = () => {
									if (
										file.value?.generation !== config?.generation ||
										approvedSettings(file.value, Date.now(), apiKey) === null
									) {
										throw new Error(
											"Search protection or model approval changed. Check the settings and try again.",
										);
									}
								};
								approved();
								const infer = await openCodeInfer(apiKey, id);
								const result = await research({
									question,
									history: saved.map(({ turn }) => turn),
									trace,
									strategy: current.prompt ?? DEFAULT_STRATEGY,
									lookup: async (args, abort) =>
										(await runtime.value.host.root(
											(inner) =>
												explore(inner, runtime.value, access, workerSession(asker), {
													...args,
													hosted: true,
													kind: "evidence",
												}),
											withAbortSignal(abort, root),
										)) as Passage[],
									access,
									signal,
									timing: { startedAt, budgetMs: TIMEOUT, cutoff },
									infer: (payload, abort, verify, observe) =>
										infer(
											payload,
											abort,
											() => {
												verify();
												approved();
											},
											observe,
										),
								});
								// Commit and hand back the answer in this same synchronous publication step.
								access.assertHosted(result.disclosed, signal);
								approved();
								const turn = { question, answer: result.answer };
								history.value.append(
									asker,
									id,
									saved.length,
									{ turn, disclosed: result.disclosed },
									result.audit,
								);
								return { id, turn };
							},
						);
						outcome = "answered";
						answer = completed.turn.answer;
						return completed;
					} catch (error) {
						// Record one countable event per failed run without exposing errors, identities or search content.
						const reason =
							error instanceof SearchStepLimitError
								? "step-limit"
								: error instanceof SearchTimeLimitError ||
										(deadline.aborted && signal.reason === deadline.reason)
									? "timeout"
									: signal.aborted
										? "cancelled"
										: "failed";
						outcome = reason;
						if (reason === "timeout") trace.limit ??= "time";
						console.warn(`janbam.sessionfinder: search failed reason=${reason}`);
						throw error;
					} finally {
						// A cancelled caller must not cancel the archive write. A disk failure must not mask the search outcome.
						try {
							history.value.recordRun(runId, trace.finish(outcome, answer));
						} catch {
							console.error("janbam.sessionfinder: could not archive search run");
						}
						running.delete(asker);
					}
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "server"
						? deny("A signed-in person or session agent only")
						: allow({ asker: callerKey(principal) }),
				),
			untraced: true,
		},
	);

	// Only a global Admin person, not a local project Admin or any worker, can see recorded tool activity.
	host.serve(
		FinderAudit,
		(_params, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const file = self.follow(configFile(self, FinderFile).attach);
			const book = holdProtection(self);
			const history = self.open(
				async () => historyAt(runtime.value),
				(db) => db.close(),
			);
			return {
				list: async () => history.value.list(),
				runs: async () => history.value.runs(),
				run: async ({ id }, ctx) => {
					const saved = history.value.run(id);
					if (saved === null) return null;
					return inScope(
						runtime.value,
						callerKey(principal),
						ctx,
						() => file.value,
						book.value,
						async (access) => {
							await access.hold(saved.disclosed);
							// As with saved search audits, one inaccessible source withholds the entire transcript.
							if (saved.disclosed.some((session) => access.read(session) === null)) return { withheld: true };
							return { ...saved.summary, transcript: saved.transcript };
						},
					);
				},
				open: async ({ id }, ctx) => {
					const saved = history.value.audit(id);
					return inScope(
						runtime.value,
						callerKey(principal),
						ctx,
						() => file.value,
						book.value,
						async (access) => {
							await access.hold(saved.flatMap(({ disclosed }) => disclosed));
							const visible = visibleTurns(saved, access);
							return saved.map((entry, i) => (visible[i]?.answer == null ? { withheld: true } : entry));
						},
					);
				},
			};
		},
		{
			admit: (_params, principal, self) => {
				const denied = deny("Search audit is for global Admins");
				if (principal.kind !== "person") return constant(denied);
				const { answers } = self.get(Gives, { workspace: PI_WORKSPACE, callerKey: callerKey(principal) });
				return self.derive([answers], ([now]) =>
					Object.values(now).some(
						(entry) => entry.kind === Workspace.name && entry.depth === 0 && entry.ticks.includes("share"),
					)
						? allow({})
						: denied,
				);
			},
			untraced: true,
		},
	);
});

/** The Finder, audit and native removal hook share one private store location. */
function historyAt(runtime: ServerRuntime): History {
	return new History(join(runtime.dataDir, "server", "janbam.sessionfinder", "history.sqlite"));
}

/** Once a configured boundary stops resolving, deny hosted inference until the configuration is corrected. */
async function holdBoundaries(
	ctx: Ctx<PiRoamPrincipal>,
	blocked: ReadonlySet<WorkspaceId> | null,
): Promise<() => boolean> {
	if (blocked === null) return () => false;
	const holds: Reference<typeof WorkspaceKindOf>[] = [];
	// WorkspaceKindOf reads the stored line, so archived scopes remain configured for a later restore.
	for (const workspace of blocked) holds.push(await ctx.get(WorkspaceKindOf, { workspace }));
	return () => holds.every((ref) => ref.state.value.kind === "live" && ref.kind.value !== null);
}

/** Hold the shared policy as trusted server code while carrying exactly the admitted principal's identity. */
function inScope<T>(
	runtime: ServerRuntime,
	caller: CallerKey,
	ctx: Context,
	config: () => FinderConfig,
	book: ProtectionBook,
	operation: (access: Disclosure, root: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return runtime.host.root(async (root) => {
		const current = config();
		const boundaries = blockedPlaces(current);
		const valid = await holdBoundaries(root, boundaries);
		if (boundaries === null || !valid()) throw forbidden("Search protection has an unresolved or invalid workspace");
		const live = () => current?.generation === config()?.generation && valid();
		const access = new Disclosure(
			(session) =>
				transcriptPermit(runtime.host, caller, session, () =>
					live() ? protectionOf(book, current, boundaries) : null,
				),
			live,
		);
		try {
			return await operation(access, root);
		} finally {
			access.close();
		}
	}, ctx);
}
