import {
	allow,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	forbidden,
	isChordError,
	Locate,
	NOT_ASKED,
	type PiRoamPrincipal,
	type Self,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerKey, configFile, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionPresence, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { blockedPlaces, FinderFile } from "./config.ts";
import { type Door, type DoorStatus, Doors, type Knock } from "./doors-contract.ts";
import { protectionOf, transcriptPermit } from "./policy.ts";
import { ProtectionBook } from "./protection-book.ts";

/** A public door contains only current workspace metadata. Inbox operations never start a Roam turn. */
export function serveDoors(host: FacetHost<PiRoamPrincipal>): void {
	const presence = host.references(SessionPresence);
	host.serve(
		Doors,
		(_params, principal, { asker }, self) => {
			const runtime = self.registry(ServerRuntime);
			const book = holdProtection(self);
			const file = self.follow(configFile(self, FinderFile).attach);
			const at = <T>(ctx: Ctx<PiRoamPrincipal>, run: (root: Ctx<PiRoamPrincipal>) => Promise<T>) =>
				runtime.value.host.root(run, ctx);
			// Acquire the permit first, then decide, mutate and project synchronously. A mutation returns no inbox text.
			const act = <T>(
				session: SessionId,
				ctx: Ctx<PiRoamPrincipal>,
				choose: (status: DoorStatus, room: ProtectionBook) => T,
			) =>
				at(ctx, async () => {
					const room = book.value;
					const unavailable = () => choose({ kind: "unavailable" }, room);
					if (principal.kind === "worker" && principal.session !== session) return unavailable();
					const config = file.value;
					const boundaries = blockedPlaces(config);
					const held = await transcriptPermit(runtime.value.host, asker, session, () =>
						boundaries !== null && file.value?.generation === config?.generation
							? protectionOf(room, config, boundaries)
							: null,
					);
					try {
						if (held?.now() == null) return unavailable();
						if (room.marked(session)) return choose({ kind: "protected" }, room);
						if (boundaries?.has(session)) return unavailable();
						return choose({ kind: "unprotected" }, room);
					} finally {
						held?.release();
					}
				});

			return {
				list: async (_args, ctx) =>
					at(ctx, async (root) => {
						const found: Door[] = [];
						let before: SessionId | null = null;
						for (;;) {
							const marks = book.value.rooms(before);
							if (marks.length === 0) return found;
							for (const session of marks) {
								root.abortSignal?.throwIfAborted();
								const door = await publicDoor(root, session);
								if (door !== null && book.value.marked(session)) found.push(door);
								if (found.length === 150) return found;
							}
							before = marks.at(-1) ?? null;
						}
					}),
				status: ({ session }, ctx) => act(session, ctx, (status) => status),
				inbox: ({ session }, ctx) =>
					act(session, ctx, (status, room): Knock[] => {
						assertProtected(status);
						return room.inbox(session);
					}),
				protect: ({ session }, ctx) =>
					act(session, ctx, (status, room): DoorStatus => {
						if (status.kind === "unavailable")
							throw forbidden("Only current search participants can manage protection");
						if (status.kind === "protected") return status;
						// Read current admitted tabs in the same synchronous step as native Read validation and the write.
						const present = presence.value.flatMap(({ principal: tab, params }) =>
							params.session === session && tab?.kind === "person" ? [callerKey(tab)] : [],
						);
						if (principal.kind === "person" && !present.includes(asker))
							throw forbidden("Open the session before you protect its search");
						room.protect(session, [...present, asker]);
						return { kind: "protected" };
					}),
				unprotect: ({ session }, ctx) =>
					act(session, ctx, (status, room): DoorStatus => {
						assertProtected(status);
						room.unprotect(session);
						return { kind: "unprotected" };
					}),
				knock: async ({ session, message }, ctx) =>
					at(ctx, async (root) => {
						const text = message.trim();
						if (text !== "" && book.value.marked(session) && (await publicDoor(root, session)) !== null) {
							const label = principal.kind === "person" ? principal.name : "Session agent";
							book.value.knock(session, asker, label, text);
						}
						return null;
					}),
				invite: ({ session, request }, ctx) =>
					act(session, ctx, (status, room) => {
						assertProtected(status);
						room.invite(session, request);
						return status;
					}),
				dismiss: ({ session, request }, ctx) =>
					act(session, ctx, (status, room) => {
						assertProtected(status);
						room.dismiss(session, request);
						return status;
					}),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "server" ? deny("Signed-in callers only") : allow({ asker: callerKey(principal) }),
				),
			untraced: true,
		},
	);
}

/** No unprotected or unavailable caller may read or mutate the inbox. */
function assertProtected(status: DoorStatus): void {
	if (status.kind !== "protected") throw forbidden("Only current search participants can manage invitations");
}

/** Every consumer uses the same durable enrollment store. */
export function holdProtection(self: Pick<Self<PiRoamPrincipal>, "registry" | "open">) {
	const runtime = self.registry(ServerRuntime);
	return self.open(
		async () => new ProtectionBook(runtime.value.dataDir),
		(book) => book.close(),
	);
}

/** A known identifier is not enough to fetch an archived or non-session door. */
async function publicDoor(ctx: Ctx<PiRoamPrincipal>, session: SessionId): Promise<Door | null> {
	try {
		const hold = await ctx.get(Locate, { ...NOT_ASKED, workspace: session });
		try {
			const answer = hold.state.value.kind === "live" ? hold.located.value : null;
			const last = answer?.kind === "ready" ? answer.path.at(-1) : undefined;
			if (last?.kind !== SessionWorkspace.name || last.workspace !== session || answer?.kind !== "ready")
				return null;
			return {
				session,
				title: last.name,
				project: answer.path.findLast(({ kind }) => kind === Project.name)?.name ?? null,
			};
		} finally {
			hold.release();
		}
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") return null;
		throw error;
	}
}
