import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { arr, type CallerKey, obj, SessionId, type Static } from "@earendil-works/pi-roam/v1";
import { checkValue } from "@earendil-works/pi-roam/v1/server";
import { RUN_RETENTION, RunSummary, SearchSummary, Turn } from "./contract.ts";
import type { AuditEvent } from "./research.ts";
import type { RunTrace } from "./run-trace.ts";

/** A public turn plus its complete authorization provenance, without its owner audit payload. */
const StoredTurn = obj({ turn: Turn, disclosed: arr(SessionId) });
/** A public turn plus all of its evidence dependencies. */
export type StoredTurn = Static<typeof StoredTurn>;
/** The projection that can include tool activity, available only through the Admin route. */
export type AuditTurn = StoredTurn & { activity: unknown };

/** Storage input for a finished run; provenance is indexed independently of its transcript. */
type FinishedRun = ReturnType<RunTrace["finish"]>;

/** History stays out of Roam's Sessions tables. Owner transcripts are read through a separate query. */
export class History {
	readonly #db: DatabaseSync;

	/** The finder owns this file; never open a file from a user/model-supplied path. */
	constructor(path: string) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		closeSync(openSync(path, "a", 0o600));
		const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
		try {
			db.exec("PRAGMA secure_delete = ON");
			prepareHistory(db);
		} catch (error) {
			db.close();
			throw error;
		}
		this.#db = db;
	}

	/** List recent searches only for the admitted principal. The owner-only browser has a separate route. */
	list(asker?: CallerKey): SearchSummary[] {
		const db = this.#db;
		const result =
			asker === undefined
				? db
						.prepare(
							"SELECT id, strftime('%Y-%m-%d %H:%M:%f UTC', updatedAt / 1000.0, 'unixepoch') || ' · ' || substr(id, -8) AS title, updatedAt FROM searches ORDER BY updatedAt DESC, id LIMIT 60",
						)
						.all()
				: db
						.prepare(
							"SELECT id, title, updatedAt FROM searches WHERE asker = ? ORDER BY updatedAt DESC, id LIMIT 60",
						)
						.all(asker);
		return result.map((row) => checked(SearchSummary, row));
	}

	/** A missing or someone else's id is indistinguishable, even if guessed by a model. */
	open(asker: CallerKey, id: string): StoredTurn[] | null {
		const db = this.#db;
		if (db.prepare("SELECT 1 FROM searches WHERE asker = ? AND id = ?").get(asker, id) === undefined) return null;
		return db
			.prepare("SELECT visible FROM turns WHERE id = ? ORDER BY seq")
			.all(id)
			.map((row) => checked(StoredTurn, parse(row.visible)));
	}

	/** Admin route only: full recorded tool activity and the already separated public answer. */
	audit(id: string): AuditTurn[] {
		return this.#db
			.prepare("SELECT visible, audit FROM turns WHERE id = ? ORDER BY seq")
			.all(id)
			.map((row) => ({ ...checked(StoredTurn, parse(row.visible)), activity: parse(row.audit) }));
	}

	/** Commit the turn, audit and history list position together or not at all. */
	append(asker: CallerKey, id: string, previous: number, entry: StoredTurn, audit: readonly AuditEvent[]): void {
		const db = this.#db;
		db.exec("BEGIN IMMEDIATE");
		try {
			// Close the race with a permanent removal occurring while the provider had a request in flight.
			const removed = db.prepare("SELECT 1 FROM removed_sources WHERE session = ?");
			if (entry.disclosed.some((session) => removed.get(session) !== undefined)) {
				throw new Error("An evidence session was permanently removed");
			}
			const now = Date.now();
			if (previous === 0)
				db.prepare("INSERT INTO searches VALUES (?, ?, ?, ?)").run(
					id,
					asker,
					entry.turn.question.slice(0, 100),
					now,
				);
			else if (
				db.prepare("UPDATE searches SET updatedAt = ? WHERE id = ? AND asker = ?").run(now, id, asker).changes !== 1
			) {
				throw new Error("Search is not available");
			}
			// Store source-to-thread provenance in the same commit, so removal touches only affected threads.
			const bind = db.prepare("INSERT OR IGNORE INTO evidence_sources (session, id) VALUES (?, ?)");
			for (const session of new Set(entry.disclosed)) bind.run(session, id);
			db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run(
				id,
				previous + 1,
				JSON.stringify(entry),
				JSON.stringify(audit),
			);
			db.exec("COMMIT");
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
	}

	/** List terminal outcomes without reading any question or transcript content. */
	runs(): RunSummary[] {
		return this.#db
			.prepare('SELECT id, updatedAt, outcome, "limit" FROM audit_runs ORDER BY seq DESC LIMIT ?')
			.all(RUN_RETENTION)
			.map((row) => checked(RunSummary, row));
	}

	/** Keep provenance available for reauthorization even for a run that did not produce an answer. */
	run(id: string): { summary: RunSummary; disclosed: SessionId[]; transcript: unknown } | null {
		const row = this.#db
			.prepare('SELECT id, updatedAt, outcome, "limit", payload FROM audit_runs WHERE id = ?')
			.get(id);
		if (row === undefined) return null;
		const { payload, ...summary } = row;
		const disclosed = this.#db
			.prepare("SELECT session FROM audit_run_sources WHERE id = ?")
			.all(id)
			.map(({ session }) => checked(SessionId, session));
		return { summary: checked(RunSummary, summary), disclosed, transcript: parse(payload) };
	}

	/** Append one finished run and evict only archived copies; normal history is not part of this retention policy. */
	recordRun(id: string, run: FinishedRun): void {
		const db = this.#db;
		db.exec("BEGIN IMMEDIATE");
		try {
			// A failed run must not recreate content from a source removed while the request was in flight.
			const removed = db.prepare("SELECT 1 FROM removed_sources WHERE session = ?");
			if (!run.disclosed.some((session) => removed.get(session) !== undefined)) {
				db.prepare('INSERT INTO audit_runs (id, updatedAt, outcome, "limit", payload) VALUES (?, ?, ?, ?, ?)').run(
					id,
					Date.now(),
					run.outcome,
					run.limit,
					JSON.stringify(run.payload),
				);
				const bind = db.prepare("INSERT INTO audit_run_sources VALUES (?, ?)");
				for (const session of new Set(run.disclosed)) bind.run(session, id);
				db.prepare(
					"DELETE FROM audit_runs WHERE seq <= (SELECT seq FROM audit_runs ORDER BY seq DESC LIMIT 1 OFFSET ?)",
				).run(RUN_RETENTION);
			}
			db.exec("COMMIT");
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
	}

	/** Retire dependent searches, including audit copies, only on the source's permanent removal. */
	purge(session: SessionId): void {
		const db = this.#db;
		db.exec("BEGIN IMMEDIATE");
		try {
			db.prepare("INSERT OR IGNORE INTO removed_sources VALUES (?)").run(session);
			db.prepare("DELETE FROM audit_runs WHERE id IN (SELECT id FROM audit_run_sources WHERE session = ?)").run(
				session,
			);
			db.prepare("DELETE FROM searches WHERE id IN (SELECT id FROM evidence_sources WHERE session = ?)").run(
				session,
			);
			db.exec("COMMIT");
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
	}

	/** The facet closes the database when its object goes away. */
	close(): void {
		this.#db.close();
	}
}

/** The dependency index is maintained from every turn; id indexes a cascade in the opposite direction. */
const EVIDENCE_TABLE = `CREATE TABLE evidence_sources (
	session TEXT NOT NULL, id TEXT NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
	PRIMARY KEY (session, id)
) STRICT;
CREATE INDEX evidence_by_thread ON evidence_sources (id);`;

/** Run transcripts are separate from thread history, with independent retention and source cascades. */
const RUN_TABLES = `CREATE TABLE audit_runs (
	seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, updatedAt INTEGER NOT NULL,
	outcome TEXT NOT NULL, "limit" TEXT, payload TEXT NOT NULL
) STRICT;
CREATE TABLE audit_run_sources (
	session TEXT NOT NULL, id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
	PRIMARY KEY (session, id)
) STRICT;
CREATE INDEX audit_run_by_id ON audit_run_sources (id);`;

/** Upgrade history atomically, preserving worker-origin attribution and existing saved searches. */
function prepareHistory(db: DatabaseSync): void {
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (version === 4) return;
	if (version !== 0 && version !== 1 && version !== 2 && version !== 3)
		throw new Error("Unsupported finder history format");
	db.exec("BEGIN IMMEDIATE");
	try {
		if (version === 0)
			db.exec(`
			CREATE TABLE searches (id TEXT PRIMARY KEY, asker TEXT NOT NULL, title TEXT NOT NULL, updatedAt INTEGER NOT NULL) STRICT;
			CREATE INDEX own_history ON searches (asker, updatedAt DESC);
			CREATE TABLE turns (id TEXT NOT NULL REFERENCES searches(id) ON DELETE CASCADE, seq INTEGER NOT NULL, visible TEXT NOT NULL, audit TEXT NOT NULL, PRIMARY KEY (id, seq)) STRICT;
			CREATE TABLE removed_sources (session TEXT PRIMARY KEY) STRICT;`);
		if (version === 1)
			db.exec(`
			ALTER TABLE turns RENAME TO old_turns;
			CREATE TABLE turns (id TEXT NOT NULL REFERENCES searches(id) ON DELETE CASCADE, seq INTEGER NOT NULL, visible TEXT NOT NULL, audit TEXT NOT NULL, PRIMARY KEY (id, seq)) STRICT;
			INSERT INTO turns SELECT id, seq, visible, audit FROM old_turns;
			DROP TABLE old_turns;
			CREATE TABLE removed_sources (session TEXT PRIMARY KEY) STRICT;
			UPDATE turns SET visible = json_insert(turns.visible, '$.disclosed[#]', substr(searches.asker, 8))
				FROM searches WHERE searches.id = turns.id AND substr(searches.asker, 1, 7) = 'worker:';`);
		if (version !== 3) {
			db.exec(EVIDENCE_TABLE);
			if (version !== 0)
				db.exec(`INSERT OR IGNORE INTO evidence_sources (session, id)
				SELECT json_each.value, turns.id FROM turns, json_each(turns.visible, '$.disclosed');`);
		}
		db.exec(RUN_TABLES);
		db.exec("PRAGMA user_version = 4; COMMIT;");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

/** SQLite JSON is an external format even though only this facet writes it. */
function parse(value: unknown): unknown {
	if (typeof value !== "string") throw new Error("Invalid finder history");
	return JSON.parse(value);
}

/** Validate persisted rows on read so a shape change cannot publish wrong or missing provenance. */
function checked<S extends Parameters<typeof checkValue>[0]>(schema: S, value: unknown): Static<S> {
	if (checkValue(schema, value) !== undefined) throw new Error("Invalid finder history");
	return value as Static<S>;
}
