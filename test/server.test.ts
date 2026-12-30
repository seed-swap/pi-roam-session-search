import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, idOf, sessionOf, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { MessagesKind } from "@earendil-works/pi-roam/v1/agent-to-agent";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerKey, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, refused, testServer, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { Finder, FinderAudit } from "../contract.ts";
import { transcriptPermit } from "../policy.ts";
import { TranscriptAccess } from "../policy-contract.ts";
import { Reader } from "../reader-contract.ts";
import { interceptModel, testPolicy, transcript } from "./fixture-model.ts";

/** Test registry as the server sees either the authenticated person or an actual worker identity. */
const PLUGINS = [fileURLToPath(new URL("../", import.meta.url))];

it("shares ordinary evidence within one agent network while preserving native and protected boundaries", async (test) => {
	const t = await testServer({ plugins: PLUGINS }, context);
	try {
		const store = await thingsStore(t.host, context);
		const jan = await owner(t, context);
		const guest = await person(t, { name: "Reader", in: [store.pi], role: "viewer" }, context);
		const by = { kind: "person", person: jan.person } as const;
		const project = await store.makeWorkspace(
			{ workspace: store.pi, kind: Project.name, name: "Protected project", input: { folder: t.home }, by },
			context,
		);
		const make = async (name: string, parent: WorkspaceId, shared: boolean) => {
			const session = sessionOf(
				await store.makeWorkspace(
					{
						workspace: parent,
						kind: SessionWorkspace.name,
						name,
						input: { shared, model: null, location: null },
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
		const visible = await make("Shared", store.pi, true);
		const privateSession = await make("Private", store.pi, false);
		const protectedSession = await make("Project member", project, true);
		const sibling = await make("Project sibling", project, true);
		const inner = await make("Session-only", project, true);
		const worker = { kind: "worker", session: visible } as const;
		const read = (caller: ReturnType<typeof callerKey>, session: typeof visible) =>
			t.host.root(async (ctx) => (await ctx.get(TranscriptAccess, {})).readable({ caller, session }, ctx), context);
		assert.equal(await read(callerKey(jan), visible), null, "missing config never permits transcript access");
		await writeFile(join(t.dataDir, "janbam.sessionfinder.json"), JSON.stringify({ protected: [project, inner] }), {
			mode: 0o600,
		});
		const runtime = await t.host.registry(ServerRuntime, context);
		await runtime.value.config.reconcile(context);
		const peer = await make("Peer", store.pi, true);
		const agentKey = callerKey(worker);
		assert.equal((await read(agentKey, peer))?.title, "Peer");
		await store.setDefaults({ workspace: peer, showsThings: false }, context);
		assert.equal(await read(agentKey, peer), null, "missing network at the target");
		await store.setDefaults({ workspace: peer, showsThings: true }, context);
		assert.equal((await read(agentKey, peer))?.title, "Peer");
		// A never-opened session has no store. Listing it must neither wake it nor distinguish a private id from a missing one.
		await t.host.root(
			async (ctx) => {
				const reader = await ctx.get(Reader, {});
				await Promise.all(Array.from({ length: 10 }, () => reader.map({ session: peer }, ctx)));
				const result = await reader.map({ session: peer }, ctx);
				assert.deepEqual(((await reader.find({ query: "clock" }, ctx)) as { hits: unknown[] }).hits, []);
				assert.deepEqual((result as { branches: unknown[] }).branches, []);
				assert.equal((result as { annotations: boolean }).annotations, false);
				for (const session of [privateSession, protectedSession, "missing"])
					await assert.rejects(reader.map({ session }, ctx), /No unique readable session/);
			},
			context,
			{ principal: worker },
		);
		assert.equal((await import("node:fs")).existsSync(join(t.dataDir, "workers", peer, "store.sqlite")), false);
		const separate = await make("Separate", store.pi, true);
		const network = (await store.placesIn(store.pi, context)).find(({ kind }) => kind === MessagesKind.name);
		assert.ok(network);
		await t.host.root(async (ctx) => {
			// Check live permits, not just a fresh lookup after a policy change.
			const policy = () => ({ marked: () => false, enrolled: () => false });
			const held = await transcriptPermit(t.host, agentKey, peer, policy);
			const other = await transcriptPermit(t.host, agentKey, separate, policy);
			try {
				assert.equal(held?.now()?.title, "Peer");
				assert.equal(other?.now()?.title, "Separate");
				const thing = idOf(MessagesKind, network);
				assert.ok(thing);
				const party = { kind: "agent", session: visible } as const;
				await store.setRole({ workspace: store.pi, thing, party, role: "none", source: by, by }, context);
				assert.equal(held?.now(), null, "excluded worker");
				await store.unsetRole({ workspace: store.pi, thing, party }, context);
				assert.equal(held?.now()?.title, "Peer");
				const tools = await ctx.get(MessagesKind.contract, { workspace: store.pi, thing });
				assert.ok(tools.switchTool);
				for (const tool of ["send", "answer", "stop"] as const) await tools.switchTool({ tool, on: false }, ctx);
				assert.equal(held?.now(), null, "inactive network");
				await tools.switchTool({ tool: "answer", on: true }, ctx);
				assert.equal(held?.now()?.title, "Peer");
				await store.setPrivate({ workspace: peer, private: true }, context);
				assert.equal(held?.now(), null);
				await store.make(
					{ kind: network.kind, workspace: separate, name: "Isolated", input: { disabled: [] }, by },
					context,
				);
				assert.equal(other?.now(), null);
			} finally {
				held?.release();
				other?.release();
			}
		}, context);
		await store.setPrivate({ workspace: peer, private: false }, context);
		assert.equal((await read(callerKey(jan), privateSession))?.title, "Private");
		assert.equal(await read(callerKey(guest), privateSession), null);
		assert.equal(await read(callerKey(worker), privateSession), null);
		assert.equal((await read(callerKey(worker), visible))?.title, "Shared");
		assert.equal(
			await read(callerKey(jan), protectedSession),
			null,
			"owner access never overrides a protected ancestor",
		);
		const inProject = callerKey({ kind: "worker", session: sibling });
		assert.equal(await read(inProject, protectedSession), null, "being inside does not itself grant native Read");
		await store.setRole(
			{ workspace: project, party: { kind: "agent", session: sibling }, role: "viewer", source: by, by },
			context,
		);
		assert.equal((await read(inProject, protectedSession))?.title, "Project member");
		assert.equal(await read(inProject, inner), null, "a sibling is not inside the protected session");
		assert.equal((await read(callerKey({ kind: "worker", session: inner }), inner))?.title, "Session-only");
		const projectMember = await person(t, { name: "Project Reader", in: [project], role: "participant" }, context);
		assert.equal(
			await read(callerKey(projectMember), protectedSession),
			null,
			"native roles do not enroll configured project members",
		);
		await writeFile(
			join(t.dataDir, "janbam.sessionfinder.json"),
			JSON.stringify({
				protected: [project, inner],
				protectedMembers: [{ place: project, people: [projectMember.person] }],
			}),
		);
		await runtime.value.config.reconcile(context);
		assert.equal((await read(callerKey(projectMember), protectedSession))?.title, "Project member");
		assert.equal(
			await read(callerKey(projectMember), inner),
			null,
			"a project role does not enroll someone in a protected session",
		);
		await store.setRole(
			{
				workspace: inner,
				party: { kind: "person", person: projectMember.person },
				role: "participant",
				source: by,
				by,
			},
			context,
		);
		assert.equal(
			await read(callerKey(projectMember), inner),
			null,
			"even explicit native session roles are not enrollment",
		);
		assert.equal((await read(callerKey(guest), visible))?.title, "Shared");
		await store.setPrivate({ workspace: visible, private: true }, context);
		assert.equal(await read(callerKey(guest), visible), null, "a later revocation is visible");
		assert.deepEqual(await t.workers(context), {});

		await store.setRole(
			{ workspace: separate, party: { kind: "agent", session: visible }, role: "viewer", source: by, by },
			context,
		);
		assert.equal(await read(agentKey, separate), null, "native Read cannot cross a network override");
		const ownerClient = await t.client(jan, context);
		const guestClient = await t.client(guest, context);
		try {
			const finder = await ownerClient.get(Finder, {}, context);
			await refused(finder.ask({ question: "What is in this synthetic Pi?" }, context));
			assert.deepEqual(await finder.list({}, context), []);
			const audit = await ownerClient.get(FinderAudit, {}, context);
			assert.deepEqual(await audit.list({}, context), []);
			await refused(guestClient.get(FinderAudit, {}, context));
			await t.host.root(
				async (ctx) => {
					const agent = await ctx.get(Finder, {});
					assert.deepEqual(await agent.list({}, ctx), []);
					await refused(agent.ask({ question: "No approved model configured" }, ctx));
					await refused(ctx.get(FinderAudit, {}));
				},
				context,
				{ principal: worker },
			);
		} finally {
			await guestClient.close(context);
			await ownerClient.close(context);
		}
		// Exercise the actual worker principal through Finder.ask without granting it Read at the peer.
		await testPolicy(t, [project, inner]);
		await transcript(t, peer, "Compass PEER_EVIDENCE");
		await transcript(t, separate, "Compass ISOLATED_EVIDENCE");
		await transcript(t, privateSession, "Compass PRIVATE_EVIDENCE");
		await transcript(t, protectedSession, "Compass PROTECTED_EVIDENCE");
		const { requests } = interceptModel(test, [
			{ tool: "find", args: { query: "Compass" } },
			{ tool: "report", args: { text: "Found", sources: [{ key: "e1", why: "Mentioned here" }] } },
		]);
		await t.host.root(
			async (ctx) => {
				const finder = await ctx.get(Finder, {});
				const found = await finder.ask({ question: "Where is Compass?" }, ctx);
				assert.equal(found.turn.answer?.sources[0]?.session, peer);
				assert.match(requests[1] ?? "", /PEER_EVIDENCE/);
				assert.doesNotMatch(requests.join(""), /PRIVATE_EVIDENCE|PROTECTED_EVIDENCE|ISOLATED_EVIDENCE/);
				await store.setPrivate({ workspace: peer, private: true }, context);
				assert.equal((await finder.open({ id: found.id }, ctx)).turns[0]?.answer, null);
			},
			context,
			{ principal: worker },
		);
		assert.deepEqual(await t.workers(context), {});
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});
