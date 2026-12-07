# Claude Code: register ask_expert as a user-level MCP server.
# Replace the path with where you cloned and built the repo.
claude mcp add ask-expert --scope user \
  -e TELEGRAM_BOT_TOKEN="$TELEGRAM_BOT_TOKEN" \
  -- node /path/to/ask-expert/dist/cli.js serve
