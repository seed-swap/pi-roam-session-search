import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { callerKey } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionPresence, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	person,
	refused,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { Notes, Pane, type Step } from "janbam-notes/contract";
import { Finder, FinderAudit } from "../contract.ts";
import { Doors } from "../doors-contract.ts";
import { TranscriptAccess } from "../policy-contract.ts";
import { interceptModel, testPolicy, transcript } from "./fixture-model.ts";

it("exposes only the door, lets a participating agent invite, and sends protected text only for inside callers", async (test) => {
	const t = await testServer(
		{ plugins: [fileURLToPath(new URL("../", import.meta.url)), "node_modules/janbam-notes"] },
		context,
	);
	try {
		const store = await thingsStore(t.host, context);
		const jan = await owner(t, context);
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
		const room = await make("Synthetic door");
		const away = await make("Outside worker");
		const keeper = await person(t, { name: "Regular Participant", in: [store.pi], role: "participant" }, context);
		const admin = await person(t, { name: "Outside Admin", in: [store.pi], role: "admin" }, context);
		await testPolicy(t, []);
		const inside = await t.client(keeper, context);
		const outside = await t.client(admin, context);
		const open = await inside.get(SessionPresence, { session: room }, context);
		await until(open.count, (count) => count === 1, within("participant in room", context));
		const keeperDoor = await inside.get(Doors, {}, context);
		assert.equal((await keeperDoor.protect({ session: room }, context)).kind, "protected");
		open.release();
		const publicDoor = await outside.get(Doors, {}, context);
		assert.deepEqual(await publicDoor.list({}, context), [{ session: room, title: "Synthetic door", project: null }]);
		await store.setRole(
			{ workspace: room, party: { kind: "person", person: admin.person }, role: "admin", source: by, by },
			context,
		);
		await refused(publicDoor.unprotect({ session: room }, context));
		assert.deepEqual(await publicDoor.status({ session: room }, context), { kind: "unavailable" });
		await publicDoor.knock({ session: room, message: "Dismiss this request." }, context);
		await refused(publicDoor.inbox({ session: room }, context));
		const first = (await keeperDoor.inbox({ session: room }, context))[0];
		assert.ok(first);
		assert.equal(first.requester, callerKey(admin));
		assert.deepEqual(await keeperDoor.dismiss({ session: room, request: first.id }, context), { kind: "protected" });
		assert.deepEqual(await keeperDoor.inbox({ session: room }, context), []);
		await publicDoor.knock({ session: room, message: "I'd like to join, please." }, context);
		assert.deepEqual(await publicDoor.status({ session: room }, context), { kind: "unavailable" });
		const read = (caller: ReturnType<typeof callerKey>) =>
			t.host.root(
				async (ctx) => (await ctx.get(TranscriptAccess, {})).readable({ caller, session: room }, ctx),
				context,
			);
		assert.equal(await read(callerKey(admin)), null);
		await store.setRole(
			{ workspace: room, party: { kind: "agent", session: away }, role: "viewer", source: by, by },
			context,
		);
		assert.equal(
			await read(callerKey({ kind: "worker", session: away })),
			null,
			"Read elsewhere does not cover the tool-result copy",
		);
		await transcript(t, room, "Seal PRIVATE_EVIDENCE");
		// Native Admin and native Read are not room membership, even for note counts and startup summaries.
		await t.host.root(
			async (ctx) =>
				(await ctx.get(Notes, {})).save(
					{
						change: { headline: "Ledger" },
						step: { conversation: "2" as Step["conversation"], entry: 2, task: "a", model: "Agent" },
					},
					ctx,
				),
			context,
			{ principal: { kind: "worker", session: room } },
		);
		const outsider = await outside.get(Pane, {}, context);
		assert.equal(await outsider.open({ note: "n1" }, context), null);
		assert.equal((await (await inside.get(Pane, {}, context)).open({ note: "n1" }, context))?.note, "n1");
		await t.host.root(
			async (ctx) => {
				const notes = await ctx.get(Notes, {});
				assert.doesNotMatch((await notes.start({}, ctx)) ?? "", /Ledger/);
				assert.equal((await notes.search({ query: "Ledger" }, ctx)).rows.length, 0);
				assert.doesNotMatch(JSON.stringify(await notes.read({ note: "n1" }, ctx)), /Ledger/);
			},
			context,
			{ principal: { kind: "worker", session: away } },
		);
		const { requests: payloads, routingIds } = interceptModel(test, [
			{ tool: "find", args: { query: "Seal" } },
			{ tool: "report", args: { text: "No evidence", sources: [] } },
			{ tool: "find", args: { query: "Seal" } },
			{ tool: "report", args: { text: "Protected evidence", sources: [{ key: "e1", why: "Mentioned here" }] } },
			{ tool: "find", args: { query: "Seal" } },
			{ tool: "report", args: { text: "Protected evidence", sources: [{ key: "e1", why: "Mentioned here" }] } },
		]);
		const outsideFinder = await outside.get(Finder, {}, context);
		assert.equal((await outsideFinder.ask({ question: "Where is Seal?" }, context)).turn.answer?.sources.length, 0);
		const agentResult = await t.host.root(
			async (ctx) => {
				const skills = await ctx.get(Doors, {});
				assert.deepEqual(await skills.protect({ session: room }, ctx), { kind: "protected" });
				const inbox = await skills.inbox({ session: room }, ctx);
				assert.equal(inbox[0]?.message, "I'd like to join, please.");
				assert.equal(inbox[0]?.requester, callerKey(admin));
				const request = inbox[0]?.id;
				assert.ok(request);
				const finder = await ctx.get(Finder, {});
				const found = await finder.ask({ question: "Where is Seal?" }, ctx);
				const second = await finder.ask({ question: "Where is Seal?" }, ctx);
				assert.equal(second.turn.answer?.sources[0]?.session, room);
				return { found, request };
			},
			context,
			{ principal: { kind: "worker", session: room } },
		);
		assert.equal(agentResult.found.turn.answer?.sources[0]?.session, room);
		assert.doesNotMatch(payloads[1] ?? "", /PRIVATE_EVIDENCE/);
		assert.match(payloads[3] ?? "", /PRIVATE_EVIDENCE/);
		assert.notEqual(routingIds[2], routingIds[4], "fresh searches by the same worker get distinct routing IDs");
		const audit = await outside.get(FinderAudit, {}, context);
		assert.deepEqual(await audit.open({ id: agentResult.found.id }, context), [{ withheld: true }]);
		await t.host.root(
			async (ctx) => {
				await (await ctx.get(Doors, {})).invite({ session: room, request: agentResult.request }, ctx);
			},
			context,
			{ principal: { kind: "worker", session: room } },
		);
		assert.equal((await read(callerKey(admin)))?.protected, true);
		assert.equal((await outsider.open({ note: "n1" }, context))?.note, "n1");
		assert.doesNotMatch(JSON.stringify(await publicDoor.status({ session: room }, context)), /I'd like to join/);
		assert.equal((await publicDoor.unprotect({ session: room }, context)).kind, "unprotected");
		assert.deepEqual(await publicDoor.list({}, context), []);
		assert.deepEqual(await t.workers(context), {});
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});

it("runs the protection tool from the actual worker and returns only a status receipt", async () => {
	const plugin = fileURLToPath(new URL("../", import.meta.url));
	const t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	try {
		await testPolicy(t, []);
		const worker = await testHarness(t, { plugins: [plugin] }, context);
		try {
			worker.respond([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: 'return await tools.janbam__sessionfinder__finder__protection({action:"protect"})',
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Done")]),
			]);
			assert.equal((await worker.ask("Protect my finder session", context)).status, "done");
			const result = worker.results().find(({ tool }) => tool === "codemode");
			assert.ok(result);
			assert.equal(result.isError, false, result.text);
			assert.match(result.text, /"kind"\s*:\s*"protected"/);
			assert.doesNotMatch(result.text, /inbox|message|requester/);
		} finally {
			await worker.close(context);
		}
	} finally {
		await t.close(context);
	}
});
