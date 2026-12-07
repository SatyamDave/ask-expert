import { getPreset } from "./ladder/presets.js";
import { matchTriggers } from "./ladder/ladder.js";
export function extractCommand(input) {
    if (!input || typeof input !== "object")
        return undefined;
    const o = input;
    const ti = o.tool_input;
    if (ti && typeof ti.command === "string")
        return { command: ti.command, format: "claude" };
    if (typeof o.command === "string")
        return { command: o.command, format: "cursor" };
    return undefined;
}
export function guard(input, opts = {}) {
    const cmd = extractCommand(input);
    if (!cmd)
        return undefined;
    const preset = getPreset(opts.preset ?? "postgres-migrations");
    const matched = matchTriggers([...preset.alwaysHuman, ...(opts.extraPatterns ?? [])], cmd.command);
    const res = { matched, command: cmd.command, format: cmd.format };
    if (matched.length === 0)
        return res;
    const mode = opts.mode ?? "ask";
    const agentMsg = `ask-expert guard: this command can destroy data (${preset.title}). Before running it, call the ask_expert tool ` +
        `with the exact command, which database it targets (local, staging or production), and why it is needed. ` +
        `Only continue if a human approves.`;
    const userMsg = `ask-expert guard flagged a destructive migration command: ${cmd.command.slice(0, 200)}`;
    res.output =
        cmd.format === "claude"
            ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: mode, permissionDecisionReason: mode === "deny" ? agentMsg : `${userMsg}. ${agentMsg}` } }
            : { permission: mode, user_message: userMsg, agent_message: agentMsg };
    return res;
}
//# sourceMappingURL=guard.js.map