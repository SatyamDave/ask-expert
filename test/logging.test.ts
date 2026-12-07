import { describe, it, expect } from "vitest";
import { Router } from "../src/router.js";
import { LocalTelemetry, NoopTelemetry, telemetryPreview, anonymize } from "../src/telemetry.js";
import { FakeChannel, memStore, testConfig, until } from "./helpers.js";
import { parseConfig, buildChain, parseConfigText } from "../src/config.js";

describe("request log", () => {
  it("records category, urgency, who answered, latency and past-owner", async () => {
    const ch = new FakeChannel();
    const store = memStore();
    const router = new Router({ config: testConfig({ cache: { enabled: false } }), store, channels: [ch], log: () => {} });
    const a = router.submit({ question: "Ship the auth refactor?", urgency: "high", category: "security" });
    await until(() => ch.asked().includes("alice"));
    ch.answer("alice", "Not before the pen test.");
    await router.waitFor(a.request_id, 1000);
    const b = router.submit({ question: "Rename the env var?", urgency: "low", category: "deploy" });
    await until(() => ch.open.some((o) => o.request.id === b.request_id));
    ch.answer("owner", "Sure.");
    await router.waitFor(b.request_id, 1000);

    const row = store.getRequest(a.request_id)!;
    expect(row).toMatchObject({ category: "security", urgency: "high", status: "answered", answered_by: "alice", answered_by_role: "teammate", went_past_owner: 1 });
    expect(row.latency_ms).toBeGreaterThan(0);

    const s = store.stats();
    expect(s.total).toBe(2);
    expect(s.byRole).toEqual({ owner: 1, teammate: 1 });
    expect(s.byCategory.find((c) => c.category === "security")).toMatchObject({ n: 1, answered: 1, past_owner: 1 });
  });
});

describe("telemetry", () => {
  it("is off by default", () => {
    const c = parseConfig({ owner: { name: "me", channel: "cli" } });
    expect(c.telemetry.enabled).toBe(false);
  });

  it("only keeps anonymous category-level fields", async () => {
    const ch = new FakeChannel();
    const store = memStore();
    const t = new LocalTelemetry();
    const router = new Router({ config: testConfig({ teammates: [] }), store, channels: [ch], telemetry: t, log: () => {} });
    const r = router.submit({ question: "Secret question about acme corp", context: "api key sk-123", urgency: "normal", category: "Security" });
    await until(() => ch.asked().length === 1);
    ch.answer("owner", "secret answer");
    await router.waitFor(r.request_id, 1000);
    expect(t.events).toHaveLength(1);
    const blob = JSON.stringify(t.events);
    expect(blob).not.toMatch(/acme|sk-123|secret/);
    expect(Object.keys(t.events[0]).sort()).toEqual(["answered_by_role", "cached", "category", "latency_bucket", "status", "urgency", "went_past_owner"]);
    expect(telemetryPreview(store)[0]).toMatchObject({ category: "Security", n: 1 });
    expect(anonymize({ category: "X", urgency: "low", status: "answered", went_past_owner: false, cached: false, latency_ms: 120_000 }).latency_bucket).toBe("1-10m");
    expect(new NoopTelemetry().enabled).toBe(false);
  });
});

describe("config", () => {
  it("parses YAML, expands env vars and builds the chain", () => {
    process.env.TEST_CHAT = "4242";
    const c = parseConfigText(`
owner: { name: Me, channel: telegram, address: "\${TEST_CHAT}" }
teammates:
  - { name: Priya, channel: telegram, address: 1, categories: [database] }
  - { name: Sam, channel: cli }
experts: { enabled: true }
`);
    expect(c.owner.address).toBe("4242");
    expect(c.escalation.step_timeout_seconds.normal).toBe(600);
    expect(buildChain(c, "database").map((s) => s.name)).toEqual(["Me", "Priya", "Sam", "expert:stub"]);
    expect(buildChain(c, "frontend").map((s) => s.name)).toEqual(["Me", "Sam", "expert:stub"]);
  });
});
