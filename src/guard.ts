import { getPreset } from "./ladder/presets.js";
import { matchTriggers } from "./ladder/ladder.js";

/**
 * Shell-command guard for coding agents. Wire it as a Claude Code PreToolUse
 * hook (matcher "Bash") or a Cursor beforeShellExecution hook. When a command
 * matches a destructive migration pattern, the agent is stopped and told to
 * get a human answer through ask_expert first. Anything else passes silently.
 */

export type GuardMode = "ask" | "deny";
export type GuardFormat = "claude" | "cursor";

export interface GuardResult {
  matched: string[];
  command: string;
  format: GuardFormat;
  /** JSON to print on stdout, or undefined to stay silent (allow). */
  output?: Record<string, unknown>;
}

export function extractCommand(input: unknown): { command: string; format: GuardFormat } | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  const ti = o.tool_input as Record<string, unknown> | undefined;
  if (ti && typeof ti.command === "string") return { command: ti.command, format: "claude" };
  if (typeof o.command === "string") return { command: o.command, format: "cursor" };
  return undefined;
}

export function guard(input: unknown, opts: { preset?: string; mode?: GuardMode; extraPatterns?: string[] } = {}): GuardResult | undefined {
  const cmd = extractCommand(input);
  if (!cmd) return undefined;
  const preset = getPreset(opts.preset ?? "postgres-migrations");
  const matched = matchTriggers([...preset.alwaysHuman, ...(opts.extraPatterns ?? [])], cmd.command);
  const res: GuardResult = { matched, command: cmd.command, format: cmd.format };
  if (matched.length === 0) return res;
  const mode = opts.mode ?? "ask";
  const agentMsg =
    `ask-expert guard: this command can destroy data (${preset.title}). Before running it, call the ask_expert tool ` +
    `with the exact command, which database it targets (local, staging or production), and why it is needed. ` +
    `Only continue if a human approves.`;
  const userMsg = `ask-expert guard flagged a destructive migration command: ${cmd.command.slice(0, 200)}`;
  res.output =
    cmd.format === "claude"
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: mode, permissionDecisionReason: mode === "deny" ? agentMsg : `${userMsg}. ${agentMsg}` } }
      : { permission: mode, user_message: userMsg, agent_message: agentMsg };
  return res;
}
