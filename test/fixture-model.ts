import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { TestServer } from "@earendil-works/pi-roam/v1/testing";
import { keyFingerprint } from "../config.ts";

/** Synthetic settings for an isolated test server, never the default Pi. */
export async function testPolicy(server: TestServer, blocked: WorkspaceId[]) {
	const date = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	await writeFile(
		join(server.dataDir, "janbam.sessionfinder.json"),
		JSON.stringify({
			protected: blocked,
			openCodeNoTrainingApprovedUntil: date,
			openCodeApprovedKeySha256: keyFingerprint("synthetic-key-never-sent"),
		}),
		{ mode: 0o600 },
	);
	await (await server.host.registry(ServerRuntime, context)).value.config.reconcile(context);
}

/** A single synthetic tool request in a streamed assistant response. */
type ModelCall = { tool: string; args: object };
/** A synthetic response illustrating Chat Completions SSE. Tests the local adapter, not external provider behavior. */
export function interceptModel(
	test: TestContext,
	replies: readonly (ModelCall | ModelCall[] | string)[],
	onRequest?: (index: number, request: Request) => Response | undefined | void,
) {
	const prior = process.env.PI_SESSION_SEARCH_OPENCODE_KEY;
	process.env.PI_SESSION_SEARCH_OPENCODE_KEY = "synthetic-key-never-sent";
	test.after(() => {
		if (prior === undefined) delete process.env.PI_SESSION_SEARCH_OPENCODE_KEY;
		else process.env.PI_SESSION_SEARCH_OPENCODE_KEY = prior;
	});
	const requests: string[] = [];
	const routingIds: string[] = [];
	// Never delegate to real fetch. A wrong URL or any real credential fails before any network request.
	test.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init);
		assert.equal(request.url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
		assert.equal(request.headers.get("authorization"), "Bearer synthetic-key-never-sent");
		assert.equal(request.redirect, "error");
		assert.equal(request.headers.get("user-agent"), "pi-roam-sessionfinder/1");
		const routingId = request.headers.get("x-opencode-session");
		assert.ok(routingId && /^[a-f0-9]{64}$/.test(routingId));
		routingIds.push(routingId);
		const reply = replies[requests.length];
		assert.ok(reply !== undefined, "the model was called more often than expected");
		requests.push(await request.text());
		const override = onRequest?.(requests.length - 1, request);
		if (override) return override;
		const id = `synthetic-${requests.length}`;
		const isText = typeof reply === "string";
		const calls = isText ? [] : Array.isArray(reply) ? reply : [reply];
		const chunks = [
			{
				id,
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							...(isText
								? { content: reply }
								: {
										tool_calls: calls.map((call, index) => ({
											index,
											id: `${id}-${index}`,
											type: "function",
											function: { name: call.tool, arguments: JSON.stringify(call.args) },
										})),
									}),
						},
						finish_reason: null,
					},
				],
			},
			{
				id,
				choices: [{ index: 0, delta: {}, finish_reason: isText ? "stop" : "tool_calls" }],
				usage: { prompt_tokens: 1, completion_tokens: 1 },
			},
		];
		return new Response(
			`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n")}\n\ndata: [DONE]\n\n`,
			{
				headers: { "content-type": "text/event-stream" },
			},
		);
	});
	return { requests, routingIds };
}

// The shown conversation is not where the answer lives. Every call and result of a readable session is quotable, code mode's too; blocks around them are not.
export async function transcript(server: TestServer, session: string, text: string) {
	const dir = join(server.dataDir, "workers", session);
	await mkdir(dir, { recursive: true });
	using db = new DatabaseSync(join(dir, "store.sqlite"));
	db.exec(`PRAGMA journal_mode=WAL;CREATE TABLE chord_store_schema(version);INSERT INTO chord_store_schema VALUES(4);CREATE TABLE chord_documents(id,kind,retired_at,version); CREATE TABLE chord_revisions(document_id,kind,seq,content,version);
 CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY,conversation_id,record,"record$v" DEFAULT 1,"$v" DEFAULT 1); CREATE TABLE "pi.harness.durable:conversations" (id INTEGER PRIMARY KEY,owner_conversation_id,record,"record$v" DEFAULT 1,"$v" DEFAULT 1);`);
	for (const id of [1, 2])
		db.prepare('INSERT INTO "pi.harness.durable:conversations" (id,owner_conversation_id,record) VALUES(?,?,?)').run(
			id,
			0,
			JSON.stringify({ id }),
		);
	const messages = [
		{ role: "user", content: "Other" },
		{
			role: "user",
			content: text,
		},
		{
			role: "assistant",
			usage: { totalTokens: 99 },
			content: [
				{ type: "thinking", thinking: "Lapwing BLOCK_SENTINEL", thinkingSignature: "SIGN_SENTINEL" },
				{ type: "toolCall", id: "echo", name: "codemode", arguments: { code: "Lapwing READER_SENTINEL" } },
				{ type: "toolCall", id: "x", name: "bash", arguments: { command: "Lapwing ARG_SENTINEL" } },
			],
		},
		{
			role: "toolResult",
			toolCallId: "x",
			toolName: "bash",
			isError: false,
			content: `Lapwing RESULT_SENTINEL ${"z".repeat(90000)} endneedle ${text}`,
		},
		{ role: "user", content: "Lapwing PLUGIN_REPLAY_SENTINEL" },
		{
			role: "toolResult",
			toolCallId: "echo",
			toolName: "codemode",
			isError: false,
			content: "Lapwing ECHO_SENTINEL",
		},
	];
	messages.forEach((m, i) => {
		const id = i + 1,
			conversationId = i ? 2 : 1;
		db.prepare('INSERT INTO "pi.harness.durable:entries" (id,conversation_id,record) VALUES(?,?,?)').run(
			id,
			conversationId,
			JSON.stringify({
				id,
				conversationId,
				kind: i === 4 ? "plugin.replay" : m.role === "toolResult" ? "pi.tool-result" : `pi.${m.role}`,
				model: [{ ...m, timestamp: id }],
			}),
		);
	});
}
