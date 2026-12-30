import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-roam/v1/server";
import type { Answer, RunLimit, RunOutcome } from "./contract.ts";

/** Retain only public assistant parts, omitting every signature and unrecognized protocol field. */
type PublicPart = { type: "text"; text: string } | Pick<ToolCall, "type" | "id" | "name" | "arguments">;
/** A transcript event constructed explicitly rather than persisting the provider message envelope. */
type Event = { timestamp: number } & (
	| { role: "system" | "user"; content: string }
	| { role: "assistant"; stopReason: AssistantMessage["stopReason"]; content: PublicPart[] }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: string[]; isError: boolean }
);

/** Project a provider snapshot without persisting private blocks, signatures, or raw errors. */
function publicAssistant(message: AssistantMessage): Event {
	return {
		role: "assistant",
		timestamp: message.timestamp,
		stopReason: message.stopReason,
		content: message.content.flatMap((part): PublicPart[] => {
			if (part.type === "text") return [{ type: part.type, text: part.text }];
			if (part.type === "toolCall")
				return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
			return [];
		}),
	};
}

/** Capture partial runs and track the sources needed to authorize the entire transcript. */
export class RunTrace {
	readonly disclosed: Set<SessionId>;
	limit: RunLimit = null;
	readonly #events: Event[];

	constructor(question: string, priorDisclosure: Iterable<SessionId>) {
		this.disclosed = new Set(priorDisclosure);
		// An admitted run can fail before the model context is composed. Keep its question in that case.
		this.#events = [{ role: "user", content: question, timestamp: Date.now() }];
	}

	/** Replace the pre-inference question with the exact text of the prepared model context. */
	start(system: string, user: string): void {
		const timestamp = Date.now();
		this.#events.splice(
			0,
			1,
			{ role: "system", content: system, timestamp },
			{ role: "user", content: user, timestamp },
		);
	}

	/** Replace the in-progress assistant entry as output arrives, so outer cancellation cannot lose observed chunks. */
	observeResponse(): (message: AssistantMessage) => void {
		const index = this.#events.length;
		return (message) => {
			this.#events[index] = publicAssistant(message);
		};
	}

	/** Record visible content and tool protocol only; never record thinking blocks, signatures or raw errors. */
	record(message: Message): void {
		if (message.role === "user" && typeof message.content === "string") {
			this.#events.push({ role: "user", content: message.content, timestamp: message.timestamp });
		} else if (message.role === "assistant") {
			this.#events.push(publicAssistant(message));
		} else if (message.role === "toolResult") {
			this.#events.push({
				role: "toolResult",
				timestamp: message.timestamp,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
				isError: message.isError,
			});
		}
	}

	/** Seal the observed transcript and outcome, with provenance kept separate from the display payload. */
	finish(outcome: RunOutcome, answer: Answer | null) {
		return {
			outcome,
			limit: this.limit,
			disclosed: [...this.disclosed],
			payload: { answer, messages: [...this.#events] },
		};
	}
}
