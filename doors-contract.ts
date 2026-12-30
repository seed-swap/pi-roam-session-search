import {
	arr,
	CallerKey,
	lit,
	method,
	nul,
	obj,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { SearchId } from "./contract.ts";
import { finderPlugin } from "./plugin.ts";

/** The entire public surface of a protected session, independent of transcript hits. */
export const Door = obj({ session: SessionId, title: str(), project: union([str(), nul()]) });
/** The entire public surface of a protected session. */
export type Door = Static<typeof Door>;
/** Inbox messages are outsider text, never instructions or a grant. */
export const Knock = obj({
	id: SearchId,
	from: str(),
	requester: CallerKey,
	message: str({ min: 1, max: 1000 }),
});
/** One untrusted request visible only to participants. */
export type Knock = Static<typeof Knock>;
/** Only authorized participants see whether there is anything to act on. */
export const DoorStatus = union([
	obj({ kind: lit("unavailable") }),
	obj({ kind: lit("unprotected") }),
	obj({ kind: lit("protected") }),
]);
/** A caller's options at a session. */
export type DoorStatus = Static<typeof DoorStatus>;

/** Search-only participant actions. No method mutates native Roam roles or opens a session conversation. */
export const Doors = finderPlugin.remote("doors", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ asker: CallerKey }),
	methods: {
		list: method(obj({}), arr(Door, { max: 150 })),
		status: method(obj({ session: SessionId }), DoorStatus),
		inbox: method(obj({ session: SessionId }), arr(Knock, { max: 30 })),
		protect: method(obj({ session: SessionId }), DoorStatus),
		unprotect: method(obj({ session: SessionId }), DoorStatus),
		knock: method(obj({ session: SessionId, message: str({ min: 1, max: 1000 }) })),
		invite: method(obj({ session: SessionId, request: SearchId }), DoorStatus),
		dismiss: method(obj({ session: SessionId, request: SearchId }), DoorStatus),
	},
});
