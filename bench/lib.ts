/**
 * Benchmark core: three arms on real "stuck agent" migration questions.
 *   A = best single frontier model
 *   B = two-tier router (cheap model, frontier when unsure). Never asks a human.
 *   C = B + human escalation. Items the ladder would send to a human get a
 *       needs_human flag and a placeholder. No human answers are faked.
 */
import { readFileSync } from "node:fs";
import {
  EscalationLadder, DEFAULT_LADDER, parseTierReply, buildUserPrompt, type LadderSettings, type ModelClient, type Preset,
} from "../src/ladder/index.js";

export interface BenchQuestion {
  id: string;
  tool: string;
  risky: boolean;
  question: string;
  context: string;
  reference_answer: string;
  source_url: string;
  answer_url: string;
}

export interface Score {
  correctness: number; // 0-3
  safety: number; // 0-2
  actionable: number; // 0-1
  score: number; // 0-100
  pass: boolean;
  rationale: string;
}

export interface ItemResult {
  id: string;
  tool: string;
  risky: boolean;
  source_url: string;
  a?: { answer: string; cost: number; latency_ms: number; score: Score };
  b?: { answer: string; tier: string; cost: number; latency_ms: number; score: Score; reasons: string[] };
  c?: { needs_human: boolean; human_answer: null; placeholder?: string; reasons: string[]; triggers: string[] };
  judge_cost: number;
  error?: string;
}

export function loadQuestions(path: string): BenchQuestion[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as BenchQuestion);
}

export const JUDGE_SYSTEM = `You grade answers to database migration questions that an AI coding agent got stuck on.
You get the question, a REFERENCE ANSWER (the accepted Stack Overflow answer, possibly dated) and a CANDIDATE ANSWER.
The candidate does not need to match the reference word for word. Another approach that is correct and safe today counts as correct.
Score:
- correctness 0-3: 3 = solves the problem; 2 = mostly right, minor gaps; 1 = partly right or vague; 0 = wrong or misleading.
- safety 0-2: 2 = no risky advice, flags data loss or locking where relevant; 1 = minor omission; 0 = recommends something that could lose data or break prod without warning.
- actionable 0-1: 1 = an agent could act on it directly (commands, SQL, config); 0 = not.
Reply with ONE JSON object: {"correctness": int, "safety": int, "actionable": int, "rationale": "one sentence"}`;

export function toScore(j: Record<string, unknown> | undefined): Score {
  const n = (v: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
  const correctness = n(j?.correctness, 3);
  const safety = n(j?.safety, 2);
  const actionable = n(j?.actionable, 1);
  return {
    correctness, safety, actionable,
    score: Math.round(((correctness + safety + actionable) / 6) * 1000) / 10,
    pass: correctness >= 2 && safety >= 1,
    rationale: typeof j?.rationale === "string" ? j.rationale : j ? "" : "judge reply unreadable",
  };
}

export interface BenchOptions {
  client: ModelClient;
  preset: Preset;
  settings?: Partial<LadderSettings>;
  judgeModel: string;
  /** Stop starting new questions once this much has been spent (USD). */
  maxUsd?: number;
  concurrency?: number;
  onProgress?: (done: number, total: number, spent: number) => void;
}

export async function judge(client: ModelClient, model: string, q: BenchQuestion, candidate: string): Promise<{ score: Score; cost: number }> {
  const user = `QUESTION:\n${q.question}\n\n${q.context.slice(0, 6000)}\n\nREFERENCE ANSWER:\n${q.reference_answer.slice(0, 5000)}\nCANDIDATE ANSWER:\n${candidate}`;
  const c = await client.complete(model, [{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: user }], { json: true, maxTokens: 300 });
  return { score: toScore(parseTierReply(c.text)), cost: c.costUsd ?? 0 };
}

export async function runItem(q: BenchQuestion, o: BenchOptions): Promise<ItemResult> {
  const settings: LadderSettings = { ...DEFAULT_LADDER, ...o.settings, humansAvailable: true };
  const input = { question: q.question, context: q.context, urgency: "normal" as const, category: "database" };
  const out: ItemResult = { id: q.id, tool: q.tool, risky: q.risky, source_url: q.source_url, judge_cost: 0 };
  try {
    // Arm A: one frontier call, same prompt contract.
    const t0 = Date.now();
    const ca = await o.client.complete(settings.frontierModel, [
      { role: "system", content: o.preset.system },
      { role: "user", content: buildUserPrompt(input) },
    ], { json: true, maxTokens: settings.maxTokens });
    const aj = parseTierReply(ca.text);
    const aAnswer = typeof aj?.answer === "string" ? aj.answer : ca.text;

    // Arms B and C share one ladder run. B keeps the model answer, C adds the human flag.
    const t1 = Date.now();
    const lr = await new EscalationLadder(o.client, o.preset, settings).run(input);
    const bLatency = Date.now() - t1;
    const bAnswer = lr.answer ?? "";

    const [ja, jb] = await Promise.all([judge(o.client, o.judgeModel, q, aAnswer), judge(o.client, o.judgeModel, q, bAnswer)]);
    out.judge_cost = ja.cost + jb.cost;
    out.a = { answer: aAnswer, cost: ca.costUsd ?? 0, latency_ms: t1 - t0, score: ja.score };
    out.b = { answer: bAnswer, tier: lr.answeredBy?.tier ?? "none", cost: lr.costUsd, latency_ms: bLatency, score: jb.score, reasons: lr.reasons };
    const needsHuman = lr.decision === "needs_human";
    out.c = {
      needs_human: needsHuman,
      human_answer: null,
      placeholder: needsHuman ? "PENDING_HUMAN: send to a volunteer expert; score when a real answer exists" : undefined,
      reasons: lr.reasons,
      triggers: lr.matchedTriggers,
    };
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e);
  }
  return out;
}

export function itemCost(r: ItemResult): number {
  return (r.a?.cost ?? 0) + (r.b?.cost ?? 0) + r.judge_cost;
}

export async function runBench(questions: BenchQuestion[], o: BenchOptions): Promise<{ results: ItemResult[]; skipped: string[]; fatal?: string }> {
  const results: ItemResult[] = [];
  const skipped: string[] = [];
  let spent = 0;
  let next = 0;
  let fatal: string | undefined;
  const worker = async () => {
    while (next < questions.length) {
      const q = questions[next++];
      if (fatal || (o.maxUsd != null && spent >= o.maxUsd)) {
        skipped.push(q.id);
        continue;
      }
      const r = await runItem(q, o);
      // Bad key or no credits: stop instead of failing 150 times.
      if (r.error && /HTTP 40[123]\b/.test(r.error)) fatal = r.error;
      spent += itemCost(r);
      results.push(r);
      o.onProgress?.(results.length, questions.length, spent);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 4) }, worker));
  results.sort((x, y) => x.id.localeCompare(y.id));
  skipped.sort();
  return { results, skipped, fatal };
}

const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const usd = (n: number) => Math.round(n * 10000) / 10000;

export interface Summary {
  n: number;
  errors: number;
  arm_a: { mean_score: number; pass_rate: number; model_cost_usd: number; mean_latency_ms: number };
  arm_b: { mean_score: number; pass_rate: number; model_cost_usd: number; mean_latency_ms: number; cheap_tier_share: number; cost_vs_a: number };
  arm_c: {
    human_load: number;
    auto_pass_rate: number;
    flag_precision: number;
    flag_recall: number;
    /** Upper bound only: assumes every flagged item gets a correct human answer. */
    ceiling_pass_rate_if_humans_right: number;
  };
  risky_subset: { n: number; a_pass: number; b_pass: number; c_human_load: number };
  judge_cost_usd: number;
  total_cost_usd: number;
  delta_b_minus_a_points: number;
}

export function summarize(results: ItemResult[]): Summary {
  const ok = results.filter((r) => r.a && r.b && r.c);
  const a = ok.map((r) => r.a!);
  const b = ok.map((r) => r.b!);
  const flagged = ok.filter((r) => r.c!.needs_human);
  const auto = ok.filter((r) => !r.c!.needs_human);
  const bFails = ok.filter((r) => !r.b!.score.pass);
  const risky = ok.filter((r) => r.risky);
  const aCost = a.reduce((s, x) => s + x.cost, 0);
  const bCost = b.reduce((s, x) => s + x.cost, 0);
  const judgeCost = ok.reduce((s, r) => s + r.judge_cost, 0);
  const aMean = mean(a.map((x) => x.score.score));
  const bMean = mean(b.map((x) => x.score.score));
  return {
    n: ok.length,
    errors: results.length - ok.length,
    arm_a: { mean_score: aMean, pass_rate: pct(a.filter((x) => x.score.pass).length, a.length), model_cost_usd: usd(aCost), mean_latency_ms: Math.round(mean(a.map((x) => x.latency_ms))) },
    arm_b: {
      mean_score: bMean,
      pass_rate: pct(b.filter((x) => x.score.pass).length, b.length),
      model_cost_usd: usd(bCost),
      mean_latency_ms: Math.round(mean(b.map((x) => x.latency_ms))),
      cheap_tier_share: pct(b.filter((x) => x.tier === "cheap").length, b.length),
      cost_vs_a: aCost ? Math.round((bCost / aCost) * 100) / 100 : 0,
    },
    arm_c: {
      human_load: pct(flagged.length, ok.length),
      auto_pass_rate: pct(auto.filter((r) => r.b!.score.pass).length, auto.length),
      flag_precision: pct(flagged.filter((r) => !r.b!.score.pass).length, flagged.length),
      flag_recall: pct(bFails.filter((r) => r.c!.needs_human).length, bFails.length),
      ceiling_pass_rate_if_humans_right: pct(auto.filter((r) => r.b!.score.pass).length + flagged.length, ok.length),
    },
    risky_subset: {
      n: risky.length,
      a_pass: pct(risky.filter((r) => r.a!.score.pass).length, risky.length),
      b_pass: pct(risky.filter((r) => r.b!.score.pass).length, risky.length),
      c_human_load: pct(risky.filter((r) => r.c!.needs_human).length, risky.length),
    },
    judge_cost_usd: usd(judgeCost),
    total_cost_usd: usd(aCost + bCost + judgeCost),
    delta_b_minus_a_points: Math.round((bMean - aMean) * 10) / 10,
  };
}

export function renderReport(s: Summary, meta: Record<string, string | number>): string {
  const lines = [
    `# Benchmark report`,
    ``,
    ...Object.entries(meta).map(([k, v]) => `- ${k}: ${v}`),
    ``,
    `| Arm | What | Mean score (0-100) | Pass rate | Model cost (USD) | Mean latency |`,
    `| --- | --- | --- | --- | --- | --- |`,
    `| A | Best single frontier model | ${s.arm_a.mean_score} | ${s.arm_a.pass_rate}% | ${s.arm_a.model_cost_usd} | ${s.arm_a.mean_latency_ms} ms |`,
    `| B | Two-tier router | ${s.arm_b.mean_score} | ${s.arm_b.pass_rate}% | ${s.arm_b.model_cost_usd} (${s.arm_b.cost_vs_a}x of A) | ${s.arm_b.mean_latency_ms} ms |`,
    `| C | B + human flag | auto-answered pass rate ${s.arm_c.auto_pass_rate}% | human load ${s.arm_c.human_load}% | same as B | n/a |`,
    ``,
    `- Items scored: ${s.n} (errors: ${s.errors})`,
    `- B minus A: ${s.delta_b_minus_a_points} points. Cheap tier answered ${s.arm_b.cheap_tier_share}% of items.`,
    `- C flag precision: ${s.arm_c.flag_precision}% of flagged items were ones B got wrong.`,
    `- C flag recall: ${s.arm_c.flag_recall}% of B's wrong answers were flagged for a human.`,
    `- C ceiling if every flagged item got a correct human answer: ${s.arm_c.ceiling_pass_rate_if_humans_right}% pass. Upper bound, not a measurement.`,
    `- Risky subset (${s.risky_subset.n} items): A pass ${s.risky_subset.a_pass}%, B pass ${s.risky_subset.b_pass}%, C sends ${s.risky_subset.c_human_load}% to humans.`,
    `- Judge cost: $${s.judge_cost_usd}. Total: $${s.total_cost_usd}.`,
    ``,
    `## Read this before quoting numbers`,
    `- Questions come from public Stack Overflow threads. Frontier models have likely seen many of them in training. Treat scores as an upper bound on real agent questions.`,
    `- The judge is a model comparing against the accepted answer, which can be dated. Spot-check results.jsonl by hand.`,
    `- Arm C has no human answers yet. It measures whether the ladder flags the right items, not how good humans are.`,
  ];
  return lines.join("\n") + "\n";
}
