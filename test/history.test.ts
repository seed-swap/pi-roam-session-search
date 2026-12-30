import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { callerKey } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { History } from "../history.ts";
import { RunTrace } from "../run-trace.ts";

it("migrates a v1 worker-origin trace and purges it by source without damaging unrelated history", async () => {
	const dir = await mkdtemp(join(tmpdir(), "finder-history-"));
	const file = join(dir, "history.sqlite");
	const origin = ids.session("origin");
	const worker = callerKey({ kind: "worker", session: origin });
	const thread = "11111111-1111-1111-1111-111111111111";
	const independent = "22222222-2222-2222-2222-222222222222";
	const direct = callerKey({ kind: "person", person: ids.person("person"), name: "Reader" });
	try {
		{
			using old = new DatabaseSync(file);
			old.exec(`CREATE TABLE searches (id TEXT PRIMARY KEY, asker TEXT NOT NULL, title TEXT NOT NULL, updatedAt INTEGER NOT NULL) STRICT;
			CREATE TABLE turns (id TEXT NOT NULL REFERENCES searches(id), seq INTEGER NOT NULL, visible TEXT NOT NULL, audit TEXT NOT NULL, PRIMARY KEY (id, seq)) STRICT;
			PRAGMA user_version = 1;`);
			old.prepare("INSERT INTO searches VALUES (?, ?, 'Secret test prompt', 1)").run(thread, worker);
			old.prepare("INSERT INTO turns VALUES (?, 1, ?, '[]')").run(
				thread,
				JSON.stringify({
					turn: { question: "Secret test prompt", answer: { text: "Only from the worker question", sources: [] } },
					disclosed: [],
				}),
			);
		}
		const history = new History(file);
		try {
			assert.deepEqual(history.audit(thread)[0]?.disclosed, [origin]);
			const entry = {
				turn: { question: "Unrelated question", answer: { text: "Unrelated answer", sources: [] } },
				disclosed: [],
			};
			history.append(direct, independent, 0, entry, []);
			history.purge(origin);
			assert.equal(history.open(worker, thread), null);
			assert.deepEqual(history.audit(thread), []);
			assert.equal(history.open(direct, independent)?.[0]?.turn.answer?.text, "Unrelated answer");
			assert.throws(
				() => history.append(worker, thread, 0, { ...entry, disclosed: [origin] }, []),
				/permanently removed/,
			);
		} finally {
			history.close();
		}
	} finally {
		await rm(dir, { recursive: true });
	}
});

it("retains the last 100 run transcripts without pruning saved searches or reviving removed sources", async () => {
	const dir = await mkdtemp(join(tmpdir(), "finder-run-audit-"));
	const history = new History(join(dir, "history.sqlite"));
	const person = callerKey({ kind: "person", person: ids.person("owner"), name: "Owner" });
	const source = ids.session("archived-source");
	const thread = "11111111-1111-1111-1111-111111111111";
	const runId = (i: number) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`;
	try {
		history.append(person, thread, 0, { turn: { question: "Keep me", answer: null }, disclosed: [] }, []);
		for (let i = 0; i <= 100; i++) {
			const trace = new RunTrace(`Question ${i}`, i === 100 ? [source] : []);
			history.recordRun(runId(i), trace.finish("failed", null));
		}
		assert.deepEqual(
			history.runs().map(({ id }) => id),
			Array.from({ length: 100 }, (_, i) => runId(100 - i)),
		);
		assert.equal(history.run(runId(0)), null);
		assert.equal(history.open(person, thread)?.[0]?.turn.question, "Keep me");
		assert.deepEqual(history.run(runId(100))?.disclosed, [source]);
		history.purge(source);
		assert.equal(history.run(runId(100)), null);
		history.recordRun(runId(101), new RunTrace("Must not reappear", [source]).finish("failed", null));
		assert.equal(history.run(runId(101)), null);
		assert.equal(history.runs().length, 99);
	} finally {
		history.close();
		await rm(dir, { recursive: true });
	}
});

it("archives visible partial output but strips provider-private fields even on failure", () => {
	const trace = new RunTrace("Question", []);
	trace.record({
		role: "assistant",
		api: "openai-completions",
		provider: "opencode-go",
		model: "synthetic",
		stopReason: "error",
		content: [
			{ type: "thinking", thinking: "PRIVATE_REASONING", thinkingSignature: "PRIVATE_SIGNATURE" },
			{ type: "text", text: "Visible output", textSignature: "PRIVATE_TEXT_SIGNATURE" },
			{
				type: "toolCall",
				name: "search",
				id: "call-1",
				arguments: { terms: ["visible"] },
				thoughtSignature: "PRIVATE_TOOL_SIGNATURE",
			},
		],
		errorMessage: "PRIVATE_PROVIDER_ERROR",
		timestamp: 1,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	const transcript = JSON.stringify(trace.finish("failed", null));
	assert.match(transcript, /Visible output/);
	assert.match(transcript, /call-1/);
	assert.doesNotMatch(transcript, /PRIVATE_/);
});
