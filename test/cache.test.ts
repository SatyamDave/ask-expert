import { describe, it, expect } from "vitest";
import { CosineSimilarity, AnswerCache, tokenize } from "../src/cache.js";
import { Router } from "../src/router.js";
import { FakeChannel, memStore, testConfig, until } from "./helpers.js";
import type { Similarity } from "../src/types.js";

const sim = new CosineSimilarity();

describe("similarity", () => {
  it("tokenizes and drops stopwords", () => {
    expect(tokenize("Is this migration safe to run?")).toEqual(["migration", "safe", "run"]);
  });
  it("scores near duplicates high and unrelated text low", () => {
    expect(sim.score("Is this migration safe to run on prod?", "is this migration safe to run in prod")).toBeGreaterThan(0.9);
    expect(sim.score("Is this migration safe to run on prod?", "Should we use Redis or Postgres for the job queue?")).toBeLessThan(0.2);
  });
});

async function answered(router: Router, ch: FakeChannel, input: Parameters<Router["submit"]>[0], text: string) {
  const r = router.submit(input);
  await until(() => ch.open.some((o) => o.request.id === r.request_id));
  ch.answer("owner", text);
  return router.waitFor(r.request_id, 1000);
}

function setup(simImpl?: Similarity) {
  const ch = new FakeChannel();
  const store = memStore();
  const router = new Router({ config: testConfig({ teammates: [] }), store, channels: [ch], similarity: simImpl, log: () => {} });
  return { ch, store, router };
}

describe("answer cache", () => {
  const base = { question: "Is it safe to add a NOT NULL column with a default to the users table?", context: "Postgres 15, 40M rows", urgency: "normal" as const, category: "database" };

  it("returns a cached answer for a near-duplicate question, flagged as cached", async () => {
    const { ch, router, store } = setup();
    const first = await answered(router, ch, base, "Yes on PG 11+, it is metadata only.");
    const again = router.submit({ ...base, question: "Is it safe to add a NOT NULL column with default to the users table" });
    expect(again).toMatchObject({ status: "answered", cached: true, cached_from: first!.request_id, answer: "Yes on PG 11+, it is metadata only.", channel: "cache" });
    expect(again.cache_similarity).toBeGreaterThan(0.8);
    expect(ch.delivered.length).toBe(1); // no human was pinged the second time
    expect(store.getRequest(again.request_id)!.cached).toBe(1);
  });

  it("does not reuse answers across categories, option sets, or very different questions", async () => {
    const { ch, router } = setup();
    await answered(router, ch, base, "Yes.");
    expect(router.submit({ ...base, category: "security" }).status).toBe("pending");
    expect(router.submit({ ...base, options: ["yes", "no"] }).status).toBe("pending");
    expect(router.submit({ ...base, question: "Can we drop the legacy sessions table?" }).status).toBe("pending");
    router.shutdown();
  });

  it("weights context so the same question about different code is not a hit", async () => {
    const { ch, router } = setup();
    const q = { question: "Is this migration safe?", urgency: "normal" as const, category: "database" };
    await answered(router, ch, { ...q, context: "ALTER TABLE orders ADD COLUMN note text NULL" }, "Yes");
    const r = router.submit({ ...q, context: "DROP TABLE customers CASCADE; DELETE FROM invoices" });
    expect(r.status).toBe("pending");
    router.shutdown();
  });

  it("respects allow_cache=false", async () => {
    const { ch, router } = setup();
    await answered(router, ch, base, "Yes.");
    expect(router.submit({ ...base, allowCache: false }).status).toBe("pending");
    router.shutdown();
  });

  it("accepts a pluggable similarity", async () => {
    const exact: Similarity = { name: "exact", score: (a, b) => (a === b ? 1 : 0) };
    const { ch, router } = setup(exact);
    await answered(router, ch, base, "Yes.");
    expect(router.submit({ ...base, question: base.question + " " }).status).toBe("pending");
    expect(router.submit(base).cached).toBe(true);
    router.shutdown();
  });

  it("ignores entries older than max_age_days", async () => {
    const store = memStore();
    const cache = new AnswerCache(store, sim, { threshold: 0.8, maxAgeDays: 1 });
    store.insertRequest({ ...base, id: "old", createdAt: Date.now() - 3 * 86_400_000 });
    store.updateRequest("old", { status: "answered", answer: "stale" });
    expect(cache.lookup(base.question, base.context, base.category)).toBeUndefined();
  });
});
