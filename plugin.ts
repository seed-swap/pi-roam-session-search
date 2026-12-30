import { plugin } from "@earendil-works/pi-roam/v1";

/** Finder's contracts live outside the sessions plugin; none of them creates a session. */
export const finderPlugin = plugin("janbam.sessionfinder");
