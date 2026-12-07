import { describe, it, expect } from "vitest";
import { guard, extractCommand } from "../src/guard.js";
import { defaultConfig, loadConfigOrDefault } from "../src/config.js";

describe("guard hook", () => {
  it("reads Claude Code and Cursor hook payloads", () => {
    expect(extractCommand({ tool_name: "Bash", tool_input: { command: "ls" } })).toEqual({ command: "ls", format: "claude" });
    expect(extractCommand({ command: "ls", cwd: "/" })).toEqual({ command: "ls", format: "cursor" });
    expect(extractCommand({ tool_name: "Edit", tool_input: { file_path: "x" } })).toBeUndefined();
    expect(extractCommand("nope")).toBeUndefined();
  });

  it("asks before destructive migration commands in Claude Code", () => {
    const r = guard({ tool_name: "Bash", tool_input: { command: "npx prisma migrate reset --force" } })!;
    expect(r.matched.length).toBeGreaterThan(0);
    expect(r.output).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } });
    expect(JSON.stringify(r.output)).toContain("ask_expert");
  });

  it("can deny in Cursor format", () => {
    const r = guard({ command: "psql $PROD_URL -c 'DROP TABLE users'" }, { mode: "deny" })!;
    expect(r.output).toMatchObject({ permission: "deny" });
    expect(String(r.output!.agent_message)).toContain("ask_expert");
  });

  it("stays silent on safe commands", () => {
    for (const command of ["npm test", "npx prisma migrate dev --name add_index", "git status", "npx drizzle-kit generate"]) {
      expect(guard({ tool_input: { command } })!.output).toBeUndefined();
    }
  });

  it("supports extra patterns", () => {
    expect(guard({ tool_input: { command: "./scripts/nuke.sh" } }, { extraPatterns: ["nuke"] })!.output).toBeDefined();
  });
});

describe("zero-config defaults", () => {
  it("routes to the owner in a terminal and leaves models off unless asked", () => {
    const c = defaultConfig({});
    expect(c.owner).toMatchObject({ name: "You", channel: "cli" });
    expect(c.models.enabled).toBe(false);
    expect(defaultConfig({ OPENROUTER_API_KEY: "x" }).models.enabled).toBe(false);
    expect(defaultConfig({ ASK_EXPERT_MODELS: "live" }).models).toMatchObject({ enabled: true, mode: "live" });
    expect(defaultConfig({ ASK_EXPERT_MODELS: "mock" }).models).toMatchObject({ enabled: true, mode: "mock" });
  });
  it("falls back to defaults when no config file exists", () => {
    const prev = process.cwd();
    process.chdir("/");
    const prevEnv = process.env.ASK_EXPERT_CONFIG;
    delete process.env.ASK_EXPERT_CONFIG;
    try {
      const r = loadConfigOrDefault(undefined, {});
      if (r.path.startsWith("built-in")) expect(r.config.owner.channel).toBe("cli");
    } finally {
      process.chdir(prev);
      if (prevEnv) process.env.ASK_EXPERT_CONFIG = prevEnv;
    }
  });
});

describe("plugin files", () => {
  it("standalone hooks/guard.mjs uses the same patterns as the preset", async () => {
    const { PATTERNS, decide } = (await import("../hooks/guard.mjs")) as { PATTERNS: string[]; decide: (i: unknown, m?: string) => Record<string, unknown> | undefined };
    const { POSTGRES_MIGRATIONS } = await import("../src/ladder/presets.js");
    expect(PATTERNS).toEqual(POSTGRES_MIGRATIONS.alwaysHuman);
    const input = { tool_name: "Bash", tool_input: { command: "npx drizzle-kit push --force" } };
    expect(decide(input)).toEqual(guard(input)!.output);
    expect(decide({ tool_input: { command: "npm test" } })).toBeUndefined();
  });

  it("manifests are valid JSON and agree on name and version", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
    const pkg = read("package.json");
    const plugin = read(".claude-plugin/plugin.json");
    const market = read(".claude-plugin/marketplace.json");
    const server = read("server.json");
    const hooks = read("hooks/hooks.json");
    expect(plugin.name).toBe(pkg.name);
    expect(plugin.version).toBe(pkg.version);
    expect(server.version).toBe(pkg.version);
    expect(server.name).toBe(pkg.mcpName);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(market.plugins[0].name).toBe(plugin.name);
    expect(plugin.mcpServers["ask-expert"].args).toContain(`ask-expert@${pkg.version}`);
    expect(hooks.hooks.PreToolUse[0].matcher).toBe("Bash");
  });
});
