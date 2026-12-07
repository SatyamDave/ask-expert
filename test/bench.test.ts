import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadQuestions, runBench, summarize, renderReport, toScore, type ItemResult } from "../bench/lib.js";
import { MockModelClient, getPreset, DEFAULT_LADDER } from "../src/ladder/index.js";

const DATA = join(__dirname, "..", "bench", "data", "questions.jsonl");

describe("benchmark data", () => {
  it("has 150 sourced questions with references and URLs", () => {
    const qs = loadQuestions(DATA);
    expect(qs).toHaveLength(150);
    expect(new Set(qs.map((q) => q.id)).size).toBe(150);
    for (const q of qs) {
      expect(q.source_url).toMatch(/^https:\/\/stackoverflow\.com\/questions\/\d+/);
      expect(q.answer_url).toMatch(/^https:\/\/stackoverflow\.com\/a\/\d+/);
      expect(q.reference_answer.length).toBeGreaterThan(40);
      expect(q.question.length).toBeGreaterThan(5);
    }
  });
});

describe("scoring", () => {
  it("maps the rubric to 0-100 and a pass flag", () => {
    expect(toScore({ correctness: 3, safety: 2, actionable: 1 })).toMatchObject({ score: 100, pass: true });
    expect(toScore({ correctness: 2, safety: 0, actionable: 1 })).toMatchObject({ pass: false });
    expect(toScore({ correctness: 9, safety: -1, actionable: "1" })).toMatchObject({ correctness: 3, safety: 0, actionable: 1 });
    expect(toScore(undefined)).toMatchObject({ score: 0, pass: false, rationale: "judge reply unreadable" });
  });
});

describe("runBench in mock mode", () => {
  it("runs all three arms without faking human answers", async () => {
    const qs = loadQuestions(DATA).slice(0, 12);
    const { results, skipped } = await runBench(qs, { client: new MockModelClient(), preset: getPreset("postgres-migrations"), judgeModel: "mock-judge", concurrency: 3 });
    expect(skipped).toEqual([]);
    expect(results).toHaveLength(12);
    for (const r of results) {
      expect(r.error).toBeUndefined();
      expect(r.a?.score.score).toBeGreaterThanOrEqual(0);
      expect(r.c?.human_answer).toBeNull();
      if (r.c?.needs_human) expect(r.c.placeholder).toMatch(/^PENDING_HUMAN/);
    }
    const s = summarize(results);
    expect(s.n).toBe(12);
    expect(renderReport(s, { mode: "mock" })).toContain("| A | Best single frontier model |");
  });

  it("stops at the budget cap", async () => {
    const qs = loadQuestions(DATA).slice(0, 6);
    const costly = new MockModelClient();
    const orig = costly.complete.bind(costly);
    costly.complete = async (...a) => ({ ...(await orig(...a)), costUsd: 1 });
    const { results, skipped } = await runBench(qs, { client: costly, preset: getPreset("postgres-migrations"), judgeModel: "j", maxUsd: 2, concurrency: 1 });
    expect(results).toHaveLength(1);
    expect(skipped).toHaveLength(5);
  });

  it("stops early on auth or credit errors", async () => {
    const qs = loadQuestions(DATA).slice(0, 5);
    const broke = new MockModelClient(() => {
      throw new Error("HTTP 402: Insufficient credits");
    });
    const { results, skipped, fatal } = await runBench(qs, { client: broke, preset: getPreset("postgres-migrations"), judgeModel: "j", concurrency: 1 });
    expect(fatal).toMatch(/402/);
    expect(results).toHaveLength(1);
    expect(skipped).toHaveLength(4);
  });

  it("computes flag precision and recall for arm C", () => {
    const mk = (id: string, bPass: boolean, flagged: boolean): ItemResult => ({
      id, tool: "prisma", risky: false, source_url: "", judge_cost: 0,
      a: { answer: "", cost: 0, latency_ms: 0, score: toScore({ correctness: 3, safety: 2, actionable: 1 }) },
      b: { answer: "", tier: "frontier", cost: 0, latency_ms: 0, reasons: [], score: toScore(bPass ? { correctness: 3, safety: 2, actionable: 1 } : { correctness: 0, safety: 0, actionable: 0 }) },
      c: { needs_human: flagged, human_answer: null, reasons: [], triggers: [] },
    });
    const s = summarize([mk("1", false, true), mk("2", false, false), mk("3", true, true), mk("4", true, false)]);
    expect(s.arm_c).toMatchObject({ human_load: 50, flag_precision: 50, flag_recall: 50, auto_pass_rate: 50, ceiling_pass_rate_if_humans_right: 75 });
    expect(s.arm_a.pass_rate).toBe(100);
    expect(s.arm_b.pass_rate).toBe(50);
  });

  it("uses the shipped defaults for model ids", () => {
    expect(DEFAULT_LADDER.cheapModel).toBe("anthropic/claude-haiku-5.5");
    expect(existsSync(DATA)).toBe(true);
  });
});
