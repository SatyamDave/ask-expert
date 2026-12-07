# Anthropic directory submission (plugin bundle)

Portal: claude.ai/directory/manage, then Submit new, then Plugin bundle.
Repo: https://github.com/SatyamDave/ask-expert (must be public before listing goes live)

**Name:** ask-expert
**Short description:** Stops destructive database migration commands until a human approves, and gives your agent an ask_expert tool.
**Long description:**
Coding agents run migration commands that can wipe a database: prisma migrate reset, drizzle-kit push --force, DROP TABLE, a shadow database URL pointed at prod. ask-expert adds three things:
- A guard hook that pauses those commands and tells the agent to get a human answer first.
- An ask_expert MCP tool. Routine questions go cache, cheap model, frontier model. Risky or uncertain ones go to you on Telegram or in a terminal, then teammates.
- A migration-safety skill that teaches the agent when to ask.
Runs locally. Open source, MIT. Model ladder is off unless you turn it on with your own OpenRouter key.
**Category:** Developer tools
**Keywords:** database, migrations, postgres, prisma, drizzle, supabase, safety, human-in-the-loop
**Icon:** .claude-plugin/icon.png
**Pre-check:** `claude plugin validate . --strict`
