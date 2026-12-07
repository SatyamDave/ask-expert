import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
/**
 * Local SQLite log. Uses the built-in node:sqlite module, so there are no
 * native dependencies to compile.
 */
export class Store {
    db;
    constructor(path) {
        if (path !== ":memory:")
            mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
        this.migrate();
    }
    migrate() {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        question TEXT NOT NULL,
        context TEXT,
        urgency TEXT NOT NULL,
        category TEXT NOT NULL,
        options_json TEXT,
        status TEXT NOT NULL,
        answer TEXT,
        selected_option TEXT,
        answered_by TEXT,
        answered_by_role TEXT,
        channel TEXT,
        answered_at INTEGER,
        latency_ms INTEGER,
        escalation_level INTEGER,
        went_past_owner INTEGER NOT NULL DEFAULT 0,
        cached INTEGER NOT NULL DEFAULT 0,
        cached_from TEXT,
        cache_similarity REAL,
        note TEXT,
        ladder_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
      CREATE TABLE IF NOT EXISTS attempts (
        request_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        via TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        outcome TEXT,
        ended_at INTEGER,
        PRIMARY KEY (request_id, step_index)
      );
      CREATE TABLE IF NOT EXISTS cli_outbox (
        request_id TEXT NOT NULL,
        target TEXT NOT NULL,
        escalation_note TEXT,
        created_at INTEGER NOT NULL,
        open INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (request_id, target)
      );
      CREATE TABLE IF NOT EXISTS cli_inbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        target TEXT,
        text TEXT NOT NULL,
        option_index INTEGER,
        responder TEXT,
        created_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      );
    `);
        this.addMissingColumns();
    }
    /** Columns added after v0.1. Older databases get them on open. */
    addMissingColumns() {
        const cols = this.db.prepare("PRAGMA table_info(requests)").all().map((c) => c.name);
        if (!cols.includes("ladder_json"))
            this.db.exec("ALTER TABLE requests ADD COLUMN ladder_json TEXT");
    }
    close() {
        this.db.close();
    }
    insertRequest(r) {
        this.db
            .prepare(`INSERT INTO requests (id, created_at, question, context, urgency, category, options_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`)
            .run(r.id, r.createdAt, r.question, r.context ?? null, r.urgency, r.category, r.options ? JSON.stringify(r.options) : null);
    }
    getRequest(id) {
        return this.db.prepare("SELECT * FROM requests WHERE id = ?").get(id);
    }
    updateRequest(id, fields) {
        const keys = Object.keys(fields);
        if (keys.length === 0)
            return;
        const sql = `UPDATE requests SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`;
        const values = keys.map((k) => {
            const v = fields[k];
            return typeof v === "boolean" ? (v ? 1 : 0) : v;
        });
        this.db.prepare(sql).run(...values, id);
    }
    /** Answered, non cached entries usable as cache sources. Model answers only when asked for. */
    answeredForCache(sinceMs, includeModel = false) {
        return this.db
            .prepare(`SELECT * FROM requests WHERE status = 'answered' AND cached = 0 AND answer IS NOT NULL AND created_at >= ?
         ${includeModel ? "" : "AND COALESCE(answered_by_role, '') != 'model'"}
         ORDER BY created_at DESC LIMIT 5000`)
            .all(sinceMs);
    }
    /** Requests still pending from a previous process are marked expired. */
    expireOrphans(note) {
        const res = this.db
            .prepare("UPDATE requests SET status = 'expired', note = ? WHERE status = 'pending'")
            .run(note);
        this.db.prepare("UPDATE cli_outbox SET open = 0").run();
        return Number(res.changes);
    }
    recordAttempt(requestId, stepIndex, role, name, via) {
        this.db
            .prepare(`INSERT OR REPLACE INTO attempts (request_id, step_index, role, name, via, started_at) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(requestId, stepIndex, role, name, via, Date.now());
    }
    endAttempt(requestId, stepIndex, outcome) {
        this.db
            .prepare(`UPDATE attempts SET outcome = ?, ended_at = ? WHERE request_id = ? AND step_index = ? AND outcome IS NULL`)
            .run(outcome, Date.now(), requestId, stepIndex);
    }
    attempts(requestId) {
        return this.db
            .prepare("SELECT step_index, role, name, via, outcome FROM attempts WHERE request_id = ? ORDER BY step_index")
            .all(requestId);
    }
    recentRequests(limit = 20) {
        return this.db.prepare("SELECT * FROM requests ORDER BY created_at DESC LIMIT ?").all(limit);
    }
    // CLI channel plumbing. The server and the `ask-expert answer` command share this file.
    cliOpen(requestId, target, note) {
        this.db
            .prepare(`INSERT OR REPLACE INTO cli_outbox (request_id, target, escalation_note, created_at, open) VALUES (?, ?, ?, ?, 1)`)
            .run(requestId, target, note ?? null, Date.now());
    }
    cliClose(requestId, target) {
        if (target)
            this.db.prepare("UPDATE cli_outbox SET open = 0 WHERE request_id = ? AND target = ?").run(requestId, target);
        else
            this.db.prepare("UPDATE cli_outbox SET open = 0 WHERE request_id = ?").run(requestId);
    }
    cliPending() {
        return this.db
            .prepare(`SELECT o.request_id, o.target, r.question, r.context, r.urgency, r.category, r.options_json, o.escalation_note, o.created_at
         FROM cli_outbox o JOIN requests r ON r.id = o.request_id
         WHERE o.open = 1 AND r.status = 'pending' ORDER BY o.created_at`)
            .all();
    }
    cliPostAnswer(requestId, text, opts = {}) {
        this.db
            .prepare(`INSERT INTO cli_inbox (request_id, target, text, option_index, responder, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(requestId, opts.target ?? null, text, opts.optionIndex ?? null, opts.responder ?? null, Date.now());
    }
    /** Take the oldest unconsumed answer for this request and target (or any target). */
    cliTakeAnswer(requestId, target) {
        const row = this.db
            .prepare(`SELECT seq, text, option_index, responder FROM cli_inbox
         WHERE request_id = ? AND consumed = 0 AND (target IS NULL OR target = ?) ORDER BY seq LIMIT 1`)
            .get(requestId, target);
        if (!row)
            return undefined;
        const res = this.db.prepare("UPDATE cli_inbox SET consumed = 1 WHERE seq = ? AND consumed = 0").run(row.seq);
        if (Number(res.changes) === 0)
            return undefined;
        return { text: row.text, option_index: row.option_index, responder: row.responder };
    }
    stats() {
        const total = this.db.prepare("SELECT COUNT(*) AS n FROM requests").get().n;
        const byStatus = Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) AS n FROM requests GROUP BY status").all().map((r) => [r.status, r.n]));
        const byRole = Object.fromEntries(this.db
            .prepare("SELECT COALESCE(answered_by_role, 'none') AS role, COUNT(*) AS n FROM requests WHERE status='answered' AND cached=0 GROUP BY role")
            .all().map((r) => [r.role, r.n]));
        const cats = this.db
            .prepare(`SELECT category, COUNT(*) AS n,
           SUM(CASE WHEN status='answered' THEN 1 ELSE 0 END) AS answered,
           SUM(went_past_owner) AS past_owner,
           SUM(cached) AS cached
         FROM requests GROUP BY category ORDER BY n DESC`)
            .all();
        const byCategory = cats.map((c) => {
            const lats = this.db
                .prepare("SELECT latency_ms FROM requests WHERE category = ? AND status='answered' AND cached=0 AND latency_ms IS NOT NULL ORDER BY latency_ms")
                .all(c.category).map((r) => r.latency_ms);
            const median = lats.length ? lats[Math.floor((lats.length - 1) / 2)] : null;
            return { ...c, median_latency_ms: median };
        });
        return { total, byStatus, byCategory, byRole };
    }
}
//# sourceMappingURL=store.js.map