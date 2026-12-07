/**
 * Run the benchmark.
 *   Mock (offline, free):  npm run bench
 *   Live (OpenRouter):     OPENROUTER_API_KEY=... npm run bench -- --live --max-usd 15
 * Flags: --live --limit N --concurrency N --max-usd N --cheap ID --frontier ID --judge ID --out DIR --questions PATH
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MockModelClient, OpenAICompatibleClient, getPreset, DEFAULT_LADDER } from "../src/ladder/index.js";
import { loadQuestions, runBench, summarize, renderReport } from "./lib.js";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (k: string) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const live = args.includes("--live");
const limit = Number(flag("limit") ?? 0);
const cheap = flag("cheap") ?? DEFAULT_LADDER.cheapModel;
const frontier = flag("frontier") ?? DEFAULT_LADDER.frontierModel;
const judgeModel = flag("judge") ?? "openai/gpt-6.2-sol";
const maxUsd = Number(flag("max-usd") ?? (live ? 15 : 0)) || undefined;
const concurrency = Number(flag("concurrency") ?? 6);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = resolve(flag("out") ?? join(here, "results", `${live ? "live" : "mock"}-${stamp}`));

let questions = loadQuestions(resolve(flag("questions") ?? join(here, "data", "questions.jsonl")));
if (limit > 0) questions = questions.slice(0, limit);

let client;
if (live) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    console.error("OPENROUTER_API_KEY is not set. Run without --live for the offline mock run.");
    process.exit(2);
  }
  client = new OpenAICompatibleClient({ baseUrl: process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1", apiKey: key, headers: { "X-Title": "ask-expert-bench" } });
} else {
  client = new MockModelClient();
}

console.error(`${live ? "LIVE" : "MOCK"} run: ${questions.length} questions, cheap=${cheap}, frontier=${frontier}, judge=${judgeModel}${maxUsd ? `, cap $${maxUsd}` : ""}`);
const { results, skipped, fatal } = await runBench(questions, {
  client,
  preset: getPreset("postgres-migrations"),
  settings: { cheapModel: cheap, frontierModel: frontier },
  judgeModel,
  maxUsd,
  concurrency,
  onProgress: (d, t, s) => {
    if (d % 10 === 0 || d === t) console.error(`  ${d}/${t} done, $${s.toFixed(3)} spent`);
  },
});
const summary = summarize(results);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "results.jsonl"), results.map((r) => JSON.stringify(r)).join("\n") + "\n");
writeFileSync(join(outDir, "summary.json"), JSON.stringify({ ...summary, skipped, stopped_early: fatal ?? null }, null, 2));
writeFileSync(join(outDir, "report.md"), renderReport(summary, {
  mode: live ? "live" : "mock (offline, fake answers: tests the pipeline, not the models)",
  date: new Date().toISOString().slice(0, 10),
  questions: questions.length,
  cheap_model: cheap,
  frontier_model: frontier,
  judge_model: judgeModel,
  skipped: skipped.length,
  ...(fatal ? { stopped_early: fatal.slice(0, 200) } : {}),
}));
console.error(`wrote ${outDir}/report.md`);
if (fatal) {
  console.error(`STOPPED EARLY: ${fatal.slice(0, 300)}`);
  process.exitCode = 1;
}
console.log(JSON.stringify(summary, null, 2));
