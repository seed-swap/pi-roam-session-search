import assert from "node:assert/strict";
import { it } from "node:test";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { Disclosure } from "../disclosure.ts";
import type { TranscriptPermit } from "../policy.ts";

it("does not dispatch on a first grant revoked while a later dependency is opening", async () => {
	const first = ids.session("first");
	const later = ids.session("later");
	let firstReadable = true;
	const access = new Disclosure(
		async (session) => {
			if (session === later) firstReadable = false;
			return {
				now: () => (session === first && !firstReadable ? null : { title: session, protected: false }),
				release: () => {},
			};
		},
		() => true,
	);
	try {
		await access.hold([first]);
		assert.ok(access.read(first));
		await access.hold([later]);
		assert.ok(access.read(later));
		assert.throws(() => access.assertHosted([first, later], new AbortController().signal), /access changed/i);
	} finally {
		access.close();
	}
});

it("stops waiting for an interrupted evidence hold and releases a permit that arrives late", async () => {
	const first = ids.session("already-found");
	const late = ids.session("late-result");
	const pending = Promise.withResolvers<TranscriptPermit>();
	const released = Promise.withResolvers<void>();
	const cutoff = new AbortController();
	const access = new Disclosure(
		async (session) =>
			session === late
				? pending.promise
				: {
						now: () => ({ title: "Earlier evidence", protected: false }),
						release: () => {},
					},
		() => true,
	);
	try {
		await access.hold([first], cutoff.signal);
		const interrupted = access.hold([late], cutoff.signal);
		cutoff.abort(new DOMException("Research cutoff", "TimeoutError"));
		await assert.rejects(interrupted, { name: "TimeoutError" });
		access.assertHosted([first], new AbortController().signal);
		pending.resolve({
			now: () => ({ title: "Too late", protected: false }),
			release: released.resolve,
		});
		await released.promise;
		assert.equal(access.read(late), null);
	} finally {
		access.close();
	}
});
