import { Button, ButtonLink } from "@earendil-works/elanor-react";
import {
	type FacetSelf,
	type SessionId,
	sessionOf,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ErrorLine, type Held, type RouteShape, SheetFrame, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { type ModalRouteProps, modalRouteView, useModalRouteHref } from "@earendil-works/pi-roam/v1/web/kit";
import { type SessionPartProps, SessionParts } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent, useState } from "react";
import { type Door, type DoorStatus, Doors, type Knock } from "./doors-contract.ts";
import styles from "./finder.module.css";
import { finderPlugin } from "./plugin.ts";

/** Each session's header offers the same search-only management sheet. */
const ROUTE = finderPlugin.modalRoute("protection");
/** The address names only the target ID, never a membership credential. */
const ROOM_ROUTE: RouteShape<SessionId> = {
	parse: ([id, ...inner]) =>
		id !== undefined && /^[a-f0-9-]{36}$/.test(id) && inner.length === 0
			? { value: sessionOf(id as WorkspaceId), inner }
			: undefined,
	format: (session) => [session],
};

/** Register without replacing the native sharing controls. */
export function protectionPage(self: FacetSelf): void {
	self.contribute(SessionParts, [
		{ slot: "header", part: finderPlugin.id("protection"), component: ProtectionButton },
	]);
	modalRouteView(self, { id: ROUTE, route: ROOM_ROUTE, component: RoomSheet });
}

/** Open protection directly from a session's own header. */
function ProtectionButton({ session }: SessionPartProps) {
	const href = useModalRouteHref()(ROUTE, [session]);
	return (
		<ButtonLink hierarchy="tertiary" href={href}>
			Search protection
		</ButtonLink>
	);
}

/** The admin of this modal is a participant, not a Roam role. */
function RoomSheet({ close, route }: ModalRouteProps<SessionId>) {
	const hold = useHeld(Doors, {}, []);
	return (
		<SheetFrame title="Search protection" onClose={close}>
			{hold.kind === "ready" ? (
				<RoomPanel key={route.value} session={route.value} held={hold.held} />
			) : (
				<output>Opening search protection…</output>
			)}
		</SheetFrame>
	);
}

/** Never display a request before the server admits this participant to the inbox. */
function RoomPanel({ held, session }: { held: Held<typeof Doors>; session: SessionId }) {
	const action = useAction(held);
	const [status, setStatus] = useState<DoorStatus>();
	const [confirm, setConfirm] = useState(false);
	const [inbox, setInbox] = useState<Knock[]>();
	const { status: read } = held.plain;
	const load = useEffectEvent(action.overlap);
	useEffect(() => {
		const abort = new AbortController();
		void load((ctx) => read({ session }, withAbortSignal(abort.signal, ctx))).then((result) => {
			if (!abort.signal.aborted && result.kind === "done") setStatus(result.value);
		});
		return () => abort.abort();
	}, [read, session]);
	/** Mutations never return request contents. Ask for the inbox separately, as an explicit action. */
	function change(kind: "protect" | "unprotect" | { action: "invite" | "dismiss"; request: string }) {
		setInbox(undefined);
		void action
			.run((ctx) =>
				typeof kind === "object"
					? held.plain[kind.action]({ session, request: kind.request }, ctx)
					: held.plain[kind]({ session }, ctx),
			)
			.then((result) => {
				if (result.kind === "done") {
					setStatus(result.value);
					setConfirm(false);
				}
			});
	}

	/** Clear stale messages before rechecking the server's admission. */
	function readInbox() {
		setInbox(undefined);
		void action
			.run((ctx) => held.plain.inbox({ session }, ctx))
			.then((result) => {
				if (result.kind === "done") setInbox(result.value);
			});
	}

	return (
		<div className={styles.finder}>
			<p>
				Applies to Finder and Context only. It does not change ordinary Roam viewing, sharing or agent-to-agent
				access.
			</p>
			{action.error ? <ErrorLine text={action.error} /> : null}
			{status?.kind === "unavailable" ? <p>You cannot manage search protection here.</p> : null}
			{status?.kind === "unprotected" ? (
				<>
					<p>
						Protect search for the people here now and this session’s agent. Others will see only the project
						name, session name and ID, and can request an invite.
					</p>
					<Button disabled={action.pending} onClick={() => change("protect")}>
						Protect search
					</Button>
				</>
			) : null}
			{status?.kind === "protected" ? (
				<>
					<p>Search is invite-only. A search invite does not grant native Read.</p>
					<Button hierarchy="secondary" disabled={action.pending} onClick={readInbox}>
						Read invite requests
					</Button>
					{inbox === undefined ? null : inbox.length === 0 ? (
						<p>No pending invite requests.</p>
					) : (
						<ul>
							{inbox.map((knock) => (
								<li key={knock.id}>
									<strong>{knock.from} · outsider request</strong>
									<p>
										Authenticated identity: <code>{knock.requester}</code>
									</p>
									<p>{knock.message}</p>
									{knock.requester.startsWith("person:") ? (
										<Button
											hierarchy="secondary"
											disabled={action.pending}
											onClick={() => change({ action: "invite", request: knock.id })}
										>
											Invite to search
										</Button>
									) : null}
									<Button
										hierarchy="tertiary"
										disabled={action.pending}
										onClick={() => change({ action: "dismiss", request: knock.id })}
									>
										Dismiss request
									</Button>
								</li>
							))}
						</ul>
					)}
					{confirm ? (
						<>
							<p>Remove search protection and clear its invitations and pending requests?</p>
							<Button hierarchy="secondary" disabled={action.pending} onClick={() => change("unprotect")}>
								Remove search protection
							</Button>
							<Button hierarchy="tertiary" onClick={() => setConfirm(false)}>
								Cancel
							</Button>
						</>
					) : (
						<Button hierarchy="tertiary" disabled={action.pending} onClick={() => setConfirm(true)}>
							Turn off…
						</Button>
					)}
				</>
			) : null}
		</div>
	);
}

/** Outside the room, expose only door metadata and one-way invite requests. */
export function PublicDoors() {
	const hold = useHeld(Doors, {}, []);
	return hold.kind === "ready" ? <DoorList held={hold.held} /> : <p>Protected session directory is unavailable.</p>;
}

/** Load the small metadata directory; never fetch transcripts as part of this view. */
function DoorList({ held }: { held: Held<typeof Doors> }) {
	const action = useAction(held);
	const [rows, setRows] = useState<Door[]>();
	const [selected, setSelected] = useState<SessionId>();
	const [message, setMessage] = useState("");
	const [sent, setSent] = useState(false);
	const { list } = held.plain;
	const load = useEffectEvent(action.overlap);
	useEffect(() => {
		const abort = new AbortController();
		void load((ctx) => list({}, withAbortSignal(abort.signal, ctx))).then((result) => {
			if (!abort.signal.aborted && result.kind === "done") setRows(result.value);
		});
		return () => abort.abort();
	}, [list]);
	return (
		<section aria-label="Protected sessions">
			{action.error ? <ErrorLine text={action.error} /> : null}
			{rows?.length === 0 ? (
				<p>No protected sessions.</p>
			) : (
				<ul className={styles.history}>
					{rows?.map((row) => (
						<li key={row.session}>
							<strong>
								{row.project ? `${row.project} / ` : ""}
								{row.title}
							</strong>
							<p>
								<code>{row.session}</code>
							</p>
							{selected === row.session ? (
								<form
									onSubmit={(event) => {
										event.preventDefault();
										void action
											.run((ctx) => held.plain.knock({ session: row.session, message: message.trim() }, ctx))
											.then((result) => {
												if (result.kind === "done") {
													setSelected(undefined);
													setMessage("");
													setSent(true);
												}
											});
									}}
								>
									<label>
										Why are you requesting an invite?
										<textarea
											required
											maxLength={1000}
											value={message}
											onChange={(event) => setMessage(event.target.value)}
										/>
									</label>
									<Button type="submit" disabled={action.pending || message.trim() === ""}>
										Send request
									</Button>
								</form>
							) : (
								<Button
									hierarchy="tertiary"
									disabled={action.pending}
									onClick={() => {
										setSelected(row.session);
										setMessage("");
										setSent(false);
									}}
								>
									Request invite
								</Button>
							)}
						</li>
					))}
				</ul>
			)}
			{sent ? <output>Request sent. It grants no access.</output> : null}
		</section>
	);
}
