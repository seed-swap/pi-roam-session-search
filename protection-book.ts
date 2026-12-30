import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type CallerKey, invalid, type SessionId } from "@earendil-works/pi-roam/v1";
import { uuidv7 } from "@earendil-works/pi-roam/v1/server";
import type { Knock } from "./doors-contract.ts";

/** Finder enrollment is independent of native Roam grants; an outside Admin cannot edit it through Share. */
export class ProtectionBook {
	readonly #db: DatabaseSync;
	// Reuse the query plan across a directory, never a mark.
	readonly #mark: import("node:sqlite").StatementSync;

	/** One server-owned store; all decisions read the current row on every check, not an earlier cached role. */
	constructor(data: string) {
		const path = join(data, "server", "janbam.sessionfinder", "protection.sqlite");
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		closeSync(openSync(path, "a", 0o600));
		const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
		try {
			const version = db.prepare("PRAGMA user_version").get()?.user_version;
			if (version === 0)
				db.exec(`BEGIN IMMEDIATE;
				CREATE TABLE rooms (session TEXT PRIMARY KEY) STRICT;
				CREATE TABLE participants (session TEXT NOT NULL REFERENCES rooms(session) ON DELETE CASCADE,
					caller TEXT NOT NULL, PRIMARY KEY(session,caller)) STRICT;
				CREATE TABLE knocks (session TEXT NOT NULL REFERENCES rooms(session) ON DELETE CASCADE,
					id TEXT NOT NULL UNIQUE, caller TEXT NOT NULL, label TEXT NOT NULL, message TEXT NOT NULL,
					PRIMARY KEY(session,caller)) STRICT;
				PRAGMA user_version=1; COMMIT;`);
			else if (version !== 1) throw new Error("Unsupported search protection store");
		} catch (error) {
			db.close();
			throw error;
		}
		this.#db = db;
		this.#mark = db.prepare("SELECT 1 FROM rooms WHERE session=?");
	}

	/** A mark exists even if a session has since been archived; native Read is checked separately. */
	marked(session: string): boolean {
		return this.#mark.get(session) !== undefined;
	}

	/** A direct Finder invitation or the original protector; never a native Admin grant. */
	enrolled(session: string, caller: CallerKey): boolean {
		return (
			this.#db.prepare("SELECT 1 FROM participants WHERE session=? AND caller=?").get(session, caller) !== undefined
		);
	}

	/** Live titles are read by the server, not snapshotted from transcript text. */
	rooms(before: SessionId | null): SessionId[] {
		return this.#db
			.prepare("SELECT session FROM rooms WHERE (? IS NULL OR session < ?) ORDER BY session DESC LIMIT 150")
			.all(before, before)
			.map((row) => row.session as SessionId);
	}

	/** Claim the first enrollment atomically; later protect attempts never self-enroll. */
	protect(session: SessionId, callers: readonly CallerKey[]): void {
		this.#write(() => {
			if (this.#db.prepare("INSERT OR IGNORE INTO rooms VALUES (?)").run(session).changes === 1) {
				const add = this.#db.prepare("INSERT INTO participants VALUES (?,?)");
				for (const caller of new Set(callers)) add.run(session, caller);
			}
		});
	}

	/** Caller authorization is checked immediately before this synchronous write. */
	unprotect(session: SessionId): void {
		this.#db.prepare("DELETE FROM rooms WHERE session=?").run(session);
	}

	/** One outstanding request per caller; no acknowledgment reveals whether the room exists. */
	knock(session: SessionId, caller: CallerKey, from: string, message: string): void {
		this.#db
			.prepare(`INSERT OR IGNORE INTO knocks (session,id,caller,label,message)
			SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM rooms WHERE session=?)
			AND (SELECT count(*) FROM knocks WHERE session=?) < 150`)
			.run(session, uuidv7(), caller, from, message, session, session);
	}

	/** The recipient asks for this inbox explicitly; it is never injected into the session by the plugin. */
	inbox(session: SessionId): Knock[] {
		return this.#db
			.prepare("SELECT id, caller, label AS 'from', message FROM knocks WHERE session=? ORDER BY id LIMIT 30")
			.all(session)
			.map((row) => ({
				id: String(row.id),
				from: String(row.from),
				requester: row.caller as CallerKey,
				message: String(row.message),
			}));
	}

	/** Accept only this room's pending person request; cannot grant native access or move a worker inside. */
	invite(session: SessionId, request: string): void {
		this.#write(() => {
			const row = this.#db.prepare("SELECT caller FROM knocks WHERE session=? AND id=?").get(session, request);
			if (typeof row?.caller !== "string") throw invalid("args", "No such pending request");
			if (row.caller.startsWith("worker:"))
				throw invalid(
					"args",
					"An outside worker cannot receive this session’s protected transcript in its own session",
				);
			this.#db.prepare("INSERT OR IGNORE INTO participants VALUES (?,?)").run(session, row.caller);
			this.#db.prepare("DELETE FROM knocks WHERE session=? AND id=?").run(session, request);
		});
	}

	/** Participants can clear unwanted knocks without granting access to the sender. */
	dismiss(session: SessionId, request: string): void {
		this.#db.prepare("DELETE FROM knocks WHERE session=? AND id=?").run(session, request);
	}

	/** Release our own SQLite connection at the end of the facet's lifetime. */
	close(): void {
		this.#db.close();
	}

	/** Keep membership and the corresponding request in one commit or not at all. */
	#write(write: () => void): void {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			write();
			this.#db.exec("COMMIT");
		} catch (error) {
			if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
			throw error;
		}
	}
}
