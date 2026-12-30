import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { StoreReader, StoreUnavailable } from "./database.ts";

/** A line's own entries only. Durable numbers every record, not just messages. */
export type Line = {
	conversation: ConversationKey;
	left?: { conversation: ConversationKey; after: number };
	entries: EntryRecord[];
};
/** Refuse schema drift instead of silently reporting an empty history. */
function requireFormat(ok: unknown): asserts ok {
	if (!ok) throw new Error("Unsupported transcript format. Check this Roam build before reading.");
}
/** Only version-one records of the expected identity can participate in a cut. */
function record(row: Record<string, unknown>) {
	requireFormat(row.$v === 1 && row.record$v === 1 && typeof row.record === "string");
	const value = JSON.parse(row.record);
	requireFormat(Number.isSafeInteger(row.id) && value?.id === row.id);
	return value;
}
/** MainDoc and Edits checkpoint each change: never try to replay an unfamiliar delta. */
async function document(db: StoreReader, kind: string) {
	const [row] = await db.all(
		`SELECT d.version,r.version AS format,r.kind,r.content FROM chord_documents d JOIN chord_revisions r ON r.document_id=d.id WHERE d.kind=? AND d.retired_at IS NULL ORDER BY r.seq DESC LIMIT 1`,
		kind,
	);
	if (!row) return;
	requireFormat(row.version === 1 && row.format === 1 && row.kind === "base" && typeof row.content === "string");
	return JSON.parse(row.content);
}
/** Hold one WAL snapshot. Small asynchronous batches keep the server responsive even on a long run. */
export async function snapshot(
	file: string,
	{
		signal,
		messagesOnly = false,
		hosted = false,
		reader,
	}: { signal?: AbortSignal; messagesOnly?: boolean; hosted?: boolean; reader?: StoreReader } = {},
) {
	signal?.throwIfAborted();
	const db = reader ?? new StoreReader();
	try {
		await db.send({ file });
		const [schema] = await db.all("SELECT version FROM chord_store_schema");
		requireFormat(schema?.version === 4);
		const lines = new Map<number, Line>();
		for (const row of await db.all(
			'SELECT * FROM "pi.harness.durable:conversations" WHERE owner_conversation_id=0 ORDER BY id',
		)) {
			const { id, parent, owner } = record(row);
			requireFormat(!owner);
			if (parent) requireFormat(lines.has(parent.conversationId) && Number.isSafeInteger(parent.at));
			lines.set(id, {
				conversation: String(id) as ConversationKey,
				left: parent && { conversation: String(parent.conversationId) as ConversationKey, after: parent.at },
				entries: [],
			});
		}
		const main = await document(db, "pi.harness.main");
		const shown = main?.main ?? "1";
		requireFormat(
			(main === undefined || main.main === shown) &&
				typeof shown === "string" &&
				lines.get(Number(shown))?.conversation === shown,
		);
		const sources = (await document(db, "janbam.sessiontree.edits"))?.sources ?? {};
		// Skip owned conversations before fetching any of their message bodies.
		// Keep pagination ids, but skip results no tool of this session produced before crossing the worker boundary.
		const exclude = messagesOnly ? "1" : "json_extract(record,'$.kind') IS NOT 'pi.tool-result'";
		const body =
			messagesOnly || hosted
				? `CASE WHEN json_extract(record,'$.model[0].role')='toolResult' AND json_array_length(record,'$.model')=1 AND ${exclude} THEN NULL ELSE record END`
				: "record";
		const entries = `SELECT id,"$v","record$v",${body} AS record FROM "pi.harness.durable:entries" WHERE conversation_id=? AND id>? ORDER BY id LIMIT 24`;
		for (const [id, line] of lines) {
			let last = 0;
			for (;;) {
				signal?.throwIfAborted();
				const rows = await db.all(entries, id, last);
				signal?.throwIfAborted();
				for (const row of rows) {
					if ((messagesOnly || hosted) && row.record === null) {
						requireFormat(row.$v === 1 && row.record$v === 1 && typeof row.id === "number");
						last = row.id;
						continue;
					}
					const e = record(row);
					requireFormat(
						e.conversationId === id &&
							typeof e.kind === "string" &&
							(e.model === undefined || Array.isArray(e.model)),
					);
					requireFormat(
						(e.model ?? []).filter((m: { role: string }) => m.role === "assistant" || m.role === "user").length <=
							1,
					);
					for (const m of e.model ?? []) {
						requireFormat(["user", "assistant", "system", "toolResult"].includes(m.role));
						if (m.role === "system") continue;
						requireFormat(
							typeof m.timestamp === "number" && (typeof m.content === "string" || Array.isArray(m.content)),
						);
						if (m.role === "assistant")
							requireFormat(Array.isArray(m.content) && typeof m.usage?.totalTokens === "number");
						if (m.role === "toolResult")
							requireFormat(typeof m.toolCallId === "string" && typeof m.isError === "boolean");
						if (Array.isArray(m.content))
							for (const p of m.content) {
								requireFormat(
									(p.type === "text" && typeof p.text === "string") ||
										(p.type === "image" && typeof p.data === "string" && typeof p.mimeType === "string") ||
										(m.role === "assistant" &&
											((p.type === "thinking" && typeof p.thinking === "string") ||
												(p.type === "toolCall" &&
													typeof p.id === "string" &&
													typeof p.name === "string" &&
													p.arguments &&
													typeof p.arguments === "object"))),
								);
							}
					}
					// Retain the original block positions for saidParts, not the contents of non-message blocks.
					if (messagesOnly || hosted)
						for (const m of e.model ?? []) {
							if (m.role === "toolResult") delete m.details;
							if (Array.isArray(m.content))
								m.content = m.content.map((p: Record<string, unknown>) => {
									if (p.type === "toolCall")
										return {
											type: p.type,
											id: p.id,
											name: p.name,
											arguments: hosted && e.kind === "pi.assistant" ? p.arguments : {},
										};
									if (p.type === "thinking") return { type: p.type, thinking: "" };
									if (p.type === "image") return { type: p.type, mimeType: p.mimeType, data: "" };
									return { type: p.type, text: p.text };
								});
						}
					line.entries.push(e);
					last = e.id;
				}
				if (rows.length < 24) break;
			}
		}
		return {
			lines: [...lines.values()],
			shown: shown as ConversationKey,
			sources: sources as Record<string, ConversationKey>,
		};
	} catch (e) {
		signal?.throwIfAborted();
		if (e instanceof StoreUnavailable) throw e;
		throw new Error("Unreadable or unknown transcript format. Check this Roam build before reading.");
	} finally {
		if (reader) await db.send({});
		else await db.dispose();
	}
}
