import { createHash } from "node:crypto";
import { arr, obj, opt, PersonId, type Static, str, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type ConfigState, defineConfigFile } from "@earendil-works/pi-roam/v1/server";

/** Configured boundaries must be canonical ids, never display labels. */
const WorkspaceKey = str<WorkspaceId>({ pattern: "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$" });

/** These exclusions apply to both Finder and other readers of the central policy, independent of Private. */
const Membership = arr(obj({ place: WorkspaceKey, people: arr(PersonId, { max: 250 }) }), { max: 250 });
/** Pi-level configured ceilings can enroll humans explicitly; native roles are insufficient. */
const Policy = obj({ protected: arr(WorkspaceKey, { max: 250 }) });
/** Pi-level model settings and data scope. A deadline must be re-attested, never auto-renewed. */
const Settings = obj({
	protected: arr(WorkspaceKey, { max: 250 }),
	protectedMembers: opt(Membership),
	prompt: opt(str({ max: 6000 })),
	openCodeApprovedKeySha256: opt(str({ pattern: "^[a-f0-9]{64}$" })),
	openCodeNoTrainingApprovedUntil: opt(str({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" })),
});
/** Policy and non-secret settings as seen by the server, or not yet available. */
export type FinderConfig = ConfigState<Static<typeof Settings>, Static<typeof Policy>> | undefined;
/** Declare a live settings file; device policy can only add exclusions. */
export const FinderFile = defineConfigFile({
	name: "janbam.sessionfinder.json",
	format: "jsonc",
	schema: Settings,
	adminSchema: Policy,
	display: {},
	reporters: [],
});

/** A missing Pi policy or either unreadable layer denies all transcript access. */
export function blockedPlaces(config: FinderConfig): ReadonlySet<WorkspaceId> | null {
	if (config?.layers.pi.kind !== "read" || config.layers.admin.kind === "unreadable" || config.problems.length > 0)
		return null;
	return new Set([
		...config.layers.pi.value.protected,
		...(config.layers.admin.kind === "read" ? config.layers.admin.value.protected : []),
	]);
}

/** An explicit, unexpired no-training approval is required even for the first question. */
export function approvedSettings(config: FinderConfig, now: number, apiKey: string): Static<typeof Settings> | null {
	if (config?.layers.pi.kind !== "read" || blockedPlaces(config) === null) return null;
	const settings = config.layers.pi.value;
	const date = settings.openCodeNoTrainingApprovedUntil;
	if (date === undefined || settings.openCodeApprovedKeySha256 !== keyFingerprint(apiKey)) return null;
	const expiry = new Date(`${date}T23:59:59.999Z`);
	if (!Number.isFinite(+expiry) || expiry.toISOString().slice(0, 10) !== date || now > +expiry) return null;
	return settings;
}

/** Fingerprint of a dedicated high-entropy API key; never put the key itself in settings or logs. */
export function keyFingerprint(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

/** Explicit owner configuration for static project scopes, not a bypass for participant-owned rooms. */
export function configuredMember(config: FinderConfig, scope: WorkspaceId, caller: string): boolean {
	return (
		config?.layers.pi.kind === "read" &&
		caller.startsWith("person:") &&
		(config.layers.pi.value.protectedMembers?.some(
			({ place, people }) => place === scope && people.some((id) => `person:${id}` === caller),
		) ??
			false)
	);
}
