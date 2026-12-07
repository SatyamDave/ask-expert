import { describe, it, expect, afterEach } from "vitest";
import {
  EscalationLadder, DEFAULT_LADDER, MockModelClient, OpenAICompatibleClient, POSTGRES_MIGRATIONS, GENERAL,
  parseTierReply, matchTriggers, createLadder, createModelClient, getPreset,
} from "../src/ladder/index.js";
import type { ChatMessage } from "../src/ladder/types.js";
import { Router } from "../src/router.js";
import { parseConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { createMcpServer } from "../src/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FakeChannel, memStore, testConfig, until } from "./helpers.js";

const isCheap = (m: string) => m === DEFAULT_LADDER.cheapModel;
type Reply = Record<string, unknown>;
function scripted(cheap: Reply, frontier: Reply) {
  return new MockModelClient((model) => (isCheap(model) ? cheap : frontier));
}
const ok = (over: Reply = {}): Reply => ({ answer: "Run it in a transaction.", confidence: 0.95, risk: "low", needs_human: false, reason: "routine", ...over });
const Q = { question: "Prisma says migration history diverged. What do I do?", context: "P3006 error on migrate dev", urgency: "normal" as const, category: "database" };

describe("parseTierReply", () => {
  it("reads plain, fenced and chatty JSON", () => {
    expect(parseTierReply('{"answer":"a"}')).toEqual({ answer: "a" });
    expect(parseTierReply('```json\n{"answer":"b"}\n```')).toEqual({ answer: "b" });
    expect(parseTierReply('Sure! {"answer":"c","confidence":0.4} hope that helps')).toMatchObject({ answer: "c" });
    expect(parseTierReply("no json here")).toBeUndefined();
  });
});

describe("triggers", () => {
  it("flags destructive migration commands", () => {
    const p = POSTGRES_MIGRATIONS.alwaysHuman;
    expect(matchTriggers(p, "should I run prisma migrate reset?")).not.toHaveLength(0);
    expect(matchTriggers(p, "npx drizzle-kit push --force")).not.toHaveLength(0);
    expect(matchTriggers(p, "ALTER TABLE users DROP COLUMN email")).not.toHaveLength(0);
    expect(matchTriggers(p, "prisma migrate diff --shadow-database-url=$DATABASE_URL")).not.toHaveLength(0);
    expect(matchTriggers(p, "alembic downgrade -1")).not.toHaveLength(0);
    expect(matchTriggers(p, "how do I add an index to a column?")).toHaveLength(0);
  });
  it("ignores invalid regexes instead of throwing", () => {
    expect(matchTriggers(["(unclosed"], "anything")).toEqual([]);
  });
});

describe("EscalationLadder", () => {
  it("stops at the cheap model when it is confident and low risk", async () => {
    const client = scripted(ok(), ok());
    const r = await new EscalationLadder(client, POSTGRES_MIGRATIONS).run(Q);
    expect(r.decision).toBe("answered");
    expect(r.answeredBy?.tier).toBe("cheap");
    expect(client.calls).toHaveLength(1);
  });

  it("goes to the frontier model when the cheap one is unsure, and shows it the draft", async () => {
    const client = scripted(ok({ confidence: 0.5 }), ok({ answer: "Use migrate resolve.", agrees_with_draft: true }));
    const r = await new EscalationLadder(client, POSTGRES_MIGRATIONS).run(Q);
    expect(r.decision).toBe("answered");
    expect(r.answeredBy?.tier).toBe("frontier");
    expect(r.answer).toBe("Use migrate resolve.");
    expect(client.calls[1].messages[1].content).toContain("A cheaper model drafted this answer");
  });

  it("asks a human when the models disagree", async () => {
    const client = scripted(ok({ confidence: 0.6 }), ok({ agrees_with_draft: false }));
    const r = await new EscalationLadder(client, POSTGRES_MIGRATIONS).run(Q);
    expect(r.decision).toBe("needs_human");
    expect(r.reasons.join(" ")).toMatch(/disagree/);
    expect(r.answer).toBeTruthy(); // the draft is kept for the human
  });

  it("asks a human when the frontier model is unsure or rates risk high", async () => {
    const unsure = await new EscalationLadder(scripted(ok({ confidence: 0.2 }), ok({ confidence: 0.4 })), POSTGRES_MIGRATIONS).run(Q);
    expect(unsure.decision).toBe("needs_human");
    const risky = await new EscalationLadder(scripted(ok({ risk: "high" }), ok({ risk: "high" })), POSTGRES_MIGRATIONS).run(Q);
    expect(risky.decision).toBe("needs_human");
    expect(risky.reasons.join(" ")).toMatch(/cheap model rated risk high/);
  });

  it("skips the cheap model and forces a human on destructive commands", async () => {
    const client = scripted(ok(), ok());
    const r = await new EscalationLadder(client, POSTGRES_MIGRATIONS).run({ ...Q, question: "Can I run prisma migrate reset on staging?" });
    expect(r.decision).toBe("needs_human");
    expect(r.matchedTriggers.length).toBeGreaterThan(0);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].model).toBe(DEFAULT_LADDER.frontierModel);
  });

  it("answers with the frontier model when humans are not available (benchmark arm B)", async () => {
    const r = await new EscalationLadder(scripted(ok({ confidence: 0.1 }), ok({ confidence: 0.1 })), POSTGRES_MIGRATIONS, {
      ...DEFAULT_LADDER,
      humansAvailable: false,
    }).run(Q);
    expect(r.decision).toBe("answered");
    expect(r.answeredBy?.tier).toBe("frontier");
  });

  it("treats unreadable replies as low confidence", async () => {
    const client = new MockModelClient((m) => (isCheap(m) ? "I think you should..." : ok()));
    const r = await new EscalationLadder(client, GENERAL).run(Q);
    expect(r.tiers[0].parseFailed).toBe(true);
    expect(r.answeredBy?.tier).toBe("frontier");
  });

  it("sums cost across tiers", async () => {
    const client = scripted(ok({ confidence: 0.1 }), ok());
    const r = await new EscalationLadder(client, POSTGRES_MIGRATIONS).run(Q);
    expect(r.costUsd).toBe(0);
    expect(r.tiers).toHaveLength(2);
  });

  it("default mock responder is deterministic", async () => {
    const a = await new EscalationLadder(new MockModelClient(), POSTGRES_MIGRATIONS).run(Q);
    const b = await new EscalationLadder(new MockModelClient(), POSTGRES_MIGRATIONS).run(Q);
    expect(a).toEqual(b);
  });
});

describe("OpenAICompatibleClient", () => {
  it("posts chat completions, asks OpenRouter for cost, and reads usage", async () => {
    let seen: { url: string; body: Record<string, unknown>; auth: string } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization };
      return new Response(JSON.stringify({ model: "x/y", choices: [{ message: { content: '{"answer":"hi"}' } }], usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0.0012 } }));
    }) as unknown as typeof fetch;
    const c = new OpenAICompatibleClient({ baseUrl: "https://openrouter.ai/api/v1/", apiKey: "k", fetchImpl });
    const msgs: ChatMessage[] = [{ role: "user", content: "q" }];
    const out = await c.complete("x/y", msgs, { json: true, maxTokens: 50 });
    expect(seen!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(seen!.auth).toBe("Bearer k");
    expect(seen!.body).toMatchObject({ model: "x/y", max_tokens: 50, usage: { include: true }, response_format: { type: "json_object" } });
    expect(out).toMatchObject({ text: '{"answer":"hi"}', promptTokens: 10, completionTokens: 3, costUsd: 0.0012 });
  });

  it("retries on 429 and fails fast on 401", async () => {
    let n = 0;
    const flaky = (async () => (++n === 1 ? new Response("slow down", { status: 429 }) : new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] })))) as unknown as typeof fetch;
    const out = await new OpenAICompatibleClient({ baseUrl: "https://api.example.com/v1", apiKey: "k", fetchImpl: flaky }).complete("m", []);
    expect(out.text).toBe("ok");
    expect(n).toBe(2);
    let m = 0;
    const denied = (async () => (m++, new Response("bad key", { status: 401 }))) as unknown as typeof fetch;
    await expect(new OpenAICompatibleClient({ baseUrl: "https://api.example.com/v1", apiKey: "k", fetchImpl: denied }).complete("m", [])).rejects.toThrow(/401/);
    expect(m).toBe(1);
  });
});

describe("config and factory", () => {
  it("defaults the ladder off with the postgres preset", () => {
    const c = testConfig();
    expect(c.models).toMatchObject({ enabled: false, preset: "postgres-migrations", api_key_env: "OPENROUTER_API_KEY", base_url: "https://openrouter.ai/api/v1" });
    expect(c.cache.include_model_answers).toBe(false);
  });
  it("live mode needs the key env var; mock mode does not", () => {
    const m = parseConfig({ owner: { name: "o" }, models: { enabled: true } }).models;
    expect(() => createModelClient(m, {})).toThrow(/OPENROUTER_API_KEY is not set/);
    expect(createModelClient(m, { OPENROUTER_API_KEY: "x" }).name).toBe("openai-compatible");
    expect(createModelClient({ ...m, mode: "mock" }).name).toBe("mock");
    expect(createLadder({ ...m, mode: "mock" }).presetId).toBe("postgres-migrations");
  });
  it("rejects unknown presets", () => {
    expect(() => getPreset("nope")).toThrow(/unknown preset/);
  });
});

let routers: Router[] = [];
afterEach(() => {
  routers.forEach((r) => r.shutdown());
  routers = [];
});

function setup(client: MockModelClient, models: Record<string, unknown> = {}, cache = false) {
  const ch = new FakeChannel();
  const store = memStore();
  const config = testConfig({ cache: { enabled: cache, threshold: 0.8 }, models: { enabled: true, mode: "mock", ...models } });
  const router = new Router({ config, store, channels: [ch], log: () => {}, ladder: createLadder(config.models, client) });
  routers.push(router);
  return { ch, store, router };
}

describe("router with the model ladder", () => {
  it("answers from the model without bothering a human", async () => {
    const { ch, router } = setup(scripted(ok(), ok()));
    const r = router.submit(Q);
    expect(r.status).toBe("pending");
    const a = await router.waitFor(r.request_id, 1000);
    expect(a).toMatchObject({ status: "answered", answered_by_role: "model", answered_by: `model:${DEFAULT_LADDER.cheapModel}`, channel: "model-cheap" });
    expect(a!.ladder).toMatchObject({ decision: "answered", tier: "cheap", confidence: 0.95 });
    expect(ch.asked()).toEqual([]);
  });

  it("hands off to the owner with the model draft when the models escalate", async () => {
    const { ch, router } = setup(scripted(ok({ confidence: 0.3 }), ok({ answer: "Back up, then resolve.", confidence: 0.4 })));
    const r = router.submit(Q);
    await until(() => ch.asked().length === 1);
    expect(ch.delivered[0].note).toMatch(/Models escalated to a human/);
    expect(ch.delivered[0].note).toMatch(/Back up, then resolve/);
    ch.answer("owner", "Run migrate resolve --applied 2024_init.");
    const a = await router.waitFor(r.request_id, 1000);
    expect(a).toMatchObject({ status: "answered", answered_by_role: "owner" });
    expect(a!.ladder).toMatchObject({ decision: "needs_human", draft: "Back up, then resolve." });
  });

  it("carries the model note to teammates after a timeout", async () => {
    const { ch, router } = setup(scripted(ok({ confidence: 0.3 }), ok({ confidence: 0.3 })));
    router.submit(Q);
    await until(() => ch.asked().includes("alice"), 1000);
    const alice = ch.delivered.find((d) => d.name === "alice")!;
    expect(alice.note).toMatch(/Models escalated/);
    expect(alice.note).toMatch(/No answer from owner/);
  });

  it("falls back to humans when the model call fails", async () => {
    const boom = new MockModelClient(() => {
      throw new Error("provider down");
    });
    const { ch, router, store } = setup(boom);
    const r = router.submit(Q);
    await until(() => ch.asked().length === 1);
    expect(ch.delivered[0].note).toMatch(/Model ladder failed/);
    expect(JSON.parse(store.getRequest(r.request_id)!.ladder_json!)).toMatchObject({ decision: "error" });
  });

  it("skips the ladder when allowModels is false or the category is filtered out", async () => {
    const client = scripted(ok(), ok());
    const { ch, router } = setup(client, { categories: ["database"] });
    router.submit({ ...Q, allowModels: false });
    router.submit({ ...Q, category: "frontend" });
    await until(() => ch.asked().length === 2);
    expect(client.calls).toHaveLength(0);
  });

  it("does not reuse model answers from the cache by default", async () => {
    const client = scripted(ok(), ok());
    const { router } = setup(client, {}, true);
    await router.waitFor(router.submit(Q).request_id, 1000);
    const second = router.submit(Q);
    expect(second.cached).toBeUndefined();
    await router.waitFor(second.request_id, 1000);
    expect(client.calls).toHaveLength(2);
  });

  it("cancel stops a request while the models are still thinking", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new MockModelClient(() => ok());
    const orig = slow.complete.bind(slow);
    slow.complete = async (...args) => {
      await gate;
      return orig(...args);
    };
    const { ch, router } = setup(slow);
    const r = router.submit(Q);
    expect(router.cancel(r.request_id)).toMatchObject({ status: "cancelled" });
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(router.get(r.request_id)).toMatchObject({ status: "cancelled" });
    expect(ch.asked()).toEqual([]);
  });
});

describe("store upgrade", () => {
  it("adds ladder_json to a v0.1 database", () => {
    const s = new Store(":memory:");
    s.db.exec("DROP TABLE requests; CREATE TABLE requests (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, question TEXT NOT NULL, context TEXT, urgency TEXT NOT NULL, category TEXT NOT NULL, options_json TEXT, status TEXT NOT NULL, answer TEXT, selected_option TEXT, answered_by TEXT, answered_by_role TEXT, channel TEXT, answered_at INTEGER, latency_ms INTEGER, escalation_level INTEGER, went_past_owner INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0, cached_from TEXT, cache_similarity REAL, note TEXT)");
    (s as unknown as { migrate(): void }).migrate();
    const cols = (s.db.prepare("PRAGMA table_info(requests)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("ladder_json");
  });
});

describe("MCP tool with the ladder", () => {
  it("labels model answers so the agent knows no human reviewed them", async () => {
    const { router } = setup(scripted(ok(), ok()));
    const server = createMcpServer(router);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const res = (await client.callTool({ name: "ask_expert", arguments: { ...Q, wait_seconds: 2 } })) as { content: Array<{ text: string }> };
    expect(res.content[0].text).toMatch(/^Model answer \(cheap tier/);
    expect(res.content[0].text).toMatch(/No human reviewed it/);
    await client.close();
  });
});
