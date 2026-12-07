import { describe, it, expect, afterEach } from "vitest";
import { Router } from "../src/router.js";
import { StubExpertProvider } from "../src/providers/stub.js";
import { FakeChannel, memStore, testConfig, until, sleep } from "./helpers.js";
import type { Store } from "../src/store.js";

let routers: Router[] = [];
afterEach(() => {
  routers.forEach((r) => r.shutdown());
  routers = [];
});

function setup(over: Record<string, unknown> = {}, opts: { stub?: StubExpertProvider } = {}) {
  const ch = new FakeChannel();
  const store: Store = memStore();
  const config = testConfig({ cache: { enabled: false }, ...over });
  const router = new Router({ config, store, channels: [ch], providers: opts.stub ? [opts.stub] : [], log: () => {} });
  routers.push(router);
  return { ch, store, router };
}

const Q = { question: "Is this migration safe to run on prod?", context: "ALTER TABLE users ADD COLUMN x int", urgency: "normal" as const, category: "database" };

describe("routing", () => {
  it("asks the owner first and returns their answer", async () => {
    const { ch, router } = setup();
    const r = router.submit(Q);
    expect(r.status).toBe("pending");
    await until(() => ch.asked().length === 1);
    expect(ch.asked()).toEqual(["owner"]);
    ch.answer("owner", "Yes, it is additive.");
    const a = await router.waitFor(r.request_id, 1000);
    expect(a).toMatchObject({ status: "answered", answer: "Yes, it is additive.", answered_by: "owner", answered_by_role: "owner", went_past_owner: false, escalation_level: 0 });
    expect(a!.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("returns the chosen option when the human taps one", async () => {
    const { ch, router } = setup();
    const r = router.submit({ ...Q, question: "Design A or B?", category: "architecture", options: ["A: queue", "B: cron"] });
    await until(() => ch.asked().length === 1);
    ch.answer("owner", "B: cron", 1);
    const a = await router.waitFor(r.request_id, 1000);
    expect(a).toMatchObject({ status: "answered", selected_option: "B: cron" });
  });

  it("applies teammate category filters", async () => {
    const { ch, router } = setup();
    router.submit({ ...Q, category: "frontend" });
    await sleep(300);
    expect(ch.asked()).toEqual(["owner", "alice"]); // bob only takes database questions
  });
});

describe("timeout escalation", () => {
  it("escalates to the next teammate when the owner is silent", async () => {
    const { ch, router, store } = setup();
    const r = router.submit(Q);
    await until(() => ch.asked().includes("alice"), 1000);
    const alice = ch.delivered.find((d) => d.name === "alice")!;
    expect(alice.note).toMatch(/No answer from owner/);
    ch.answer("alice", "Safe, go ahead.");
    const a = await router.waitFor(r.request_id, 1000);
    expect(a).toMatchObject({ answered_by: "alice", answered_by_role: "teammate", went_past_owner: true, escalation_level: 1 });
    // owner's open question was closed and told who answered
    expect(ch.open.find((o) => o.step.name === "owner")!.aborted).toBe(true);
    await until(() => ch.resolvedCalls.length >= 2);
    expect(ch.resolvedCalls.find((c) => c.name === "owner")!.outcome).toMatchObject({ bySelf: false, answeredBy: "alice" });
    const attempts = store.attempts(r.request_id);
    expect(attempts.map((x) => [x.name, x.outcome])).toEqual([
      ["owner", "timeout_escalated"],
      ["alice", "answered"],
    ]);
  });

  it("higher urgency escalates faster", async () => {
    const { ch, router } = setup();
    const t0 = Date.now();
    router.submit({ ...Q, urgency: "critical" });
    await until(() => ch.asked().includes("alice"), 1000);
    expect(Date.now() - t0).toBeLessThan(80);
  });

  it("lets an earlier person still answer after escalation (first reply wins)", async () => {
    const { ch, router } = setup();
    const r = router.submit(Q);
    await until(() => ch.asked().includes("alice"), 1000);
    ch.answer("owner", "Late but yes.");
    const a = await router.waitFor(r.request_id, 1000);
    expect(a).toMatchObject({ answered_by: "owner", went_past_owner: true });
    expect(ch.open.find((o) => o.step.name === "alice")!.aborted).toBe(true);
  });

  it("falls through to the expert provider (stub)", async () => {
    const { ch, router } = setup({ experts: { enabled: true, provider: "stub" } }, { stub: new StubExpertProvider({ answer: "Take a backup first." }) });
    const r = router.submit(Q);
    const a = await router.waitFor(r.request_id, 1500);
    expect(ch.asked()).toEqual(["owner", "alice", "bob"]);
    expect(a).toMatchObject({ status: "answered", answered_by_role: "expert", answer: "[stub expert] Take a backup first.", escalation_level: 3 });
  });

  it("expires when nobody answers before the request timeout", async () => {
    const { router } = setup();
    const r = router.submit(Q);
    const a = await router.waitFor(r.request_id, 2000);
    expect(a).toMatchObject({ status: "expired", went_past_owner: true });
    expect(a!.note).toMatch(/request timeout/);
  });

  it("skips an unreachable person immediately", async () => {
    const { ch, router } = setup();
    ch.failFor.add("owner");
    const t0 = Date.now();
    router.submit(Q);
    await until(() => ch.asked().includes("alice"), 1000);
    expect(Date.now() - t0).toBeLessThan(60);
  });

  it("expires right away when no channel in the chain works", async () => {
    const { router } = setup({ owner: { name: "owner", channel: "nope" }, teammates: [] });
    const r = router.submit(Q);
    await until(() => router.get(r.request_id)!.status !== "pending", 500);
    expect(router.get(r.request_id)!.status).toBe("expired");
  });
});

describe("async vs blocking", () => {
  it("waitFor returns pending when its own wait ends first", async () => {
    const { router } = setup({ escalation: { step_timeout_seconds: { low: 5, normal: 5, high: 5, critical: 5 }, request_timeout_seconds: 10 } });
    const r = router.submit(Q);
    const t0 = Date.now();
    const a = await router.waitFor(r.request_id, 50);
    expect(a!.status).toBe("pending");
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("cancel closes the request and notifies humans", async () => {
    const { ch, router } = setup();
    const r = router.submit(Q);
    await until(() => ch.asked().length === 1);
    expect(router.cancel(r.request_id)!.status).toBe("cancelled");
    await until(() => ch.resolvedCalls.length === 1);
    expect(ch.resolvedCalls[0].outcome.status).toBe("cancelled");
  });
});
