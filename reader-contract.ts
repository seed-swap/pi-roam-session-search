import {
	arr,
	bool,
	described,
	int,
	type JsonValue,
	method,
	obj,
	oneOf,
	opt,
	type Schema,
	Server,
	type Static,
	str,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { finderPlugin } from "./plugin.ts";
/** Missing id means this session. A prefix is resolved only among readable sessions. */
export const session = opt(described(str({ min: 1, max: 36 }), "Session id or unique beginning"));
/** A branch address is not a step number. */
export const branch = opt(str({ pattern: "^[1-9]\\d*(?:\\.[1-9]\\d*)*$" }));
/** One session at a glance. */
export const MapArgs = obj({ session });
/** Equal spacing is the control for the picture trial. */
export const PictureArgs = obj({ session, spacing: opt(oneOf("tokens", "equal")) });
/** Search quotes in a session or the readable network, never unscoped tool output. */
export const FindArgs = obj({
	session,
	branch,
	query: str({ min: 1, max: 256 }),
	in: opt(oneOf("messages", "notes", "tools")),
	by: opt(str()),
	since: opt(int()),
	until: opt(int()),
	limit: opt(int({ min: 1, max: 100 })),
});
export type FindArgs = Static<typeof FindArgs>;
/** Stable inclusive entry numbers. */
const id = int({ min: 1 });
/** Page cursors keep the original range intact. */
export const ReadArgs = obj({
	session,
	branch,
	from: opt(id),
	to: opt(id),
	around: opt(id),
	steps: opt(arr(id, { min: 1, max: 100 })),
	detail: opt(oneOf("answers", "talk", "tools", "full")),
	thinking: opt(
		described(bool(), "Include thinking text recorded with each step at tools or full detail. Off by default."),
	),
	max_tokens: opt(int({ min: 500, max: 25000 })),
	as: opt(oneOf("text", "value")),
	offset: opt(int({ min: 0 })),
	before: opt(id),
	after: opt(id),
});
/** A page can be passed directly back to the reader by its cursor. */
export type ReadArgs = Static<typeof ReadArgs>;
/** Variable projections carry only JSON; the server constructs the entire answer. */
export const Value = unknown() as Schema<JsonValue>;
/** No caller identity crosses the wire. */
export const Reader = finderPlugin.remote("reader", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		picture: method(PictureArgs, Value),
		find: method(FindArgs, Value),
		map: method(MapArgs, Value),
		read: method(ReadArgs, Value),
	},
});
