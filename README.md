# ask_expert

**Let your AI agent ask a human when it is stuck, and get the answer back as a tool result.**

`ask_expert` is a small open-source [MCP](https://modelcontextprotocol.io) server. Any MCP agent (Claude Code, Cursor, Codex, your own) can call it with a question like *"Is this migration safe to run on prod?"* or *"Design A or B?"*. It pings you on Telegram first, then your teammates if you are busy, then (optionally) an expert provider. The first human reply goes straight back to the agent.

```
agent ──ask_expert──▶ you (Telegram) ──no answer in 3 min──▶ teammate ──▶ expert provider (stub)
   ▲                                                                           │
   └─────────────────────── first reply wins, returned as tool result ◀────────┘
```

Built for coding agents that need a senior engineer's sign-off before doing something risky.

- **Routing chain**: owner, then named teammates (optionally per category), then a pluggable expert provider. Escalates on timeout, scaled by urgency.
- **First reply wins**: after escalating, earlier people can still answer. Everyone else is told it is handled.
- **Telegram**: question with context, tap an option button or reply in thread.
- **CLI channel**: answer from a terminal, for testing or solo use.
- **Answer cache**: near-duplicate questions get the previous answer instantly, flagged `cached: true`.
- **Local log**: every request goes into SQLite (category, urgency, who answered, latency, whether it went past the owner). `ask-expert stats` summarizes it.
- **Private by default**: no accounts, no servers, no telemetry unless you turn it on (and v0 sends nothing even then).

## 2-minute quickstart

### 1. Install

Requires Node.js 22.13 or newer (uses the built-in `node:sqlite`, so there is nothing native to compile).

```bash
git clone <this repo> ask-expert && cd ask-expert
npm install && npm run build
npm link            # puts `ask-expert` on your PATH (optional)
ask-expert init     # writes ~/.ask-expert/config.yaml
```

Try it without Telegram first:

```bash
npm run example     # starts the MCP server, plays an agent, answers via the CLI channel
```

### 2. Create a Telegram bot

1. In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, pick a name. Copy the token.
2. Put it in your environment (never in the config file):
   ```bash
   export TELEGRAM_BOT_TOKEN=123456:ABC...
   ```
3. Open your new bot in Telegram and send `/start`.
4. Find your chat id and put it in `owner.address` in `~/.ask-expert/config.yaml`:
   ```bash
   ask-expert telegram-whoami
   # 123456789   private   yourname
   ```
5. Check everything:
   ```bash
   ask-expert doctor
   ```

Teammates do the same step 3 with your bot, then you add their chat ids under `teammates`.

### 3. Add it to your agent

**Claude Code**

```bash
claude mcp add ask-expert --scope user \
  -e TELEGRAM_BOT_TOKEN="$TELEGRAM_BOT_TOKEN" \
  -- node /path/to/ask-expert/dist/cli.js serve
```

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "ask-expert": {
      "command": "node",
      "args": ["/path/to/ask-expert/dist/cli.js", "serve"],
      "env": { "TELEGRAM_BOT_TOKEN": "${env:TELEGRAM_BOT_TOKEN}" }
    }
  }
}
```

**Codex** and others: see [`examples/configs`](examples/configs). If you ran `npm link`, you can use `"command": "ask-expert"` with no args.

Then drop [`examples/AGENTS.snippet.md`](examples/AGENTS.snippet.md) into your `AGENTS.md` or `CLAUDE.md` so the agent knows when to ask.

## Tools

| Tool | What it does |
| --- | --- |
| `ask_expert(question, context?, urgency?, category?, options?, wait_seconds?, allow_cache?)` | Creates a request. `wait_seconds: 0` (default) returns a `request_id` right away. `wait_seconds: 120` blocks up to 2 minutes for the answer. |
| `get_answer(request_id, wait_seconds?)` | Polls a request, optionally blocking. |
| `cancel_request(request_id)` | Cancels a pending request; humans are told no action is needed. |

`urgency` is `low`, `normal`, `high` or `critical`. `options` is 2 to 8 fixed choices shown as buttons.

Result shape:

```json
{
  "request_id": "ae_3f9c2a71b4",
  "status": "answered",
  "answer": "B: jobs queue + dead-letter",
  "selected_option": "B: jobs queue + dead-letter",
  "answered_by": "Priya (staff eng)",
  "answered_by_role": "teammate",
  "channel": "telegram",
  "latency_ms": 184233,
  "escalation_level": 1,
  "went_past_owner": true
}
```

`status` is `pending`, `answered`, `expired` or `cancelled`. Cache hits add `cached: true`, `cached_from` and `cache_similarity`.

### Example: a coding agent asks for sign-off

```jsonc
// agent calls:
{
  "name": "ask_expert",
  "arguments": {
    "question": "Is this migration safe to run on prod during business hours?",
    "context": "ALTER TABLE orders ADD COLUMN gift_note text NULL;\n-- Postgres 15, 12M rows, no default",
    "category": "database",
    "urgency": "high",
    "wait_seconds": 300
  }
}
```

```jsonc
// design choice with buttons:
{
  "name": "ask_expert",
  "arguments": {
    "question": "Design A or B for webhook retries?",
    "context": "A: in-process retry loop with backoff.\nB: push failures to the existing jobs queue with a dead-letter table.",
    "category": "architecture",
    "options": ["A: in-process retries", "B: jobs queue + dead-letter"]
  }
}
```

## Config

Search order: `--config PATH`, `$ASK_EXPERT_CONFIG`, `./ask-expert.yaml`, `~/.ask-expert/config.yaml`. YAML or JSON. `${VAR}` is expanded from the environment. Full example: [`ask-expert.example.yaml`](ask-expert.example.yaml).

```yaml
owner:     { name: You, channel: telegram, address: "123456789" }
teammates:
  - { name: Priya, channel: telegram, address: "987654321", categories: [database, security] }
  - { name: Local reviewer, channel: cli }
experts:   { enabled: false, provider: stub }
escalation:
  step_timeout_seconds: { low: 1800, normal: 600, high: 180, critical: 60 }
  request_timeout_seconds: 7200
cache:     { enabled: true, threshold: 0.8, max_age_days: 90 }
storage:   { path: ~/.ask-expert/ask-expert.db }
telemetry: { enabled: false }
```

How escalation works: the owner is asked. If nobody answers within the step timeout for that urgency, the next person in the chain is also asked, and so on. Earlier people can still answer. The first reply wins. If nobody answers before `request_timeout_seconds`, the request expires and the agent is told to proceed conservatively. If a step cannot be reached (no chat id, bad token), it is skipped immediately.

## CLI

```text
ask-expert [serve]                 Start the MCP server on stdio
ask-expert init [--local]          Write a starter config
ask-expert doctor                  Check config, chain and Telegram token
ask-expert telegram-whoami         Find chat ids that messaged your bot
ask-expert pending                 Questions waiting on the CLI channel
ask-expert answer <id> <text...>   Answer one  [--option N] [--as NAME]
ask-expert log [--limit N]         Recent requests
ask-expert stats [--json]          Categories, who answered, latency, past-owner rate
ask-expert telemetry               Telemetry status and exactly what would be shared
```

The CLI channel and the server share the SQLite file, so you can answer from any terminal while the agent waits.

## Answer cache

Before routing, the question is compared with earlier answered questions in the **same category** and with the **same option set**. Similarity is cosine over word and bigram counts; question text weighs 70%, context 30%, so the same question about very different code does not match. Hits return immediately with `cached: true` and nobody is pinged. Agents can pass `allow_cache: false` to force a fresh answer. Swap the scorer by passing any `Similarity` (`{ name, score(a, b) => 0..1 }`) to `Router`, for example an embedding model.

## Telemetry

**Off by default.** When enabled, only anonymous, category-level fields are recorded: category, urgency, final status, answering role (owner, teammate, expert), went past owner, cache hit, and a coarse latency bucket. Never question text, context, answers, names or addresses. v0 has no endpoint and sends nothing anywhere; `ask-expert telemetry` prints exactly what would be shared. The point is to learn, in aggregate, which kinds of questions agents need humans for.

## Extending

- **Channels** implement `Channel` (`src/types.ts`): `deliver(step, request, signal)` returns a promise of the human reply; optional `resolved()` tells the human how it ended. Telegram (`src/channels/telegram.ts`) is the reference. Slack and email are natural next ones.
- **Expert providers** implement `ExpertProvider`: `ask(request, signal)`. v0 ships only `StubExpertProvider`, which contacts nobody. It exists to test the last step of the chain and as a template.

## Development

```bash
npm test            # vitest: routing, escalation, cache, logging, channels, MCP
npm run typecheck
npm run example     # end-to-end demo over stdio with the CLI channel
npm run dev -- doctor
```

## Limitations (v0)

- Channels: Telegram and CLI only.
- Expert provider: stub only. No real expert network.
- Pending requests do not survive a server restart (they are marked expired; answered ones and the cache persist).
- Each agent session starts its own server process. Run one Telegram bot token per running server, or Telegram will split updates between them.
- Telegram questions are truncated around 2,800 characters of context.
- Cache similarity is lexical, not semantic.
- Telemetry has no endpoint yet.
- Some MCP clients time out long tool calls. Use async mode (`wait_seconds: 0` plus `get_answer`) or raise the client's tool timeout.

## License

MIT
