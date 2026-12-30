// Before switching builds: a candidate worker must still write the format Reader understands.

import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as c, sessionOf, until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { Finder } from "../contract.ts";
import { Reader } from "../reader-contract.ts";
import { snapshot } from "../snapshot.ts";
import { testPolicy } from "./fixture-model.ts";

it("reads the candidate worker format and joins note hits without relying on search indexing", async () => {
	const t = await testServer(
		{ plugins: [fileURLToPath(new URL("../", import.meta.url)), "node_modules/janbam-notes", TEST_MODEL_PROVIDER] },
		c,
	);
	try {
		const jan = await owner(t, c);
		await testPolicy(t, []);
		const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), c);
		const provider = await testModelProvider(
			t,
			{ workspace: pi, by: jan, script: [callAnswer("note", { headline: "Sundial" }), "Afternoon"] },
			c,
		);
		const session = await t.host.root(
			async (ctx) =>
				sessionOf(
					(
						await makeWorkspace(
							await ctx.get(Things, {}),
							SessionWorkspace,
							{
								workspace: pi,
								name: "Compatibility",
								input: { model: { provider, model: ids.model("faux-1"), thinking: "off" } },
								by: { kind: "person", person: jan.person },
							},
							ctx,
						)
					).workspace,
				),
			c,
		);
		await (await t.client(jan, c)).root(async (ctx) => {
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: "1" as ConversationKey }),
				"send",
			)!;
			await feed.submit({ parts: ["What time?"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await until(
				withTicks(await ctx.get(AgentConversation, { session, conversation: "1" as ConversationKey }), "read")!
					.view,
				(v) =>
					(v as ConversationView | null)?.entries.at(-1)?.model?.[0]?.role === "assistant" &&
					JSON.stringify((v as ConversationView).entries.at(-1)).includes("Afternoon"),
				within("candidate answer", ctx),
			);
		}, c);
		await t.host.root(
			async (ctx) => {
				// Hosted projections depend on Durable recording both the kind and the actual tool name.
				const data = await snapshot(join(t.dataDir, "workers", session, "store.sqlite"));
				assert.ok(
					data.lines[0]!.entries.some(
						(e) =>
							e.kind === "pi.tool-result" &&
							e.model?.some((m) => m.role === "toolResult" && m.toolName === "note"),
					),
				);
				const finder = await ctx.get(Finder, {});
				for (const query of ["Afternoon", "time"])
					assert.ok((await finder.words({ query }, ctx)).some((r) => r.kind === "message"));
				const reader = await ctx.get(Reader, {});
				const map = (await reader.map({}, ctx)) as { shown: string; annotations: boolean };
				assert.equal(map.shown, "1");
				assert.equal(map.annotations, true);
				const page = (await reader.read({ detail: "answers" }, ctx)) as { steps: { text: string }[] };
				assert.deepEqual(
					page.steps.map((s) => s.text),
					["What time?", "Afternoon"],
				);
				const result = (await reader.find({ session: "here", query: "sundial", in: "notes" }, ctx)) as {
					hits: { step: number }[];
				};
				assert.equal(result.hits.length, 1);
				const found = (await reader.find({ query: "Afternoon" }, ctx)) as {
					incomplete: boolean;
					hits: { session: string }[];
				};
				assert.equal(found.incomplete, false);
				assert.equal(found.hits[0]?.session, session);
				const png = (await reader.picture({}, ctx)) as { data: string };
				assert.equal(Buffer.from(png.data, "base64").subarray(1, 4).toString(), "PNG");
				assert.match(JSON.stringify(await reader.read({ steps: [result.hits[0]!.step] }, ctx)), /"tool":"note"/);
			},
			c,
			{ principal: { kind: "worker", session } },
		);
	} finally {
		await t.close(c);
	}
});
