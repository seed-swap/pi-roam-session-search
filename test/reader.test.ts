import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { best, type Passage, passages } from "../evidence.ts";
import { pageText, readPage } from "../pages.ts";
import { snapshot } from "../snapshot.ts";
import { cost, overview, volume } from "../volume.ts";

/** A live WAL writer, including an unused fork and a non-branch. */
function fixture(t: import("node:test").TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "reader-"));
	const file = join(dir, "store.sqlite");
	const db = new DatabaseSync(file);
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true });
	});
	db.exec(`PRAGMA journal_mode=WAL;CREATE TABLE chord_store_schema(version);INSERT INTO chord_store_schema VALUES(4);CREATE TABLE chord_documents(id,kind,retired_at,version); CREATE TABLE chord_revisions(document_id,kind,seq,content,version);
 CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY,conversation_id,record,"record$v" DEFAULT 1,"$v" DEFAULT 1); CREATE TABLE "pi.harness.durable:conversations" (id INTEGER PRIMARY KEY,owner_conversation_id,record,"record$v" DEFAULT 1,"$v" DEFAULT 1);`);
	for (const row of [
		{ id: 1 },
		{ id: 2, parent: { conversationId: 1, at: 11 } },
		{ id: 3, parent: { conversationId: 2, at: 9 } },
		{ id: 4, owner: {} },
		{ id: 5, parent: { conversationId: 1, at: 11 } },
	])
		db.prepare('INSERT INTO "pi.harness.durable:conversations" (id,owner_conversation_id,record) VALUES(?,?,?)').run(
			row.id,
			row.owner ? 1 : 0,
			JSON.stringify(row),
		);
	const put = (id: number, conversationId = 1, role = "user", content: unknown = "clock ".repeat(60)) =>
		db.prepare('INSERT INTO "pi.harness.durable:entries" (id,conversation_id,record) VALUES(?,?,?)').run(
			id,
			conversationId,
			JSON.stringify({
				id,
				conversationId,
				kind: "test",
				model: [{ role, content, timestamp: id, usage: { totalTokens: 900 }, isError: true, toolCallId: "x" }],
			}),
		);
	for (let i = 1; i <= 30; i++) put(i);
	put(31, 2);
	put(32, 3);
	put(33, 4);
	put(34, 1, "assistant", [{ type: "toolCall", id: "x", name: "bash", arguments: { command: "test" } }]);
	put(35, 1, "toolResult", [{ type: "text", text: "failed ".repeat(3000) }]);
	return { db, file, put };
}
const info = { session: "demo", title: "Title", summary: "", state: "idle" };
it("reads only committed steps while writing, numbers inherited cuts, and refuses unknown formats", async (t) => {
	const { db, file, put } = fixture(t);
	db.exec("BEGIN IMMEDIATE");
	put(36);
	const v = volume(info, await snapshot(file));
	db.exec("COMMIT");
	assert.deepEqual(
		overview(v).branches.map((b) => [b.address, b.last]),
		[
			["1", 34],
			["1.1", 31],
			["1.2", 32],
		],
	);
	assert.deepEqual(
		readPage(v, { branch: "1.2" }).steps.map((s) => s.step),
		[1, 2, 3, 4, 5, 6, 7, 8, 9, 32],
	);
	assert.equal(overview(volume(info, await snapshot(file))).branches[0]?.last, 36);
	db.exec("UPDATE chord_store_schema SET version=999");
	await assert.rejects(snapshot(file), /format/);
});
it("walks every level in both directions and recovers a long result exactly", async (t) => {
	const { file } = fixture(t);
	const v = volume(info, await snapshot(file));
	for (const detail of ["answers", "talk", "tools", "full"] as const) {
		const expected = Array.from({ length: 30 }, (_, i) => i + 1);
		if (detail !== "answers") expected.push(34);
		for (const backwards of [false, true]) {
			let page = readPage(v, { detail, max_tokens: 600, ...(backwards ? {} : { from: 1 }) });
			const ids: number[] = [];
			for (;;) {
				assert.ok(page.steps.length && ids.length < 32);
				const here = page.steps.map((s) => s.step);
				if (backwards) ids.unshift(...here);
				else ids.push(...here);
				const more = backwards ? page.previous : page.next;
				if (!more) break;
				page = readPage(v, more);
			}
			assert.deepEqual(ids, expected);
		}
	}
	let p = readPage(v, { detail: "full", steps: [34], max_tokens: 600 });
	let text = "";
	for (;;) {
		text += p.steps[0]!.calls?.[0]?.result;
		if (!p.rest) break;
		p = readPage(v, p.rest);
	}
	assert.equal(text, "failed ".repeat(3000));
});

import { keywords, matches } from "../matches.ts";

it("finds phrases and prefixes once across forks and opens the exact failed tool", async (t) => {
	const v = volume(info, await snapshot(fixture(t).file));
	assert.equal(matches(v, { query: '"clock clock" clo*' }).length, 32);
	assert.equal(matches(v, { query: "lock" }).length, 0);
	const hit = matches(v, { query: "fail*", session: "demo", in: "tools" })[0]!;
	assert.equal(readPage(v, hit.read).steps[0]?.step, 34);
	assert.equal(matches(v, { query: "failed" }).length, 0);
});
it("refuses unfamiliar text encodings and never prints internal blocks or signatures", async (t) => {
	const { file, put } = fixture(t);
	put(36, 1, "assistant", [
		{ type: "thinking", thinking: "PRIVATE", thinkingSignature: "SIGN" },
		{ type: "text", text: "Published" },
	]);
	const v = volume(info, await snapshot(file));
	assert.doesNotMatch(JSON.stringify(readPage(v, { steps: [36], detail: "full" })), /PRIVATE|SIGN/);
	put(37, 1, "user", [{ type: "text", value: "new format" }]);
	await assert.rejects(snapshot(file), /format/);
});
it("leaves prior steps before an empty forward page and stops on cancellation", async (t) => {
	const { file } = fixture(t);
	const v = volume(info, await snapshot(file));
	assert.equal(readPage(v, { after: 34 }).left.before.steps, 31);
	await assert.rejects(snapshot(file, { signal: AbortSignal.abort() }), { name: "AbortError" });
});
it("lets the server release a writer lock while a read waits, and skips tool output in network scans", async (t) => {
	const { file, db } = fixture(t);
	db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
	const pending = snapshot(file, { messagesOnly: true });
	setImmediate(() => db.exec("COMMIT"));
	const data = await pending;
	assert.equal(
		data.lines[0]!.entries.some((e) => e.id === 35),
		false,
	);
	assert.equal(matches(volume(info, data), { query: "clock" }).length, 32);
});
it("puts only the in-flight question behind previous answers", async (t) => {
	const { file, put } = fixture(t);
	put(36);
	const v = volume(info, await snapshot(file));
	assert.equal(matches(v, { query: "clock" }, undefined, true).at(-1)?.step, 36);
	assert.equal(matches(v, { query: "clock" })[0]?.step, 36);
	for (let id = 37; id <= 41; id++)
		put(id, 1, "assistant", [
			{ type: "text", text: id === 37 ? "clock" : "" },
			{ type: "toolCall", id: String(id), name: "bash", arguments: {} },
		]);
	assert.notEqual(matches(volume(info, await snapshot(file)), { query: "clock" }, undefined, true)[0]?.step, 37);
	put(42, 1, "assistant", [{ type: "text", text: "finished" }]);
	const around = passages(volume(info, await snapshot(file)), { around: 36 }, []);
	assert.equal(around[0]?.entry, 36);
	assert.ok(around.some((p) => p.text === "finished"));
});
it("finds words inside continuous Chinese but never across punctuation", async (t) => {
	const { file, put } = fixture(t);
	put(36, 1, "user", "需要压缩吗");
	put(37, 1, "user", "解压，缩小");
	assert.deepEqual(
		matches(volume(info, await snapshot(file)), { query: "压缩" }).map((h) => h.step),
		[36],
	);
});

it("pages recorded thinking only when explicitly selected on detailed reads", async (t) => {
	const { file, put } = fixture(t);
	const sample = "SYNTHETIC🟣".repeat(1400);
	put(36, 1, "assistant", [
		{ type: "thinking", thinking: sample, thinkingSignature: "SIGN" },
		{ type: "thinking", redacted: true, thinking: "REDACTED" },
		{ type: "text", text: "Shown", textSignature: "SIGN" },
	]);
	put(37);
	const v = volume(info, await snapshot(file), undefined, "recorded");
	for (const detail of ["answers", "talk", "tools", "full"] as const) {
		const ordinary = readPage(v, { steps: [36], detail });
		assert.ok(ordinary.steps[0]?.thinking);
		assert.doesNotMatch(JSON.stringify(ordinary), /SYNTHETIC|SIGN|REDACTED/);
		if (detail === "answers" || detail === "talk") {
			assert.doesNotMatch(JSON.stringify(readPage(v, { steps: [36], detail, thinking: true })), /SYNTHETIC/);
			continue;
		}
		let page = readPage(v, { around: 36, detail, thinking: true, max_tokens: 500 });
		assert.equal(page.previous?.thinking, true);
		assert.equal(page.next?.thinking, true);
		assert.match(pageText(page), /Thinking recorded with this step: SYNTHETIC/);
		let result = "";
		for (;;) {
			const row = page.steps[0]!;
			assert.equal(row.part?.field, "thinking_text");
			assert.ok(cost(JSON.stringify(row)) <= 500);
			assert.doesNotMatch(JSON.stringify(row), /SIGN|REDACTED/);
			result += row.thinking_text;
			if (!page.rest) break;
			assert.ok(page.rest.thinking && page.rest.offset === result.length && result.length < sample.length);
			page = readPage(v, page.rest);
		}
		assert.equal(result, sample);
	}
});

it("keeps parallel call tails on the anchor and only calls and results, code mode's too, in hosted evidence", async (t) => {
	const { file, db, put } = fixture(t);
	const calls = Array.from({ length: 4 }, (_, i) => ({
		type: "toolCall",
		name: "bash",
		id: String(i),
		arguments: { command: "x".repeat(900) },
	}));
	put(36, 1, "assistant", [
		...calls,
		{ type: "image", mimeType: "image/png", data: "IMAGE" },
		{ type: "thinking", thinking: "BLOCK", thinkingSignature: "SIGN" },
		{ type: "toolCall", name: "codemode", id: "4", arguments: { code: "INDIRECT" } },
	]);
	for (let i = 0; i < 5; i++) {
		put(37 + i, 1, "toolResult", i === 4 ? "ECHO" : `${"y".repeat(2000)}TAIL${i}`);
		db.prepare(
			`UPDATE "pi.harness.durable:entries" SET record=json_set(record,'$.kind','pi.tool-result','$.model[0].toolName',?,'$.model[0].toolCallId',?) WHERE id=?`,
		).run(i === 4 ? "codemode" : "bash", String(i), 37 + i);
	}
	db.exec(`UPDATE "pi.harness.durable:entries" SET record=json_set(record,'$.kind','pi.assistant') WHERE id=36`);
	const data = await snapshot(file, { hosted: true });
	assert.doesNotMatch(JSON.stringify(data), /IMAGE|BLOCK|SIGN/);
	assert.match(JSON.stringify(data), /INDIRECT.*ECHO/);
	const result = passages(volume(info, data, undefined, "hosted"), { around: 36 }, []);
	assert.equal(result[0]?.kind, "tool");
	for (let i = 0; i < 4; i++) assert.ok(result[0]!.text.includes(`TAIL${i}`));
	assert.ok(result[0]!.text.length <= 1800);
});

it("ranks what an earlier search quoted behind the original call", async (t) => {
	const { file, db, put } = fixture(t);
	const code = 'await tools.janbam__sessionfinder__reader__find({query:"compass"})';
	put(36, 1, "assistant", [{ type: "toolCall", name: "bash", id: "a", arguments: { command: "cat compass.txt" } }]);
	put(37, 1, "assistant", [{ type: "toolCall", name: "codemode", id: "b", arguments: { code } }]);
	db.exec(
		`UPDATE "pi.harness.durable:entries" SET record=json_set(record,'$.kind','pi.assistant') WHERE id IN (36,37)`,
	);
	const v = volume(info, await snapshot(file, { hosted: true }), undefined, "hosted");
	const found = passages(v, { query: "compass" }, keywords("compass")).filter((p) => p.kind === "tool");
	assert.deepEqual(
		found.map((p) => p.entry),
		[36, 37],
	);
});

it("keeps room for tool results among many messages with the same words", () => {
	const row = (kind: "message" | "tool", entry: number) =>
		({ kind, entry, at: entry, session: "demo" }) as unknown as Passage;
	const rows = [
		...Array.from({ length: 20 }, (_, i) => row("message", i)),
		...Array.from({ length: 9 }, (_, i) => row("tool", i)),
	];
	const kinds = best(rows, 12).map((r) => r.kind);
	assert.deepEqual([kinds.length, kinds.filter((k) => k === "tool").length], [12, 4]);
	assert.equal(best(rows.slice(20), 12).length, 9);
	assert.equal(best(rows.slice(0, 22), 12).filter((r) => r.kind === "tool").length, 2);
});
