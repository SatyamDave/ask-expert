# Directory listings (copy-paste)

Common fields:
- **Name:** ask-expert
- **One-liner (<=100 chars):** Coding agents ask before risky DB migrations: cheap model, frontier model, then a human.
- **Repo:** https://github.com/SatyamDave/ask-expert
- **Install:** `git clone https://github.com/SatyamDave/ask-expert && cd ask-expert && npm install --omit=dev`, then `node dist/cli.js serve` (npm package coming soon)
- **Transport:** stdio
- **License:** MIT
- **Language:** TypeScript
- **Tools:** ask_expert, get_answer, cancel_request
- **Env (all optional):** ASK_EXPERT_MODELS (off/live/mock), OPENROUTER_API_KEY, TELEGRAM_BOT_TOKEN
- **Tags:** database, postgres, migrations, prisma, drizzle, supabase, human-in-the-loop, safety

Description:
> Your coding agent should not be the last line of defense for your database. ask-expert gives agents an ask_expert tool for migration questions. Routine ones are answered by a cheap model, then a frontier model if needed. Destructive or uncertain ones (reset, force push, DROP, prod URLs) go to you on Telegram or in a terminal, then teammates. Includes a guard hook for Claude Code and Cursor that pauses destructive commands. Runs locally.

## Smithery (smithery.ai)
Sign in with GitHub, add server from repo. Local stdio server; config schema = the three env vars above.

## Glama (glama.ai/mcp/servers)
Auto-indexes public GitHub MCP repos. Claim it after it appears. Uses `server.json` / README.

## mcp.so
Submit form: name, repo URL, one-liner, description above.

## PulseMCP
Submit form (pulsemcp.com blocks automated fetches, check the form by hand).

## cursor.directory
MCP section, submit with the Cursor config from `examples/configs/cursor-mcp.json` and hooks from `examples/configs/cursor-hooks.json`.
