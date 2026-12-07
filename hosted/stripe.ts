import { createHmac, timingSafeEqual } from "node:crypto";
import type { Plan } from "./plans.js";

/**
 * Stripe, TEST MODE ONLY. Talks to the Stripe REST API with fetch, so there
 * is no SDK dependency. Refuses live keys on purpose: switching to live is a
 * deliberate code change, made after the legal go-ahead.
 */
export interface StripeOptions {
  secretKey: string;
  webhookSecret?: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}

export function assertTestKey(key: string | undefined): string {
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set (use a sk_test_ key).");
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) {
    throw new Error("Refusing a non-test Stripe key. This build only runs in Stripe test mode.");
  }
  return key;
}

export function checkoutParams(plan: Plan, accountId: string, successUrl: string, cancelUrl: string): URLSearchParams {
  const p = new URLSearchParams();
  p.set("mode", plan.mode);
  p.set("success_url", successUrl);
  p.set("cancel_url", cancelUrl);
  p.set("client_reference_id", accountId);
  p.set("metadata[plan]", plan.id);
  p.set("metadata[account]", accountId);
  p.set("line_items[0][quantity]", "1");
  p.set("line_items[0][price_data][currency]", "usd");
  p.set("line_items[0][price_data][unit_amount]", String(plan.priceCents));
  p.set("line_items[0][price_data][product_data][name]", `ask-expert ${plan.name}`);
  if (plan.mode === "subscription") p.set("line_items[0][price_data][recurring][interval]", "month");
  return p;
}

export class StripeTestClient {
  private fetchImpl: typeof fetch;
  private key: string;

  constructor(private opts: StripeOptions) {
    this.key = assertTestKey(opts.secretKey);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async createCheckoutSession(plan: Plan, accountId: string, successUrl: string, cancelUrl: string): Promise<{ id: string; url: string }> {
    const res = await this.fetchImpl(`${this.opts.apiBase ?? "https://api.stripe.com"}/v1/checkout/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.key}`, "content-type": "application/x-www-form-urlencoded" },
      body: checkoutParams(plan, accountId, successUrl, cancelUrl).toString(),
    });
    const data = (await res.json()) as { id?: string; url?: string; error?: { message?: string } };
    if (!res.ok || !data.id || !data.url) throw new Error(`Stripe: ${data.error?.message ?? `HTTP ${res.status}`}`);
    return { id: data.id, url: data.url };
  }
}

/**
 * Verify a Stripe-Signature header (t=...,v1=...) the way Stripe documents:
 * HMAC-SHA256 of `${t}.${rawBody}` with the endpoint secret, 5 minute tolerance.
 */
export function verifyWebhook(rawBody: string, header: string | undefined, secret: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  const sigs = header.split(",").filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3));
  if (!Number.isFinite(t) || sigs.length === 0 || Math.abs(nowSec - t) > toleranceSec) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return sigs.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

/** Helper for tests and local webhook replay. */
export function signWebhook(rawBody: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;
}
