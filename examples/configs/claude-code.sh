# Claude Code, full plugin (guard hook + ask_expert tool + migration-safety skill):
#   /plugin install ask-expert --marketplace SatyamDave/ask-expert
# Tool only:
claude mcp add ask-expert --scope user \
  -e ASK_EXPERT_MODELS=live -e OPENROUTER_API_KEY="$OPENROUTER_API_KEY" \
  -- node ~/ask-expert/dist/cli.js serve
