import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HostedService } from "../hosted/service.js";
import { handler } from "../hosted/server.js";
import { StripeTestClient, assertTestKey, checkoutParams, verifyWebhook, signWebhook } from "../hosted/stripe.js";
import { PLANS, getPlan } from "../hosted/plans.js";
import { HostedExpertProvider } from "../src/providers/hosted.js";
import { FakeChannel, until, sleep } from "./helpers.js";

const SECRET = "whsec_test";
let svcs: HostedService[] = [];
let servers: Server[] = [];
afterEach(() => {
  svcs.forEach((s) => s.close());
  servers.forEach((s) => s.close());
  svcs = [];
  servers = [];
});

function mk(over: Partial<ConstructorParameters<typeof HostedService>[0]> = {}) {
  const ch = new FakeChannel("tg");
  const svc = new HostedService({ dbPath: ":memory:", expertChannel: ch, expertAddress: "-100", webhookSecret: SECRET, log: () => {}, ...over });
  svcs.push(svc);
  return { svc, ch };
}

const evt = (id: string, account: string, plan: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id, type: "checkout.session.completed", livemode: false, data: { object: { metadata: { plan, account }, amount_total: getPlan(plan).priceCents } }, ...extra });

describe("stripe test mode", () => {
  it("refuses live or missing keys", () => {
    expect(() => assertTestKey("sk_live_abc")).toThrow(/non-test/);
    expect(() => assertTestKey(undefined)).toThrow(/not set/);
    expect(assertTestKey("sk_test_abc")).toBe("sk_test_abc");
    expect(() => new StripeTestClient({ secretKey: "sk_live_x" })).toThrow();
  });

  it("builds checkout params for one-off and subscription plans", () => {
    const one = checkoutParams(getPlan("review-5"), "acct_1", "https://s", "https://c");
    expect(one.get("mode")).toBe("payment");
    expect(one.get("line_items[0][price_data][unit_amount]")).toBe("7500");
    expect(one.get("metadata[account]")).toBe("acct_1");
    expect(one.get("line_items[0][price_data][recurring][interval]")).toBeNull();
    const team = checkoutParams(getPlan("team"), "acct_1", "https://s", "https://c");
    expect(team.get("mode")).toBe("subscription");
    expect(team.get("line_items[0][price_data][recurring][interval]")).toBe("month");
  });

  it("creates a checkout session through the REST API", async () => {
    let sent: { url: string; body: string } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent = { url, body: String(init.body) };
      return new Response(JSON.stringify({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" }));
    }) as unknown as typeof fetch;
    const s = await new StripeTestClient({ secretKey: "sk_test_x", fetchImpl }).createCheckoutSession(getPlan("review-1"), "acct_9", "https://s", "https://c");
    expect(s.url).toContain("cs_test_1");
    expect(sent!.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(sent!.body).toContain("client_reference_id=acct_9");
  });

  it("verifies webhook signatures with a time window", () => {
    const body = '{"a":1}';
    const now = 1_800_000_000;
    expect(verifyWebhook(body, signWebhook(body, SECRET, now), SECRET, now)).toBe(true);
    expect(verifyWebhook(body, signWebhook(body, "other", now), SECRET, now)).toBe(false);
    expect(verifyWebhook(body + " ", signWebhook(body, SECRET, now), SECRET, now)).toBe(false);
    expect(verifyWebhook(body, signWebhook(body, SECRET, now - 1000), SECRET, now)).toBe(false);
    expect(verifyWebhook(body, undefined, SECRET, now)).toBe(false);
  });

  it("plans are sane", () => {
    expect(PLANS.map((p) => p.id)).toEqual(["review-1", "review-5", "team"]);
    for (const p of PLANS) expect(p.priceCents).toBeGreaterThan(0);
  });
});

describe("hosted service", () => {
  it("credits an account from a signed webhook, once", () => {
    const { svc } = mk();
    const a = svc.createAccount("t@example.com");
    const raw = evt("evt_1", a.id, "review-5");
    expect(svc.webhook(raw, signWebhook(raw, SECRET))).toEqual({ credited: 5 });
    expect(svc.webhook(raw, signWebhook(raw, SECRET))).toEqual({ credited: 0 });
    expect(svc.credits(a.id)).toBe(5);
    expect(() => svc.webhook(raw, "t=1,v1=bad")).toThrow(/bad signature/);
    const live = evt("evt_2", a.id, "review-1", { livemode: true });
    expect(() => svc.webhook(live, signWebhook(live, SECRET))).toThrow(/live events/);
  });

  it("charges a credit, routes to experts, records the payout", async () => {
    const { svc, ch } = mk();
    const a = svc.createAccount("t@example.com", 1);
    const r = svc.submit(a.id, { question: "Safe to drop the legacy_orders table?", context: "12M rows" });
    expect(r.status).toBe("queued");
    expect(svc.credits(a.id)).toBe(0);
    await until(() => ch.open.length === 1);
    expect(ch.delivered[0].note).toMatch(/Paid review/);
    ch.open[0].resolve({ text: "Rename it first, drop next week.", responder: "Dana" });
    await until(() => svc.get(a.id, r.id).status === "answered");
    expect(svc.get(a.id, r.id)).toMatchObject({ answer: "Rename it first, drop next week.", expert: "Dana" });
    expect(svc.owed()).toEqual([{ expert: "Dana", amount_cents: Math.round(1900 * 0.6), reviews: 1 }]);
  });

  it("returns 402 with no credits", () => {
    const { svc } = mk();
    const a = svc.createAccount("t@example.com");
    expect(() => svc.submit(a.id, { question: "anything here" })).toThrow(/no review credits/);
  });

  it("refunds on cancel and on timeout", async () => {
    const { svc } = mk({ answerTimeoutMs: 50 });
    const a = svc.createAccount("t@example.com", 2);
    const r1 = svc.submit(a.id, { question: "question one" });
    expect(svc.cancel(a.id, r1.id).status).toBe("cancelled");
    const r2 = svc.submit(a.id, { question: "question two" });
    await sleep(120);
    expect(svc.get(a.id, r2.id)).toMatchObject({ status: "refunded" });
    expect(svc.credits(a.id)).toBe(2);
  });

  it("isolates accounts", () => {
    const { svc } = mk();
    const a = svc.createAccount("a@example.com", 1);
    const b = svc.createAccount("b@example.com", 1);
    const r = svc.submit(a.id, { question: "mine only" });
    expect(() => svc.get(b.id, r.id)).toThrow(/no such request/);
  });
});

describe("hosted HTTP + client provider end to end", () => {
  it("the ask-expert hosted provider gets an expert answer through the API", async () => {
    const { svc, ch } = mk();
    const a = svc.createAccount("t@example.com", 1);
    const server = createServer(handler(svc));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    expect((await fetch(`${base}/v1/account`)).status).toBe(401);
    expect(await (await fetch(`${base}/v1/account`, { headers: { authorization: `Bearer ${a.apiKey}` } })).json()).toMatchObject({ credits: 1 });
    expect((await fetch(`${base}/pricing`)).headers.get("content-type")).toContain("text/html");

    const provider = new HostedExpertProvider({ apiKey: a.apiKey, baseUrl: base, pollMs: 10 });
    const ctrl = new AbortController();
    const p = provider.ask({ id: "ae_1", question: "Is this rename safe?", urgency: "high", category: "database", createdAt: Date.now() }, ctrl.signal);
    await until(() => ch.open.length === 1);
    ch.open[0].resolve({ text: "Use expand/contract.", responder: "Dana" });
    expect(await p).toMatchObject({ text: "Use expand/contract.", responder: "Dana" });

    // Out of credits now: the provider surfaces a clear error.
    await expect(provider.ask({ id: "ae_2", question: "again?", urgency: "normal", category: "database", createdAt: Date.now() }, ctrl.signal)).rejects.toThrow(/no review credits/);
    const checkout = await fetch(`${base}/v1/checkout`, { method: "POST", headers: { authorization: `Bearer ${a.apiKey}` }, body: '{"plan":"review-1"}' });
    expect(checkout.status).toBe(503); // billing off without a Stripe test key
  });
});
