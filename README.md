# ask-expert

**Your coding agent should not be the last line of defense for your database.**

ask-expert is an open-source MCP server and Claude Code plugin for teams that let AI agents touch Postgres schema migrations.

- **Guard.** Destructive migration commands (`prisma migrate reset`, `prisma db push --force-reset`, `supabase db reset`, `drizzle-kit push --force`, `DROP TABLE`, `TRUNCATE`, `DELETE FROM` with no `WHERE`, `alembic downgrade`, a shadow DB URL pointed at prod), including when wrapped in `psql -c "..."`, `npx`, `bunx`, `pnpm dlx` or env prefixes, stop and wait for a human.
- **Ladder.** Routine migration questions go cache, then a cheap model, then a frontier model. Only the hard or risky ones reach you.
- **Human.** You answer on Telegram or in a terminal. Teammates next. A vetted Postgres expert last (hosted tier).

Works with Claude Code, Cursor, Codex, and any MCP client. Prisma, Drizzle, Alembic, Rails, Django, TypeORM, Knex, Flyway, Supabase.

## Why

Agents with database access have wiped real databases this year:

- Claude Code ran `drizzle-kit push --force` on a production Postgres and wiped 60+ tables. ([GitHub issue](https://github.com/anthropics/claude-code/issues/27063))
- A Cursor agent deleted PocketOS's production database and its backups while working on a staging task. ([O'Reilly](https://www.oreilly.com/radar/when-an-agent-deletes-the-production-database/))
- An agent ran `prisma migrate diff` with the production URL as the shadow database, and Prisma reset it. Single-source report. ([write-up](https://www.manifold.security/incidents/anthropic-supabase-prisma-wipe-2026))

The first and third commands match the guard's patterns. The second went through a cloud API token, which is why the guard is one layer, not the only one: keep prod credentials away from agents.

## Install

> **npm package coming soon.** Until it is published, install from GitHub. The compiled CLI is committed in `dist/`, so a clone runs with plain `node`.

```bash
git clone https://github.com/SatyamDave/ask-expert.git ~/ask-expert
cd ~/ask-expert && npm install --omit=dev
```

**Claude Code (plugin: guard + tool + skill)**

```bash
/plugin install ask-expert --marketplace SatyamDave/ask-expert
```

The plugin runs the server from its own checkout and the guard from `hooks/guard.mjs`. No npm package needed.

**Any MCP client (tool only)**

```bash
claude mcp add ask-expert -- node ~/ask-expert/dist/cli.js serve
```

Cursor (`.cursor/mcp.json` + guard in `.cursor/hooks.json`) and Codex (`config.toml`): see [`examples/configs`](examples/configs).

Zero config works. Questions land in your terminal:

```bash
node ~/ask-expert/dist/cli.js pending                  # see what the agent asked
node ~/ask-expert/dist/cli.js answer ae_123 "Yes, staging only"
```

Node 22.13+. No native deps.

## The ladder

```
agent ─ask_expert─▶ cache ─▶ cheap model ─▶ frontier model ─▶ you ─▶ teammates ─▶ expert
                     │           │                │
                     └─ answer if confident, low risk, models agree ─▶ back to agent
```

A question goes to a human when any of these is true:

- It matches a destructive pattern (cheap model skipped).
- A model rates the risk `high` or says it needs a human.
- The frontier model is unsure (below `frontier_min_confidence`).
- The frontier model disagrees with the cheap draft.

The human sees the best model draft and why it escalated. Model answers are labeled `answered_by_role: "model"` so the agent knows no human checked them. They are not cached by default.

Turn it on:

```bash
export ASK_EXPERT_MODELS=live           # or mock for offline
export OPENROUTER_API_KEY=sk-or-...     # any OpenAI-compatible endpoint works
node ~/ask-expert/dist/cli.js ask "Prisma P3005: schema is not empty on migrate deploy. Safe fix?"
```

Defaults: `anthropic/claude-haiku-5.5` then `anthropic/claude-opus-5.5` via OpenRouter. Change both in config.

## Guard

The plugin installs a `PreToolUse` hook on Bash. Safe commands pass silently. Destructive ones get an "ask" prompt and the agent is told to call `ask_expert` with the target database and the reason. Set `ASK_EXPERT_GUARD_MODE=deny` to block outright.

Patterns live in [`src/ladder/destructive.ts`](src/ladder/destructive.ts) (copied into [`hooks/guard.mjs`](hooks/guard.mjs) for the plugin). Test one:

```bash
echo '{"tool_input":{"command":"npx prisma migrate reset"}}' | node hooks/guard.mjs
```

## Config

Optional. `ask-expert init` writes `~/.ask-expert/config.yaml`. Full example: [`ask-expert.example.yaml`](ask-expert.example.yaml).

```yaml
owner:     { name: You, channel: telegram, address: "123456789" }
teammates: [{ name: Priya, channel: telegram, address: "987654321", categories: [database] }]
models:
  enabled: true
  preset: postgres-migrations
  cheap_model: anthropic/claude-haiku-5.5
  frontier_model: anthropic/claude-opus-5.5
  cheap_min_confidence: 0.85
  frontier_min_confidence: 0.7
  human_on_disagreement: true
experts:   { enabled: false, provider: hosted }
```

Telegram setup: message [@BotFather](https://t.me/BotFather), `/newbot`, export `TELEGRAM_BOT_TOKEN`, send your bot `/start`, run `ask-expert telegram-whoami` for your chat id.

## Tools

| Tool | What it does |
| --- | --- |
| `ask_expert(question, context?, urgency?, category?, options?, wait_seconds?, allow_cache?, allow_models?)` | Ask. Returns a `request_id`, or blocks up to `wait_seconds`. |
| `get_answer(request_id, wait_seconds?)` | Poll. |
| `cancel_request(request_id)` | Cancel. Humans are told. |

## Benchmark

150 real migration questions from Stack Overflow, each with its accepted answer and source URL, in [`bench/data/questions.jsonl`](bench/data/questions.jsonl). Three arms: one frontier model, the two-tier router, and the router plus a human flag. Human answers are never faked.

```bash
npm run bench                                   # offline mock, free, tests the pipeline
OPENROUTER_API_KEY=... npm run bench:live       # real models, hard cap $15
```

No live results published yet. See [`bench/README.md`](bench/README.md).

## Hosted expert tier

Open source stays free. A hosted tier adds vetted Postgres experts as the last step of the chain. Not live yet. Design in [`hosted/`](hosted).

## CLI

```text
ask-expert [serve]            MCP server on stdio
ask-expert ask <question>     Run the ladder once  [--context TEXT] [--mock]
ask-expert guard              Hook for Claude Code / Cursor  [--mode ask|deny]
ask-expert init [--local]     Write a starter config
ask-expert doctor             Check config, ladder, Telegram
ask-expert pending | answer   Answer from a terminal
ask-expert log | stats        Local SQLite log
```

## Privacy

Everything runs locally. SQLite log on your disk. No telemetry unless you turn it on, and nothing is sent even then. Model calls go only to the endpoint you configure.

## Development

```bash
npm install && npm test && npm run typecheck
npm run example        # end-to-end demo over stdio
```

## License

MIT
