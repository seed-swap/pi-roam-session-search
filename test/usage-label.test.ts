// The finder's requests carry their own name in Pi Roam's local usage log, and OpenCode never sees it.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { openCodeInfer } from "../opencode.ts";
import { interceptModel } from "./fixture-model.ts";

it("logs its requests as pi-roam-sessionfinder and keeps the label off the wire", async (t) => {
	// The log is written below the home: this case's own.
	const kept = { HOME: process.env.HOME, PI_AI_USAGE_LOG: process.env.PI_AI_USAGE_LOG };
	const home = await mkdtemp(join(tmpdir(), "finder-usage-"));
	t.after(async () => {
		for (const [name, value] of Object.entries(kept))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		await rm(home, { recursive: true, force: true });
	});
	Object.assign(process.env, { HOME: home, PI_AI_USAGE_LOG: "1" });
	const requests = interceptModel(t, ["found"]);
	const infer = await openCodeInfer("synthetic-key-never-sent", "thread");
	const input = { messages: [{ role: "user" as const, content: "where?", timestamp: 0 }] };
	const response = await infer(
		input,
		new AbortController().signal,
		() => {},
		() => {},
	);
	assert.equal(response.stopReason, "stop", response.errorMessage);
	// The record is written just after the response settles.
	await new Promise((resolve) => setImmediate(resolve));
	const line = JSON.parse(await readFile(join(home, ".local/share/pi-ai/usage.jsonl"), "utf8"));
	assert.deepEqual([line.clientId, line.provider], ["pi-roam-sessionfinder", "opencode-go"]);
	assert.ok(!JSON.stringify(requests).includes("pi-roam-sessionfinder"));
});
