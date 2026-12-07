#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, loadConfigOrDefault, expandHome, buildChain } from "./config.js";
import { guard } from "./guard.js";
import { createLadder } from "./ladder/index.js";
import { createRuntime, usedChannels } from "./runtime.js";
import { createMcpServer } from "./server.js";
import { Store } from "./store.js";
import { TelegramChannel } from "./channels/telegram.js";
import { telemetryPreview } from "./telemetry.js";
const VERSION = "0.2.0";
function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith("--")) {
            const [k, v] = a.slice(2).split("=", 2);
            if (v !== undefined)
                flags[k] = v;
            else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && !["json", "force", "help", "version", "mock", "local"].includes(k))
                flags[k] = argv[++i];
            else
                flags[k] = true;
        }
        else
            positional.push(a);
    }
    return { cmd: positional.shift() ?? "serve", positional, flags };
}
const HELP = `ask-expert ${VERSION}: let AI agents ask a human.

Usage:
  ask-expert [serve]                 Start the MCP server on stdio (what your agent runs)
  ask-expert init [--local]          Write a starter config (~/.ask-expert/config.yaml, or ./ask-expert.yaml with --local)
  ask-expert doctor                  Check config, routing chain and Telegram token
  ask-expert telegram-whoami         List chats that messaged your bot (to find your chat id)
  ask-expert pending                 List questions waiting on the CLI channel
  ask-expert answer <id> <text...>   Answer a CLI question  [--option N] [--as NAME]
  ask-expert log [--limit N]         Recent requests
  ask-expert stats [--json]          Local summary: categories, who answered, latency, past-owner rate
  ask-expert telemetry               Show telemetry status and exactly what would be shared
  ask-expert ask <question...>       Run the model ladder on one question  [--context TEXT] [--mock]
  ask-expert guard                   Hook for Claude Code (PreToolUse) / Cursor (beforeShellExecution)  [--mode ask|deny]

Global flags: --config PATH, --db PATH`;
function openStore(flags) {
    if (typeof flags.db === "string")
        return new Store(resolve(expandHome(flags.db)));
    const { config } = loadConfig(typeof flags.config === "string" ? flags.config : undefined);
    return new Store(expandHome(config.storage.path));
}
function examplePath() {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const p of [join(here, "..", "ask-expert.example.yaml"), join(here, "..", "..", "ask-expert.example.yaml")]) {
        if (existsSync(p))
            return p;
    }
    throw new Error("ask-expert.example.yaml not found next to the package");
}
async function serve(flags) {
    const { config, path } = loadConfigOrDefault(typeof flags.config === "string" ? flags.config : undefined);
    const rt = await createRuntime(config, { storePath: typeof flags.db === "string" ? resolve(expandHome(flags.db)) : undefined });
    process.stderr.write(`[ask_expert] v${VERSION} using ${path}\n`);
    const server = createMcpServer(rt.router, VERSION);
    const transport = new StdioServerTransport();
    let closing = false;
    const shutdown = async () => {
        if (closing)
            return;
        closing = true;
        await rt.close().catch(() => undefined);
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    transport.onclose = () => void shutdown();
    process.stdin.on("end", () => void shutdown());
    await server.connect(transport);
    process.stderr.write(`[ask_expert] MCP server ready on stdio\n`);
}
function fmtTime(ms) {
    return new Date(ms).toLocaleString();
}
async function main() {
    const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
    if (flags.help || cmd === "help")
        return void console.log(HELP);
    if (flags.version || cmd === "version")
        return void console.log(VERSION);
    switch (cmd) {
        case "serve":
            return serve(flags);
        case "init": {
            const target = flags.local ? resolve("ask-expert.yaml") : join(homedir(), ".ask-expert", "config.yaml");
            if (existsSync(target) && !flags.force) {
                console.log(`${target} already exists (use --force to overwrite).`);
                return;
            }
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, readFileSync(examplePath(), "utf8"));
            console.log(`Wrote ${target}. Next: set TELEGRAM_BOT_TOKEN, run \`ask-expert telegram-whoami\`, put your chat id in owner.address.`);
            return;
        }
        case "doctor": {
            const { config, path } = loadConfigOrDefault(typeof flags.config === "string" ? flags.config : undefined);
            console.log(`config: ${path}`);
            console.log(`database: ${expandHome(config.storage.path)}`);
            console.log("routing chain (category 'general'):");
            buildChain(config, "general").forEach((s, i) => console.log(`  ${i + 1}. ${s.role.padEnd(8)} ${s.name} via ${s.via}${s.address ? ` (${s.address})` : ""}`));
            const st = config.escalation.step_timeout_seconds;
            console.log(`step timeouts: low ${st.low}s, normal ${st.normal}s, high ${st.high}s, critical ${st.critical}s`);
            const m = config.models;
            console.log(m.enabled
                ? `model ladder: ON (${m.mode}) ${m.cheap_model} -> ${m.frontier_model}, preset ${m.preset}${m.mode === "live" && !process.env[m.api_key_env] ? ` (WARNING: ${m.api_key_env} is NOT set)` : ""}`
                : "model ladder: off (set models.enabled in config, or ASK_EXPERT_MODELS=live|mock)");
            console.log(`cache: ${config.cache.enabled ? `on (threshold ${config.cache.threshold})` : "off"}; telemetry: ${config.telemetry.enabled ? "ON" : "off"}`);
            if (usedChannels(config).has("telegram")) {
                const token = process.env[config.channels.telegram.bot_token_env];
                if (!token)
                    console.log(`telegram: ${config.channels.telegram.bot_token_env} is NOT set`);
                else {
                    try {
                        const tg = new TelegramChannel({ token, apiBase: config.channels.telegram.api_base });
                        const me = await tg.call("getMe");
                        console.log(`telegram: OK, bot @${me.username}`);
                    }
                    catch (e) {
                        console.log(`telegram: token check failed: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }
            }
            return;
        }
        case "telegram-whoami": {
            let envName = "TELEGRAM_BOT_TOKEN";
            let apiBase;
            try {
                const { config } = loadConfig(typeof flags.config === "string" ? flags.config : undefined);
                envName = config.channels.telegram.bot_token_env;
                apiBase = config.channels.telegram.api_base;
            }
            catch {
                // No config yet is fine here.
            }
            const token = process.env[envName];
            if (!token)
                throw new Error(`Set ${envName} first.`);
            const tg = new TelegramChannel({ token, apiBase });
            const chats = await tg.discoverChats();
            if (chats.length === 0)
                console.log("No messages yet. Send /start to your bot in Telegram, then run this again.");
            for (const c of chats)
                console.log(`${c.chat_id}\t${c.type}\t${c.name}`);
            return;
        }
        case "pending": {
            const store = openStore(flags);
            const rows = store.cliPending();
            if (flags.json)
                console.log(JSON.stringify(rows, null, 2));
            else if (rows.length === 0)
                console.log("No questions waiting.");
            else
                for (const r of rows) {
                    console.log(`\n[${r.request_id}] for ${r.target} | ${r.urgency} | ${r.category} | ${fmtTime(r.created_at)}`);
                    if (r.escalation_note)
                        console.log(`  (${r.escalation_note})`);
                    console.log(`  Q: ${r.question}`);
                    if (r.context)
                        console.log(`  Context: ${r.context.split("\n").join("\n           ")}`);
                    if (r.options_json)
                        JSON.parse(r.options_json).forEach((o, i) => console.log(`    ${i + 1}. ${o}`));
                }
            store.close();
            return;
        }
        case "answer": {
            const [id, ...rest] = positional;
            const text = rest.join(" ");
            const option = typeof flags.option === "string" ? Number(flags.option) - 1 : undefined;
            if (!id || (!text && option == null))
                throw new Error('Usage: ask-expert answer <request_id> "your answer" [--option N] [--as NAME]');
            const store = openStore(flags);
            const req = store.getRequest(id);
            if (!req)
                throw new Error(`Unknown request ${id}`);
            if (req.status !== "pending")
                console.log(`Note: request is already ${req.status}. Answer recorded but may be ignored.`);
            store.cliPostAnswer(id, text, { optionIndex: option, target: typeof flags.as === "string" ? flags.as : undefined, responder: typeof flags.as === "string" ? flags.as : undefined });
            console.log(`Answer queued for ${id}.`);
            store.close();
            return;
        }
        case "log": {
            const store = openStore(flags);
            const limit = typeof flags.limit === "string" ? Number(flags.limit) : 20;
            const rows = store.recentRequests(limit);
            if (flags.json)
                console.log(JSON.stringify(rows, null, 2));
            else
                for (const r of rows) {
                    const who = r.answered_by ? `${r.answered_by} (${r.answered_by_role})` : "-";
                    const lat = r.latency_ms != null ? `${Math.round(r.latency_ms / 100) / 10}s` : "-";
                    console.log(`${fmtTime(r.created_at)}  ${r.id}  ${r.status.padEnd(9)} ${r.category.padEnd(12)} ${r.urgency.padEnd(8)} by ${who}  ${lat}${r.went_past_owner ? "  past-owner" : ""}${r.cached ? "  cached" : ""}\n    Q: ${r.question}${r.answer ? `\n    A: ${r.answer}` : ""}`);
                }
            store.close();
            return;
        }
        case "stats": {
            const store = openStore(flags);
            const s = store.stats();
            if (flags.json)
                console.log(JSON.stringify(s, null, 2));
            else {
                const answered = s.byStatus.answered ?? 0;
                const human = Object.values(s.byRole).reduce((a, b) => a + b, 0);
                const past = s.byCategory.reduce((a, c) => a + (c.past_owner ?? 0), 0);
                console.log(`requests: ${s.total}   answered: ${answered}   expired: ${s.byStatus.expired ?? 0}   pending: ${s.byStatus.pending ?? 0}`);
                console.log(`answered by: ${Object.entries(s.byRole).map(([k, v]) => `${k} ${v}`).join(", ") || "-"}`);
                console.log(`went past owner: ${past} of ${s.total}${s.total ? ` (${Math.round((past / s.total) * 100)}%)` : ""}; human answers: ${human}`);
                console.log("\ncategory        n  answered  past-owner  cached  median latency");
                for (const c of s.byCategory) {
                    const med = c.median_latency_ms != null ? `${Math.round(c.median_latency_ms / 1000)}s` : "-";
                    console.log(`${c.category.padEnd(14)} ${String(c.n).padStart(3)}  ${String(c.answered).padStart(8)}  ${String(c.past_owner).padStart(10)}  ${String(c.cached).padStart(6)}  ${med}`);
                }
            }
            store.close();
            return;
        }
        case "guard": {
            // Hook entry point: JSON on stdin, decision JSON on stdout. Never crash the agent's tool call.
            const chunks = [];
            for await (const c of process.stdin)
                chunks.push(c);
            let input;
            try {
                input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            }
            catch {
                return;
            }
            const mode = flags.mode === "deny" ? "deny" : "ask";
            const preset = typeof flags.preset === "string" ? flags.preset : process.env.ASK_EXPERT_PRESET;
            const res = guard(input, { mode, preset });
            if (res?.output)
                process.stdout.write(JSON.stringify(res.output) + "\n");
            return;
        }
        case "ask": {
            // Try the model ladder on one question from the terminal. No humans involved.
            const question = positional.join(" ").trim();
            if (!question)
                throw new Error('usage: ask-expert ask "question" [--context TEXT] [--mock]');
            const { config } = loadConfigOrDefault(typeof flags.config === "string" ? flags.config : undefined);
            const models = { ...config.models, enabled: true, mode: flags.mock ? "mock" : config.models.mode };
            const ladder = createLadder(models, undefined, { humansAvailable: true });
            const res = await ladder.run({ question, context: typeof flags.context === "string" ? flags.context : undefined, urgency: "normal", category: "database" });
            console.log(JSON.stringify({ decision: res.decision, tier: res.answeredBy?.tier, model: res.answeredBy?.model, confidence: res.answeredBy?.confidence, risk: res.answeredBy?.risk, reasons: res.reasons, matched_triggers: res.matchedTriggers, cost_usd: res.costUsd, answer: res.answer }, null, 2));
            return;
        }
        case "telemetry": {
            let enabled = false;
            try {
                enabled = loadConfig(typeof flags.config === "string" ? flags.config : undefined).config.telemetry.enabled;
            }
            catch {
                // fall through
            }
            const store = openStore(flags);
            console.log(`Telemetry is ${enabled ? "ON" : "OFF"} (set telemetry.enabled in your config). v0 has no endpoint and sends nothing.`);
            console.log("If enabled in a future version, only these anonymous category-level counts would be shared:");
            console.log(JSON.stringify(telemetryPreview(store), null, 2));
            store.close();
            return;
        }
        default:
            console.error(`Unknown command: ${cmd}\n`);
            console.log(HELP);
            process.exit(1);
    }
}
main().catch((e) => {
    console.error(`ask-expert: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
});
//# sourceMappingURL=cli.js.map