import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AskRequest, Channel, Urgency } from "../src/types.js";
import { EXPERT_PAYOUT_SHARE, getPlan, PLANS } from "./plans.js";
import { StripeTestClient, verifyWebhook } from "./stripe.js";

/**
 * Hosted expert tier, reference implementation. Not deployed.
 * Accounts buy review credits (Stripe test mode). Each question that reaches
 * the hosted tier reserves one credit, goes to the expert pool (a Telegram
 * group to start), and is refunded if nobody answers in time or it is cancelled.
 */

export type HostedStatus = "queued" | "answered" | "refunded" | "cancelled";

export interface HostedRow {
  id: string;
  account_id: string;
  client_request_id: string | null;
  question: string;
  context: string | null;
  category: string;
  urgency: string;
  options_json: string | null;
  status: HostedStatus;
  answer: string | null;
  expert: string | null;
  note: string | null;
  created_at: number;
  answered_at: number | null;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ServiceOptions {
  dbPath: string;
  /** Where questions go. Telegram group of vetted experts to start. */
  expertChannel: Channel;
  expertAddress: string;
  stripe?: StripeTestClient;
  webhookSecret?: string;
  /** Refund if no expert answers within this many ms. */
  answerTimeoutMs?: number;
  publicUrl?: string;
  log?: (m: string) => void;
}

const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");

export class HostedService {
  readonly db: DatabaseSync;
  private inflight = new Map<string, AbortController>();
  private log: (m: string) => void;

  constructor(private o: ServiceOptions) {
    if (o.dbPath !== ":memory:") mkdirSync(dirname(o.dbPath), { recursive: true });
    this.db = new DatabaseSync(o.dbPath);
    this.log = o.log ?? ((m) => process.stderr.write(`[hosted] ${m}\n`));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL, api_key_hash TEXT NOT NULL UNIQUE, credits INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hosted_requests (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, client_request_id TEXT, question TEXT NOT NULL, context TEXT,
        category TEXT NOT NULL, urgency TEXT NOT NULL, options_json TEXT, status TEXT NOT NULL, answer TEXT, expert TEXT, note TEXT, created_at INTEGER NOT NULL, answered_at INTEGER);
      CREATE TABLE IF NOT EXISTS payments (event_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL, credits INTEGER NOT NULL, amount_cents INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS payouts (request_id TEXT PRIMARY KEY, expert TEXT NOT NULL, amount_cents INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    `);
  }

  close(): void {
    for (const c of this.inflight.values()) c.abort();
    this.db.close();
  }

  createAccount(email: string, credits = 0): { id: string; apiKey: string } {
    const id = "acct_" + randomBytes(6).toString("hex");
    const apiKey = "aek_" + randomBytes(24).toString("hex");
    this.db.prepare("INSERT INTO accounts (id, email, api_key_hash, credits, created_at) VALUES (?, ?, ?, ?, ?)").run(id, email, hashKey(apiKey), credits, Date.now());
    return { id, apiKey };
  }

  authenticate(header: string | undefined): string {
    const key = header?.replace(/^Bearer\s+/i, "");
    if (!key) throw new HttpError(401, "missing API key");
    const row = this.db.prepare("SELECT id FROM accounts WHERE api_key_hash = ?").get(hashKey(key)) as { id: string } | undefined;
    if (!row) throw new HttpError(401, "bad API key");
    return row.id;
  }

  credits(accountId: string): number {
    return (this.db.prepare("SELECT credits FROM accounts WHERE id = ?").get(accountId) as { credits: number }).credits;
  }

  private addCredits(accountId: string, n: number): void {
    this.db.prepare("UPDATE accounts SET credits = credits + ? WHERE id = ?").run(n, accountId);
  }

  get(accountId: string, id: string): HostedRow {
    const row = this.db.prepare("SELECT * FROM hosted_requests WHERE id = ? AND account_id = ?").get(id, accountId) as HostedRow | undefined;
    if (!row) throw new HttpError(404, "no such request");
    return row;
  }

  submit(accountId: string, body: { question?: string; context?: string; category?: string; urgency?: string; options?: string[]; client_request_id?: string }): HostedRow {
    if (!body.question || body.question.length < 3) throw new HttpError(400, "question is required");
    // Reserve a credit atomically.
    const res = this.db.prepare("UPDATE accounts SET credits = credits - 1 WHERE id = ? AND credits > 0").run(accountId);
    if (Number(res.changes) === 0) throw new HttpError(402, "no review credits left");
    const id = "hr_" + randomBytes(6).toString("hex");
    this.db
      .prepare(`INSERT INTO hosted_requests (id, account_id, client_request_id, question, context, category, urgency, options_json, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`)
      .run(id, accountId, body.client_request_id ?? null, body.question, body.context ?? null, body.category ?? "database", body.urgency ?? "normal",
        body.options ? JSON.stringify(body.options) : null, Date.now());
    this.dispatch(id);
    return this.get(accountId, id);
  }

  private dispatch(id: string): void {
    const row = this.db.prepare("SELECT * FROM hosted_requests WHERE id = ?").get(id) as unknown as HostedRow;
    const ctrl = new AbortController();
    this.inflight.set(id, ctrl);
    const timer = setTimeout(() => this.refund(id, "refunded", "No expert answered in time. Credit refunded."), this.o.answerTimeoutMs ?? 2 * 3600_000);
    const req: AskRequest = {
      id, question: row.question, context: row.context ?? undefined, category: row.category, urgency: row.urgency as Urgency,
      options: row.options_json ? JSON.parse(row.options_json) : undefined, createdAt: row.created_at,
    };
    this.o.expertChannel
      .deliver({ role: "expert", name: "expert pool", via: this.o.expertChannel.name, address: this.o.expertAddress }, req, ctrl.signal, "Paid review. First good answer wins.")
      .then(
        (reply) => {
          clearTimeout(timer);
          this.inflight.delete(id);
          const cur = this.db.prepare("SELECT status FROM hosted_requests WHERE id = ?").get(id) as { status: string };
          if (cur.status !== "queued") return;
          const expert = reply.responder ?? "expert";
          this.db.prepare("UPDATE hosted_requests SET status='answered', answer=?, expert=?, answered_at=? WHERE id=?").run(reply.text, expert, Date.now(), id);
          const unit = Math.round(getPlan("review-1").priceCents * EXPERT_PAYOUT_SHARE);
          this.db.prepare("INSERT OR IGNORE INTO payouts (request_id, expert, amount_cents, created_at) VALUES (?, ?, ?, ?)").run(id, expert, unit, Date.now());
          this.log(`${id} answered by ${expert}`);
        },
        (err: unknown) => {
          clearTimeout(timer);
          if (!ctrl.signal.aborted) this.refund(id, "refunded", `Could not reach experts: ${err instanceof Error ? err.message : String(err)}`);
        },
      );
  }

  private refund(id: string, status: "refunded" | "cancelled", note: string): void {
    const row = this.db.prepare("SELECT account_id, status FROM hosted_requests WHERE id = ?").get(id) as { account_id: string; status: string } | undefined;
    if (!row || row.status !== "queued") return;
    this.db.prepare("UPDATE hosted_requests SET status=?, note=? WHERE id=?").run(status, note, id);
    this.addCredits(row.account_id, 1);
    this.inflight.get(id)?.abort();
    this.inflight.delete(id);
  }

  cancel(accountId: string, id: string): HostedRow {
    this.get(accountId, id);
    this.refund(id, "cancelled", "Cancelled by the client. Credit refunded.");
    return this.get(accountId, id);
  }

  async checkout(accountId: string, planId: string): Promise<{ url: string }> {
    if (!this.o.stripe) throw new HttpError(503, "billing is not switched on");
    const plan = PLANS.find((p) => p.id === planId);
    if (!plan) throw new HttpError(400, "unknown plan");
    const base = this.o.publicUrl ?? "http://localhost:8787";
    const s = await this.o.stripe.createCheckoutSession(plan, accountId, `${base}/billing/success`, `${base}/pricing`);
    return { url: s.url };
  }

  /** Stripe webhook: credits an account when a checkout completes or a subscription renews. Idempotent. */
  webhook(rawBody: string, signature: string | undefined): { credited: number } {
    if (!this.o.webhookSecret || !verifyWebhook(rawBody, signature, this.o.webhookSecret)) throw new HttpError(400, "bad signature");
    const evt = JSON.parse(rawBody) as {
      id: string;
      type: string;
      livemode?: boolean;
      data: { object: { metadata?: Record<string, string>; amount_total?: number; amount_paid?: number; subscription_details?: { metadata?: Record<string, string> } } };
    };
    if (evt.livemode) throw new HttpError(400, "live events are not accepted by this build");
    const obj = evt.data.object;
    const meta = evt.type === "invoice.paid" ? obj.subscription_details?.metadata : obj.metadata;
    if (!["checkout.session.completed", "invoice.paid"].includes(evt.type) || !meta?.plan || !meta.account) return { credited: 0 };
    // First subscription invoice is covered by checkout.session.completed.
    if (evt.type === "invoice.paid" && (obj as { billing_reason?: string }).billing_reason === "subscription_create") return { credited: 0 };
    const plan = getPlan(meta.plan);
    const ins = this.db
      .prepare("INSERT OR IGNORE INTO payments (event_id, account_id, plan, credits, amount_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(evt.id, meta.account, plan.id, plan.credits, obj.amount_total ?? obj.amount_paid ?? plan.priceCents, Date.now());
    if (Number(ins.changes) === 0) return { credited: 0 };
    this.addCredits(meta.account, plan.credits);
    return { credited: plan.credits };
  }

  /** What each expert is owed (accrued, unpaid). Payouts are manual until Stripe Connect is set up. */
  owed(): Array<{ expert: string; amount_cents: number; reviews: number }> {
    return this.db
      .prepare("SELECT expert, SUM(amount_cents) AS amount_cents, COUNT(*) AS reviews FROM payouts WHERE paid = 0 GROUP BY expert ORDER BY amount_cents DESC")
      .all() as Array<{ expert: string; amount_cents: number; reviews: number }>;
  }
}
