import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ACTIVE_COMMAND_STATES = new Set(["running", "waiting_approval"]);
const TERMINAL_COMMAND_STATES = new Set(["completed", "failed", "cancelled", "denied"]);

function sessionFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    cellId: row.cell_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function eventFromRow(row) {
  const data = JSON.parse(row.data_json || "{}");
  return Object.freeze({
    ...data,
    id: row.id,
    sessionId: row.session_id,
    sequence: row.sequence,
    type: row.type,
    at: row.at,
  });
}

function parseEventData(row) {
  if (!row) return null;
  try {
    return JSON.parse(row.data_json || "{}");
  } catch {
    return null;
  }
}

function historyTitle(content) {
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) return "New conversation";
  return text.length > 72 ? `${text.slice(0, 72).trim()}…` : text;
}

export class RuntimeStore {
  #db;
  #subscribers = new Map();

  constructor({ filename = ":memory:" } = {}) {
    if (filename !== ":memory:") mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#migrate();
  }

  #migrate() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        cell_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user_updated
        ON sessions(user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        at TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY(session_id, sequence)
      );

      CREATE TABLE IF NOT EXISTS message_commands (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(session_id, idempotency_key)
      );

      CREATE INDEX IF NOT EXISTS idx_message_commands_active
        ON message_commands(session_id, status);
    `);
  }

  #transaction(work) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // The original error is authoritative.
      }
      throw error;
    }
  }

  #appendInTransaction(sessionId, type, data, at) {
    const row = this.#db
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events WHERE session_id = ?")
      .get(sessionId);
    const sequence = Number(row.sequence) + 1;
    const id = `${sessionId}:${sequence}`;
    this.#db
      .prepare(
        "INSERT INTO events(session_id, sequence, id, type, at, data_json) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(sessionId, sequence, id, type, at, JSON.stringify(data ?? {}));
    return Object.freeze({ ...data, id, sessionId, sequence, type, at });
  }

  #notify(events) {
    for (const event of events) {
      for (const notify of this.#subscribers.get(event.sessionId) ?? []) notify(event);
    }
  }

  #summary(session) {
    if (!session) return null;
    const firstUser = parseEventData(
      this.#db
        .prepare(
          "SELECT data_json FROM events WHERE session_id = ? AND type = 'message.user' ORDER BY sequence ASC LIMIT 1",
        )
        .get(session.id),
    );
    const lastUser = parseEventData(
      this.#db
        .prepare(
          "SELECT data_json FROM events WHERE session_id = ? AND type = 'message.user' ORDER BY sequence DESC LIMIT 1",
        )
        .get(session.id),
    );
    const lastResponse = parseEventData(
      this.#db
        .prepare(
          "SELECT data_json FROM events WHERE session_id = ? AND type = 'response.completed' ORDER BY sequence DESC LIMIT 1",
        )
        .get(session.id),
    );
    return {
      ...session,
      title: historyTitle(firstUser?.content),
      lastMessage:
        typeof lastResponse?.content === "string" && lastResponse.content.trim()
          ? lastResponse.content.trim()
          : typeof lastUser?.content === "string"
            ? lastUser.content.trim()
            : "",
      lastAt: session.updatedAt,
    };
  }

  close() {
    this.#db.close();
  }

  createSession({ id, userId, cellId = null, createdAt, updatedAt = createdAt }) {
    const emitted = [];
    this.#transaction(() => {
      this.#db
        .prepare(
          "INSERT INTO sessions(id, user_id, cell_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, userId, cellId, createdAt, updatedAt);
      emitted.push(this.#appendInTransaction(id, "session.created", { cellId }, createdAt));
    });
    this.#notify(emitted);
    return this.getSession(id);
  }

  getSession(sessionId) {
    return sessionFromRow(this.#db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId));
  }

  getSessionSummary(sessionId) {
    return this.#summary(this.getSession(sessionId));
  }

  listSessions(userId) {
    return this.#db
      .prepare("SELECT * FROM sessions WHERE user_id = ? ORDER BY updated_at DESC, id DESC")
      .all(userId)
      .map(sessionFromRow);
  }

  listSessionSummaries(userId) {
    return this.listSessions(userId).map((session) => this.#summary(session));
  }

  deleteSession({ sessionId, userId }) {
    const result = this.#transaction(() => {
      const session = this.getSession(sessionId);
      if (!session || session.userId !== userId) return { kind: "not_found" };
      const active = this.#db
        .prepare(
          "SELECT 1 AS active FROM message_commands WHERE session_id = ? AND status IN ('running', 'waiting_approval') LIMIT 1",
        )
        .get(sessionId);
      if (active) return { kind: "busy" };
      const deleted = this.#db.prepare("DELETE FROM sessions WHERE id = ? AND user_id = ?").run(sessionId, userId);
      return Number(deleted.changes) === 1 ? { kind: "deleted" } : { kind: "not_found" };
    });
    if (result.kind === "deleted") this.#subscribers.delete(sessionId);
    return result;
  }

  append(sessionId, type, data = {}) {
    const at = new Date().toISOString();
    const event = this.#transaction(() => this.#appendInTransaction(sessionId, type, data, at));
    this.#notify([event]);
    return event;
  }

  replay(sessionId, afterSequence = 0) {
    return this.#db
      .prepare(
        "SELECT * FROM events WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC",
      )
      .all(sessionId, afterSequence)
      .map(eventFromRow);
  }

  subscribe(sessionId, notify) {
    const set = this.#subscribers.get(sessionId) ?? new Set();
    set.add(notify);
    this.#subscribers.set(sessionId, set);
    return () => {
      set.delete(notify);
      if (set.size === 0) this.#subscribers.delete(sessionId);
    };
  }

  acceptMessage({
    sessionId,
    userId,
    idempotencyKey,
    requestHash,
    messageId,
    responseId,
    content,
    at = new Date().toISOString(),
  }) {
    const emitted = [];
    const outcome = this.#transaction(() => {
      const session = this.getSession(sessionId);
      if (!session || session.userId !== userId) return { kind: "not_found" };

      const existing = this.#db
        .prepare(
          "SELECT request_hash, response_id, status FROM message_commands WHERE session_id = ? AND idempotency_key = ?",
        )
        .get(sessionId, idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) return { kind: "mismatch" };
        return {
          kind: "replay",
          responseId: existing.response_id,
          status: existing.status,
        };
      }

      const active = this.#db
        .prepare(
          "SELECT response_id FROM message_commands WHERE session_id = ? AND status IN ('running', 'waiting_approval') LIMIT 1",
        )
        .get(sessionId);
      if (active) return { kind: "busy", responseId: active.response_id };

      this.#db
        .prepare(
          `INSERT INTO message_commands(
            session_id, idempotency_key, user_id, request_hash, response_id, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
        )
        .run(sessionId, idempotencyKey, userId, requestHash, responseId, at, at);
      this.#db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(at, sessionId);
      emitted.push(this.#appendInTransaction(sessionId, "message.user", { messageId, content }, at));
      emitted.push(this.#appendInTransaction(sessionId, "response.started", { responseId }, at));
      return { kind: "accepted", responseId, status: "running" };
    });
    this.#notify(emitted);
    return outcome;
  }

  setCommandState(responseId, status) {
    if (!ACTIVE_COMMAND_STATES.has(status)) throw new TypeError("command state must be active");
    const at = new Date().toISOString();
    const result = this.#db
      .prepare("UPDATE message_commands SET status = ?, updated_at = ? WHERE response_id = ?")
      .run(status, at, responseId);
    if (Number(result.changes) !== 1) throw new Error("message command not found");
  }

  finishResponse({ sessionId, responseId, status, type, data = {} }) {
    if (!TERMINAL_COMMAND_STATES.has(status)) throw new TypeError("command state must be terminal");
    const at = new Date().toISOString();
    let event;
    this.#transaction(() => {
      const result = this.#db
        .prepare(
          "UPDATE message_commands SET status = ?, updated_at = ? WHERE session_id = ? AND response_id = ? AND status IN ('running', 'waiting_approval')",
        )
        .run(status, at, sessionId, responseId);
      if (Number(result.changes) !== 1) throw new Error("message command is not active");
      this.#db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(at, sessionId);
      event = this.#appendInTransaction(sessionId, type, { ...data, responseId }, at);
    });
    this.#notify([event]);
    return event;
  }

  recoverInterruptedCommands() {
    const at = new Date().toISOString();
    const emitted = [];
    const recovered = this.#transaction(() => {
      const rows = this.#db
        .prepare(
          "SELECT session_id, response_id FROM message_commands WHERE status IN ('running', 'waiting_approval') ORDER BY created_at ASC",
        )
        .all();
      for (const row of rows) {
        this.#db
          .prepare("UPDATE message_commands SET status = 'failed', updated_at = ? WHERE response_id = ?")
          .run(at, row.response_id);
        this.#db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(at, row.session_id);
        emitted.push(
          this.#appendInTransaction(
            row.session_id,
            "response.failed",
            { responseId: row.response_id, code: "RUNTIME_RESTARTED" },
            at,
          ),
        );
      }
      return rows.length;
    });
    this.#notify(emitted);
    return recovered;
  }
}
