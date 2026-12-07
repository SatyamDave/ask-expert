#!/usr/bin/env node
// ask-expert guard, standalone copy for the Claude Code plugin and Cursor hooks.
// No dependencies, so it runs straight from a git checkout without a build.
// Keep PATTERNS and normalizeCommand in sync with src/ladder/destructive.ts (a test checks this).
// Reads the hook JSON on stdin. Prints a decision only when a command is destructive.
// ASK_EXPERT_GUARD_MODE=deny to block outright instead of asking.

export const PATTERNS = [
  // SQL
  String.raw`\bdrop\s+(table|column|schema|database|type|owned|materialized\s+view|view)\b`,
  String.raw`\btruncate\b`,
  // DELETE with no WHERE in the same statement (stops at ; , end of line, && or ||)
  String.raw`\bdelete\s+from\s+(?:only\s+)?[\w.$]+(?:\s*\.\s*[\w$]+)*(?:\s*\*)?(?:\s+(?:as\s+)?(?!(?:where|using|returning|cascade)\b)[\w$]+)?\s*(?:cascade\b\s*)?(?=$|[;\n|&)}])`,
  // Prisma
  String.raw`prisma\s+migrate\s+reset\b`,
  String.raw`prisma\s+db\s+push\b[^;\n]*--(force-reset|accept-data-loss)`,
  String.raw`--accept-data-loss`,
  // Drizzle
  String.raw`drizzle-kit\s+push\b[^;\n]*--force`,
  String.raw`--shadow-database-url`,
  // Supabase
  String.raw`\bsupabase\b[^;\n]*\bdb\s+reset\b`,
  // Other migration tools
  String.raw`\b(alembic|knex|rails|rake|django|flyway)\b[^;\n]*\b(downgrade|rollback|clean|reset|flush)\b`,
  String.raw`\bdropdb\b`,
  // Production targets
  String.raw`\b(prod|production)\b[^\n]*\b(database|db|migrat)`,
];

export function normalizeCommand(cmd) {
  return cmd
    .replace(/\\(["'`$\\])/g, "$1")
    .replace(/["'`]/g, " ")
    .replace(/\\\n/g, " ");
}

export function decide(input, mode = "ask") {
  const claude = input && input.tool_input && typeof input.tool_input.command === "string";
  const command = claude ? input.tool_input.command : input && typeof input.command === "string" ? input.command : undefined;
  if (!command) return undefined;
  const normalized = normalizeCommand(command);
  const hit = PATTERNS.some((p) => new RegExp(p, "im").test(normalized));
  if (!hit) return undefined;
  const agent =
    "ask-expert guard: this command can destroy data (Postgres schema migrations). Before running it, call the ask_expert tool " +
    "with the exact command, which database it targets (local, staging or production), and why it is needed. Only continue if a human approves.";
  const user = `ask-expert guard flagged a destructive migration command: ${command.slice(0, 200)}`;
  return claude
    ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: mode, permissionDecisionReason: mode === "deny" ? agent : `${user}. ${agent}` } }
    : { permission: mode, user_message: user, agent_message: agent };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    try {
      const out = decide(JSON.parse(raw || "{}"), process.env.ASK_EXPERT_GUARD_MODE === "deny" ? "deny" : "ask");
      if (out) process.stdout.write(JSON.stringify(out) + "\n");
    } catch {
      // Never break the agent's tool call because of a bad payload.
    }
  });
}
