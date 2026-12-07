/**
 * End-to-end demo, no Telegram needed.
 *
 * 1. Starts the real ask_expert MCP server over stdio (like Claude Code or Cursor would).
 * 2. Acts as a coding agent that calls ask_expert.
 * 3. Simulates the humans from "another terminal" using the real CLI:
 *      ask-expert pending --json   and   ask-expert answer <id> ...
 *
 * Scenarios: owner answers a migration question; owner is silent on a design
 * question so it escalates to a teammate; a repeat question hits the cache.
 *
 * Run: npm run example
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(root, "src", "cli.ts");
const dir = mkdtempSync(join(tmpdir(), "ask-expert-demo-"));
const configPath = join(dir, "ask-expert.yaml");
writeFileSync(
  configPath,
  `owner: { name: you, channel: cli }
teammates:
  - { name: senior-eng, channel: cli }
escalation:
  step_timeout_seconds: { low: 10, normal: 2, high: 2, critical: 1 }
  request_timeout_seconds: 60
storage: { path: ${join(dir, "demo.db")} }
`,
);

const say = (who: string, msg: string) => console.log(`\x1b[1m${who.padEnd(10)}\x1b[0m ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cli(...args: string[]): string {
  return execFileSync(process.execPath, ["--import", "tsx", cliPath, ...args, "--config", configPath], { cwd: root, encoding: "utf8" });
}

interface PendingRow { request_id: string; target: string; question: string; options_json: string | null }

/** A human who answers questions addressed to `name` after `delayMs`. */
async function human(name: string, delayMs: number, answerFor: (q: PendingRow) => string[] | null, stop: () => boolean) {
  const handled = new Set<string>();
  while (!stop()) {
    const rows = JSON.parse(cli("pending", "--json")) as PendingRow[];
    for (const r of rows) {
      const key = `${r.request_id}:${r.target}`;
      if (r.target !== name || handled.has(key)) continue;
      handled.add(key);
      const args = answerFor(r);
      if (!args) {
        say(name, `sees ${r.request_id} but is busy (ignores it)`);
        continue;
      }
      await sleep(delayMs);
      say(name, `answers ${r.request_id}: ${args.join(" ")}`);
      cli("answer", r.request_id, ...args, "--as", name);
    }
    await sleep(250);
  }
}

function parse(res: unknown): Record<string, unknown> {
  return JSON.parse((res as { content: Array<{ text: string }> }).content[1].text);
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", cliPath, "serve", "--config", configPath],
    cwd: root,
    stderr: "ignore",
  });
  const agent = new Client({ name: "demo-coding-agent", version: "0.0.1" });
  await agent.connect(transport);
  const tools = await agent.listTools();
  say("agent", `connected; tools: ${tools.tools.map((t) => t.name).join(", ")}`);

  let done = false;
  // The owner answers migration questions quickly but ignores design questions.
  const owner = human(
    "you",
    400,
    (q) => (q.options_json ? null : ["Yes. Adding a nullable column is metadata only on Postgres 11+. Run it."]),
    () => done,
  );
  // The senior engineer picks option 2 on design questions.
  const senior = human("senior-eng", 300, () => ["--option", "2"], () => done);

  // 1) Owner answers.
  say("agent", "asks: Is this migration safe to run on prod right now?");
  const r1 = parse(
    await agent.callTool({
      name: "ask_expert",
      arguments: {
        question: "Is this migration safe to run on prod right now?",
        context: "ALTER TABLE orders ADD COLUMN gift_note text NULL;  -- Postgres 15, 12M rows",
        category: "database",
        urgency: "high",
        wait_seconds: 30,
      },
    }),
  );
  say("agent", `got: "${r1.answer}" from ${r1.answered_by} (${r1.answered_by_role}), ${r1.latency_ms} ms`);

  // 2) Design choice. The owner is busy, so it escalates to the senior engineer.
  say("agent", "asks: Design A or B for the webhook retry logic? (owner will stay silent)");
  const r2 = parse(
    await agent.callTool({
      name: "ask_expert",
      arguments: {
        question: "Design A or B for webhook retries?",
        context: "A: in-process retry loop with backoff. B: push failures to the existing jobs queue with a dead-letter table.",
        category: "architecture",
        urgency: "normal",
        options: ["A: in-process retries", "B: jobs queue + dead-letter"],
        wait_seconds: 30,
      },
    }),
  );
  say("agent", `got: "${r2.answer}" from ${r2.answered_by} (${r2.answered_by_role}), went_past_owner=${r2.went_past_owner}`);

  // 3) Same migration question again: served from cache, nobody is pinged.
  say("agent", "asks the migration question again (slightly reworded)");
  const r3 = parse(
    await agent.callTool({
      name: "ask_expert",
      arguments: {
        question: "is this migration safe to run on prod now?",
        context: "ALTER TABLE orders ADD COLUMN gift_note text NULL;  -- Postgres 15, 12M rows",
        category: "database",
        urgency: "high",
        wait_seconds: 30,
      },
    }),
  );
  say("agent", `got: cached=${r3.cached} similarity=${r3.cache_similarity} answer="${r3.answer}"`);

  done = true;
  await Promise.all([owner, senior]);
  await agent.close();

  console.log("\n--- ask-expert stats ---");
  console.log(cli("stats"));

  const ok = r1.answered_by === "you" && r2.answered_by === "senior-eng" && r2.selected_option === "B: jobs queue + dead-letter" && r2.went_past_owner === true && r3.cached === true;
  console.log(ok ? "DEMO OK" : "DEMO FAILED");
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
