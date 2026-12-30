import { createHash } from "node:crypto";
import { createModels, loadProvider } from "@earendil-works/pi-roam/v1/server";
import type { Infer } from "./research.ts";

/** No fallback model, alternate account, or alternate endpoint is authorized. */
const MODEL = "deepseek-v4.1-flash";
/** OpenCode documents this exact Go Chat Completions endpoint for the requested model. */
const ENDPOINT = "https://opencode.ai/inference/go/openai/v1/chat/completions";

/**
 * Names the finder's requests in Pi Roam's local usage log. Only our fork of Pi Roam (1.12.0.2 on) keeps that log; any
 * other ignores the label. A value of its own, since the types of those would refuse it written into the call.
 */
const LOGGED = { usageLabel: "pi-roam-sessionfinder" };

/** Bind the approved credential and a routing ID for one Finder thread. No ambient account is selected. */
export async function openCodeInfer(apiKey: string, finderThread: string): Promise<Infer> {
	const provider = await loadProvider("opencode-go");
	if (provider === undefined) throw new Error("This Roam build does not provide OpenCode Go");
	const models = createModels(LOGGED);
	models.setProvider(provider);
	const model = models.getModel(provider.id, MODEL);
	if (model === undefined || model.api !== "openai-completions")
		throw new Error("This Roam build does not offer the configured DeepSeek Flash endpoint");
	// Keep routing stable across follow-ups without exporting local thread IDs or using any source session ID.
	const routingId = createHash("sha256").update(`janbam.sessionfinder:${finderThread}`).digest("hex");
	return async (input, signal, beforeSend, observe) => {
		// Observe in-progress output as well as the terminal response so cancellation does not truncate the audit.
		const stream = models.streamSimple(model, input, {
			apiKey,
			signal,
			maxTokens: 3000,
			reasoning: "low",
			// Recheck at network dispatch, including retries. Refuse redirects and every other origin/path.
			fetch: (target, options) => {
				const url = target instanceof Request ? target.url : String(target);
				if (url !== ENDPOINT) throw new Error("Unapproved search model endpoint");
				// Identify this client and its Finder thread only to the pinned Go endpoint.
				const headers = new Headers(options?.headers ?? (target instanceof Request ? target.headers : undefined));
				headers.set("user-agent", "pi-roam-sessionfinder/1");
				headers.set("x-opencode-session", routingId);
				beforeSend();
				return fetch(target, { ...options, headers, redirect: "error" });
			},
		});
		for await (const event of stream) {
			if (event.type === "text_delta" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
				observe(event.partial);
			}
		}
		const response = await stream.result();
		observe(response);
		return response;
	};
}
