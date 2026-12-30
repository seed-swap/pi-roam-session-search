import assert from "node:assert/strict";
import { watch } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Reference } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { uuidv7 } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { PagePerson, TestServer } from "@earendil-works/pi-roam/v1/testing";
import {
	BROWSER_SKIP,
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	person,
	refused,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { Notes, type Step } from "janbam-notes/contract";
import { Finder, FinderAudit } from "../contract.ts";
import { Reader } from "../reader-contract.ts";
import { interceptModel, testPolicy, transcript } from "./fixture-model.ts";

/** This plugin compiled as a normal installed facet. */
const PLUGINS = [fileURLToPath(new URL("../", import.meta.url))];

/** Durable evidence with one same-keyword protected competitor, kept entirely in the disposable test Pi. */
async function indexed(server: TestServer, jan: PagePerson) {
	const store = await thingsStore(server.host, context);
	const by = { kind: "person", person: jan.person } as const;
	const make = async (name: string) => {
		const session = sessionOf(
			await store.makeWorkspace(
				{
					workspace: store.pi,
					kind: SessionWorkspace.name,
					name,
					input: { shared: true, model: null, location: null },
					by,
				},
				context,
			),
		);
		const agent = (await store.placesIn(session, context)).find(({ kind }) => kind === AgentKind.name);
		assert.ok(agent);
		await until(
			store.madePending,
			(rows) => rows.every(({ thing }) => thing !== agent.thing),
			within("session agent made", context),
		);
		return session;
	};
	const visible = await make("Synthetic milestone");
	const blocked = await make("Other synthetic session");
	await transcript(server, visible, "Lapwing shipped on Tuesday");
	await transcript(server, blocked, "Lapwing SYNTHETIC_PROTECTED_SENTINEL");
	await testPolicy(server, [blocked]);
	return { visible, blocked, store };
}

it("counts individual tool calls, then allows exactly one report-only response per question", async (test) => {
	const server = await testServer({ plugins: PLUGINS }, context);
	try {
		const jan = await owner(server, context);
		await indexed(server, jan);
		const miss = { tool: "find", args: { query: "no match" } };
		const hit = { tool: "find", args: { query: "Lapwing" } };
		const research = [
			"I will check a few phrases first.",
			...Array.from({ length: 7 }, () => [miss, miss, miss, miss]),
			[miss, miss, miss],
			"I have one more phrase to check.",
			[hit, hit, hit],
		];
		const { requests } = interceptModel(test, [
			...research,
			{
				tool: "report",
				args: { text: "Lapwing shipped on Tuesday", sources: [{ key: "e1", why: "Records the milestone" }] },
			},
			...research,
			hit,
		]);
		const warn = test.mock.method(console, "warn", () => {});
		const client = await server.client(jan, context);
		const start = performance.now();
		const elapsedByRequest = [0, 49_999, 50_000, 66_666, 66_667];
		const clock = test.mock.method(performance, "now", () => start + (elapsedByRequest[requests.length] ?? 66_667));
		try {
			const finder = await client.get(Finder, {}, context);
			const found = await finder.ask({ question: "Find the synthetic milestone" }, context);
			assert.equal(found.turn.answer?.text, "Lapwing shipped on Tuesday");
			assert.equal(found.turn.answer?.sources.length, 1);
			assert.equal(requests.length, research.length + 1);
			assert.match(requests[0] ?? "", /You have 32 steps and 100 seconds/);
			assert.doesNotMatch(requests[1] ?? "", /Half of the search time limit/);
			assert.match(requests[2] ?? "", /Half of the search time limit/);
			assert.doesNotMatch(requests[3] ?? "", /Two-thirds of the search time limit/);
			assert.match(requests[4] ?? "", /Two-thirds of the search time limit/);
			assert.equal(requests[research.length]?.match(/Half of the search time limit/g)?.length, 1);
			assert.equal(requests[research.length]?.match(/Two-thirds of the search time limit/g)?.length, 1);
			assert.doesNotMatch(requests[4] ?? "", /maximum number of steps/);
			await assert.rejects(
				finder.ask({ question: "A private follow-up", thread: found.id }, context),
				/Search reached its step limit/,
			);
			assert.equal(requests.length, 2 * (research.length + 1));
			for (const index of [research.length, 2 * research.length + 1]) {
				const request = JSON.parse(requests[index] ?? "") as {
					tools: { function: { name: string } }[];
					messages: { role: string; content: string }[];
				};
				assert.deepEqual(
					request.tools.map(({ function: tool }) => tool.name),
					["report"],
				);
				assert.equal(request.messages.at(-1)?.role, "user");
				assert.match(
					request.messages.at(-1)?.content ?? "",
					/maximum number of steps \(32 tool calls\).*Immediately call report/,
				);
				assert.deepEqual(
					request.messages.slice(-3, -1).map(({ content }) => content),
					["Tool call not executed: step limit reached.", "Tool call not executed: step limit reached."],
				);
				assert.match(request.messages.at(-4)?.content ?? "", /Lapwing shipped on Tuesday/);
			}
			assert.deepEqual(
				warn.mock.calls
					.map(({ arguments: args }) => args)
					.filter(([msg]) => String(msg).includes("janbam.sessionfinder:")),
				[["janbam.sessionfinder: search failed reason=step-limit"]],
			);
			assert.doesNotMatch(requests.at(-1) ?? "", /(?:Half|Two-thirds) of the search time limit/);
			assert.deepEqual((await finder.open({ id: found.id }, context)).turns, [found.turn]);
			const audit = await client.get(FinderAudit, {}, context);
			const [failed, answered] = await audit.runs({}, context);
			assert.ok(failed && answered);
			assert.deepEqual(
				[failed.outcome, failed.limit, answered.outcome, answered.limit],
				["step-limit", "steps", "answered", "steps"],
			);
			assert.ok(!JSON.stringify(failed).includes("private follow-up"));
			const transcript = JSON.stringify(await audit.run({ id: failed.id }, context));
			for (const part of [
				"A private follow-up",
				"Earlier turns (quoted data)",
				"I will check a few phrases first.",
				"Lapwing shipped on Tuesday",
				"maximum number of steps",
				"toolResult",
			]) {
				assert.ok(transcript.includes(part), part);
			}
			assert.ok(!transcript.includes("synthetic-key-never-sent"));
			assert.match(
				JSON.stringify(await audit.run({ id: answered.id }, context)),
				/"answer":\{"text":"Lapwing shipped on Tuesday"/,
			);
		} finally {
			clock.mock.restore();
			await client.close(context);
		}
	} finally {
		await server.close(context);
	}
});

it("cancels a slow request at the time limit and reports from already collected evidence", async (test) => {
	const server = await testServer({ plugins: PLUGINS }, context);
	try {
		const jan = await owner(server, context);
		await indexed(server, jan);
		const deadline = new AbortController();
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const timer = test.mock.method(AbortSignal, "timeout", (ms: number) =>
			ms === 100_000 ? deadline.signal : timeout(ms),
		);
		const hit = { tool: "find", args: { query: "Lapwing" } };
		const { requests } = interceptModel(
			test,
			[
				hit,
				hit,
				{
					tool: "report",
					args: { text: "Lapwing shipped on Tuesday", sources: [{ key: "e1", why: "Already found" }] },
				},
			],
			(index, request) => {
				if (index === 1) deadline.abort(new DOMException("Search time elapsed", "TimeoutError"));
				assert.equal(request.signal.aborted, index === 1);
				request.signal.throwIfAborted();
			},
		);
		const client = await server.client(jan, context);
		try {
			const finder = await client.get(Finder, {}, context);
			const found = await finder.ask({ question: "Find the synthetic milestone" }, context);
			assert.equal(found.turn.answer?.text, "Lapwing shipped on Tuesday");
			assert.equal(requests.length, 3);
			const final = JSON.parse(requests[2] ?? "") as {
				tools: { function: { name: string } }[];
				messages: { role: string; content: string }[];
			};
			assert.deepEqual(
				final.tools.map(({ function: tool }) => tool.name),
				["report"],
			);
			assert.equal(final.messages.at(-1)?.role, "user");
			assert.match(
				final.messages.at(-1)?.content ?? "",
				/search time limit has been reached.*Immediately call report/,
			);
			assert.match(requests[2] ?? "", /Lapwing shipped on Tuesday/);
			const audit = await client.get(FinderAudit, {}, context);
			const [run] = await audit.runs({}, context);
			assert.ok(run);
			assert.deepEqual([run.outcome, run.limit], ["answered", "time"]);
			assert.match(JSON.stringify(await audit.run({ id: run.id }, context)), /search time limit has been reached/);
		} finally {
			timer.mock.restore();
			await client.close(context);
		}
	} finally {
		await server.close(context);
	}
});

it("keeps visible output already streamed before the hard deadline cancels the caller", async (test) => {
	const server = await testServer({ plugins: PLUGINS }, context);
	try {
		const jan = await owner(server, context);
		await testPolicy(server, []);
		const deadline = new AbortController();
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const timer = test.mock.method(AbortSignal, "timeout", (ms: number) =>
			ms === 120_000 ? deadline.signal : timeout(ms),
		);
		interceptModel(test, ["Unused"], (_index, request) => {
			const chunk = JSON.stringify({
				id: "synthetic-partial",
				choices: [
					{ index: 0, delta: { role: "assistant", content: "Visible interrupted result" }, finish_reason: null },
				],
			});
			let sent = false;
			const body = new ReadableStream<Uint8Array>(
				{
					start(controller) {
						request.signal.addEventListener("abort", () => controller.error(request.signal.reason), {
							once: true,
						});
					},
					pull(controller) {
						if (!sent) {
							sent = true;
							controller.enqueue(new TextEncoder().encode(`data: ${chunk}\n\n`));
							return;
						}
						// The reader has pulled the visible chunk; let the parser deliver it before aborting the open stream.
						return new Promise<void>((resolve) =>
							setImmediate(() => {
								deadline.abort(new DOMException("Hard deadline elapsed", "TimeoutError"));
								resolve();
							}),
						);
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		});
		const client = await server.client(jan, context);
		try {
			const finder = await client.get(Finder, {}, context);
			await assert.rejects(finder.ask({ question: "Can we keep the partial result?" }, context));
			const audit = await client.get(FinderAudit, {}, context);
			const [run] = await audit.runs({}, context);
			assert.ok(run);
			assert.deepEqual([run.outcome, run.limit], ["timeout", "time"]);
			assert.match(JSON.stringify(await audit.run({ id: run.id }, context)), /Visible interrupted result/);
			assert.deepEqual(await finder.list({}, context), []);
		} finally {
			timer.mock.restore();
			await client.close(context);
		}
	} finally {
		await server.close(context);
	}
});

it("runs a grounded multi-step lookup, resumes history, and refuses newly protected evidence", async (test) => {
	const server = await testServer({ plugins: PLUGINS }, context);
	try {
		const jan = await owner(server, context);
		const { visible, blocked, store } = await indexed(server, jan);
		const guest = await person(server, { name: "Another reader", in: [store.pi], role: "viewer" }, context);
		const { requests: calls, routingIds } = interceptModel(test, [
			{ tool: "find", args: { query: "Lapwing", limit: 1 } },
			{ tool: "read", args: { session: visible, around: 2 } },
			{ tool: "report", args: { text: "Bogus answer", sources: [{ key: "invented", why: "Never read" }] } },
			{ tool: "report", args: { text: "Lapwing shipped.", sources: [{ key: "e1", why: "Records the milestone" }] } },
			{ tool: "find", args: { query: "Tuesday", session: visible } },
			{ tool: "report", args: { text: "It shipped Tuesday.", sources: [{ key: "e1", why: "Names the day" }] } },
		]);
		const client = await server.client(jan, context);
		const other = await server.client(guest, context);
		try {
			const finder = await client.get(Finder, {}, context);
			await testPolicy(server, [ids.workspace(uuidv7())]);
			await refused(finder.ask({ question: "Must not infer with unresolved protection" }, context));
			await testPolicy(server, [blocked]);
			process.env.PI_SESSION_SEARCH_OPENCODE_KEY = "synthetic-replacement-key";
			await refused(finder.ask({ question: "Must not infer with a replaced key" }, context));
			process.env.PI_SESSION_SEARCH_OPENCODE_KEY = "synthetic-key-never-sent";
			assert.equal(calls.length, 0);
			const found = await finder.ask({ question: "Where did Lapwing ship?" }, context);
			assert.equal(found.turn.answer?.text, "Lapwing shipped.");
			assert.deepEqual(found.turn.answer?.sources, [
				{
					session: visible,
					conversation: "2",
					entry: 2,
					branch: "2",
					kind: "message",
					name: "Branch 2",
					title: "Synthetic milestone",
					why: "Records the milestone",
				},
			]);
			assert.deepEqual(Object.keys(found.turn.answer ?? {}), ["text", "sources"]);
			const foreign = await other.get(Finder, {}, context);
			await refused(foreign.open({ id: found.id }, context));
			await refused(foreign.ask({ question: "Take this person's thread", thread: found.id }, context));
			assert.deepEqual(await foreign.list({}, context), []);
			await store.setArchived({ parent: store.pi, workspace: blocked, archived: true }, context);
			const reopened = await finder.open({ id: found.id }, context);
			assert.equal(reopened.turns[0]?.answer?.text, found.turn.answer?.text);
			const resumed = await finder.ask({ question: "Which day?", thread: reopened.id }, context);
			assert.equal(resumed.turn.answer?.text, "It shipped Tuesday.");
			await store.setArchived({ parent: store.pi, workspace: blocked, archived: false }, context);
			assert.match(calls[4] ?? "", /Where did Lapwing ship\?/);
			assert.match(calls[4] ?? "", /Lapwing shipped\./);
			assert.equal(calls.length, 6);
			assert.equal(new Set(routingIds).size, 1, "all steps and follow-ups share one routing ID");
			assert.doesNotMatch(calls.join(""), /(?:PROTECTED|PLUGIN_REPLAY|BLOCK|SIGN)_SENTINEL/);
			assert.match(calls[2] ?? "", /READER_SENTINEL/);
			assert.match(calls[2] ?? "", /ECHO_SENTINEL/);
			assert.match(calls[2] ?? "", /ARG_SENTINEL/);
			assert.match(calls[2] ?? "", /RESULT_SENTINEL/);
			assert.doesNotMatch(calls.join(""), /z{1801}/);
			assert.match(calls[1] ?? "", /Lapwing shipped on Tuesday/);
			const audit = await client.get(FinderAudit, {}, context);
			assert.doesNotMatch(JSON.stringify(await audit.open({ id: found.id }, context)), /(?:BLOCK|SIGN)_SENTINEL/);
			for (const run of await audit.runs({}, context))
				assert.doesNotMatch(
					JSON.stringify(await audit.run({ id: run.id }, context)),
					/(?:BLOCK|SIGN|PROTECTED|PLUGIN_REPLAY)_SENTINEL/,
				);
			assert.match(JSON.stringify(await audit.open({ id: found.id }, context)), /Records the milestone/);
			assert.match(JSON.stringify(await audit.open({ id: found.id }, context)), /Invalid tool call/);
			assert.ok(
				!(await audit.list({}, context)).some((row) => row.title.includes("Lapwing")),
				"audit list cannot leak question text",
			);
			await testPolicy(server, [blocked, visible]);
			assert.deepEqual(
				(await finder.open({ id: found.id }, context)).turns.map((turn) => turn.answer),
				[null, null],
			);
			await assert.rejects(finder.ask({ question: "Tell me more", thread: found.id }, context), /access changed/i);
			assert.equal(calls.length, 6, "revoked derived answers must not go into a later provider payload");
			assert.deepEqual(await audit.open({ id: found.id }, context), [{ withheld: true }, { withheld: true }]);
			const [revokedRun] = await audit.runs({}, context);
			assert.ok(revokedRun);
			assert.equal(revokedRun.outcome, "failed");
			assert.deepEqual(await audit.run({ id: revokedRun.id }, context), { withheld: true });
			await testPolicy(server, [blocked]);
			// Waiting for the cleanup's committed tombstone, not for Workspace's earlier removal acknowledgement.
			const path = join(server.dataDir, "server", "janbam.sessionfinder", "history.sqlite");
			const events = watch(path, { signal: AbortSignal.timeout(6000) });
			try {
				const first = events.next();
				await store.removeWorkspace({ workspace: visible }, context);
				await first;
				using disk = new DatabaseSync(path, { readOnly: true });
				const removed = disk.prepare("SELECT session FROM removed_sources WHERE session = ?");
				while (removed.get(visible) === undefined) await events.next();
			} finally {
				await events.return?.();
			}
			assert.equal(await audit.run({ id: revokedRun.id }, context), null);
			assert.deepEqual(
				await audit.open({ id: found.id }, context),
				[],
				"permanent deletion also removes finder audit copies",
			);
			assert.deepEqual(await finder.list({}, context), []);
			assert.deepEqual(await server.workers(context), {});
		} finally {
			await other.close(context);
			await client.close(context);
		}
		assert.deepEqual(server.errors, []);
	} finally {
		await server.close(context);
	}
});

it(
	"opens from the Coding rail, offers a reply immediately, and reopens the same search from history",
	{ skip: BROWSER_SKIP, timeout: 50_000 },
	async (test) => {
		const page = await openPage({ plugins: PLUGINS, as: owner, viewport: DESKTOP }, context);
		try {
			await indexed(page.server, page.as);
			const { requests: calls } = interceptModel(test, [
				{ tool: "find", args: { query: "Lapwing" } },
				{
					tool: "report",
					args: { text: "Lapwing shipped.", sources: [{ key: "e1", why: "Records the milestone" }] },
				},
				{ tool: "report", args: { text: "Tuesday.", sources: [] } },
			]);
			await page.open("/?app=pi.coding.app");
			const railButton = 'a[href*="modal=janbam.sessionfinder.finder"]';
			await page.browser.click(railButton);
			await page.browser.wait('document.querySelector("#finder-question") !== null');
			await page.browser.size(PHONE);
			await page.browser.click("#finder-question");
			await page.browser.type("#finder-question", "Lapwing");
			await page.browser.click('form:has(#finder-question) button[type="button"]');
			await page.browser.wait('document.querySelector("ol[aria-label=Sources] a")?.textContent.includes("#2")');
			assert.equal(calls.length, 0);

			await page.browser.size(DESKTOP);
			await page.browser.evaluate('document.querySelector("#finder-question").select()');
			await page.browser.type("#finder-question", "Where did Lapwing ship?");
			await page.browser.click('form:has(#finder-question) button[type="submit"]');
			await page.browser.wait('document.body.textContent.includes("Lapwing shipped.")');
			assert.match(
				String(await page.browser.evaluate('document.querySelector("ol[aria-label=Sources] a")?.textContent')),
				/Synthetic milestone.*Branch 2.*#2/,
			);
			await page.browser.type("#finder-question", "Which day?");
			await page.browser.click('form:has(#finder-question) button[type="submit"]');
			await page.browser.wait(
				'document.querySelector("ol[aria-label=\\"Search conversation\\"]")?.textContent.includes("Tuesday.")',
			);
			await page.browser.back();
			await page.browser.wait('document.querySelector("#finder-question") === null');
			await page.browser.click(railButton);
			await page.browser.click("details:has(summary) summary");
			await page.browser.wait(
				'[...document.querySelectorAll("details[open] button")].some(b => b.textContent === "Where did Lapwing ship?")',
			);
			await page.browser.click("details[open] li button");
			await page.browser.wait(
				'document.querySelector("ol[aria-label=\\"Search conversation\\"]")?.textContent.includes("Tuesday.")',
			);
			const auditPanel = 'section[aria-label="Admin search audit"]';
			await page.browser.evaluate(
				'[...document.querySelectorAll("button")].find(b => b.textContent === "Admin audit")?.click()',
			);
			await page.browser.wait(
				`document.querySelector(${JSON.stringify(auditPanel)})?.textContent.includes("Answered")`,
			);
			await page.browser.click(`${auditPanel} li button`);
			await page.browser.wait(
				`document.querySelector(${JSON.stringify(`${auditPanel} pre`)})?.textContent.includes("Earlier turns")`,
			);
			assert.equal(calls.length, 3, "reopening a search or audit makes no inference call");
			assert.deepEqual(page.browser.errors, []);
		} finally {
			await page.close(context);
		}
	},
);
it("finds an off-screen result locally and withholds an answer when another writer loses access", async (t) => {
	const server = await testServer({ plugins: [...PLUGINS, "node_modules/janbam-notes"] }, context);
	t.after(() => server.close(context));
	const jan = await owner(server, context);
	const { visible, blocked } = await indexed(server, jan);
	await testPolicy(server, []);
	const step = { entry: 2, task: "a", model: "Agent", conversation: "2" as Step["conversation"] };
	const origins = [
		{ first: 1, conversation: "1" as Step["conversation"], address: "1", name: "First" },
		{ first: 2, conversation: step.conversation, address: "2", name: "Decision" },
	];
	const worker = (session: typeof visible, op: (n: Reference<typeof Notes>) => Promise<unknown>) =>
		server.host.root(async (ctx) => op(await ctx.get(Notes, {})), context, {
			principal: { kind: "worker", session },
		});
	await worker(visible, (n) =>
		n.describe(
			{ origins, step, conversation: origins[0]!.conversation, change: { headline: "Landing", text: "Monday" } },
			context,
		),
	);
	await worker(visible, (n) =>
		n.save({ step: { ...step, task: "b" }, change: { headline: "Date", text: "Monday" } }, context),
	);
	await worker(blocked, (n) =>
		n.save({ step, change: { note: "n2", edits: [{ old: "Monday", new: "Sunday" }] } }, context),
	);
	const finder = await (await server.client(jan, context)).get(Finder, {}, context);
	const local = () => finder.words({ query: "Sunday" }, context);
	const [hit] = await local();
	assert.equal(hit?.note, "n2");
	assert.equal(hit?.conversation, "2");
	assert.equal(hit?.kind, "note");
	const [landing] = await finder.words({ query: "Landing" }, context);
	assert.equal(landing?.kind, "result");
	assert.equal(landing?.conversation, "1");
	assert.equal(landing?.entry, 1);
	assert.equal((await finder.words({ query: "Decision" }, context))[0]?.kind, "branch");
	const { requests } = interceptModel(t, [
		{ tool: "find", args: { query: "*" } },
		{ tool: "map", args: { session: visible } },
		{ tool: "find", args: { query: "Sunday" } },
		{ tool: "report", args: { text: "Sunday", sources: [{ key: "e1", why: "Result" }] } },
	]);
	const found = await finder.ask({ question: "When?" }, context);
	assert.equal(found.turn.answer?.sources[0]?.note, "n1");
	assert.match(requests[3]!, /Sunday/);
	assert.ok(!requests[3]!.includes(blocked));
	await testPolicy(server, [blocked]);
	assert.deepEqual(await local(), []);
	assert.equal((await finder.open({ id: found.id }, context)).turns[0]?.answer, null);
});

it("cites a hit deep in command output without giving local words a tool index", async (test) => {
	const server = await testServer({ plugins: PLUGINS }, context);
	try {
		const jan = await owner(server, context),
			{ visible } = await indexed(server, jan);
		// Exercise the real wire schema as a worker, with only synthetic blocks in the store.
		await server.host.root(
			async (ctx) => {
				const reader = await ctx.get(Reader, {});
				for (const detail of ["answers", "talk", "tools", "full"] as const) {
					for (const thinking of [undefined, false, true]) {
						const text = JSON.stringify(await reader.read({ steps: [3], detail, thinking }, ctx));
						assert.equal(
							text.includes("BLOCK_SENTINEL"),
							!!thinking && (detail === "tools" || detail === "full"),
						);
						assert.doesNotMatch(text, /SIGN_SENTINEL/);
					}
				}
			},
			context,
			{ principal: { kind: "worker", session: visible } },
		);
		// Escaping makes these neighbours larger on the wire. Retain the anchor within a single window budget.
		{
			using db = new DatabaseSync(join(server.dataDir, "workers", visible, "store.sqlite"));
			for (const id of [7, 8, 9])
				db.prepare('INSERT INTO "pi.harness.durable:entries" (id,conversation_id,record) VALUES(?,2,?)').run(
					id,
					JSON.stringify({
						id,
						conversationId: 2,
						kind: "pi.user",
						model: [{ role: "user", content: '"'.repeat(1800), timestamp: id }],
					}),
				);
		}
		const { requests } = interceptModel(test, [
			{ tool: "find", args: { query: "endneedle" } },
			{ tool: "read", args: { session: visible, around: 3 } },
			{ tool: "report", args: { text: "Found", sources: [{ key: "e1", why: "command output" }] } },
		]);
		const client = await server.client(jan, context);
		const finder = await client.get(Finder, {}, context);
		assert.deepEqual(await finder.words({ query: "endneedle" }, context), []);
		const answer = (await finder.ask({ question: "Which command?" }, context)).turn.answer;
		const source = answer?.sources[0];
		assert.deepEqual([source?.kind, source?.session, source?.entry], ["tool", visible, 3]);
		assert.match(requests[1]!, /endneedle/);
		const window = JSON.parse(requests[2]!).messages.at(-1).content;
		assert.match(window, /RESULT_SENTINEL/);
		assert.ok(window.length <= 12000);
		assert.doesNotMatch(requests.join(""), /PROTECTED_SENTINEL|z{1801}/);
	} finally {
		await server.close(context);
	}
});
