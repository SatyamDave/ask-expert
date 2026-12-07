import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { guard, extractCommand } from "../src/guard.js";
import { defaultConfig, loadConfigOrDefault } from "../src/config.js";
import { matchTriggers } from "../src/ladder/ladder.js";
import { POSTGRES_MIGRATIONS as POSTGRES } from "../src/ladder/presets.js";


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

describe("guard: destructive commands reported in outreach", () => {
  const flagged = [
    // Supabase
    "supabase db reset",
    "npx supabase db reset",
    "supabase db reset --linked",
    "supabase db reset --db-url $DATABASE_URL",
    "pnpm dlx supabase db reset",
    // Prisma db push
    "prisma db push --force-reset",
    "npx prisma db push --force-reset",
    "bunx prisma db push --force-reset",
    "pnpm dlx prisma db push --force-reset",
    "prisma db push --accept-data-loss",
    "npx prisma db push --skip-generate --accept-data-loss",
    "yarn prisma db push --accept-data-loss",
    // DELETE without WHERE, wrapped
    'psql -c "DELETE FROM users"',
    "psql -c 'DELETE FROM users'",
    'psql --command="delete from orders"',
    'echo "DELETE FROM users" | psql',
    'psql -c "DELETE FROM public.users"',
    'psql -c "DELETE FROM \\"Users\\""',
    "node -e \"client.query('DELETE FROM t')\"",
    // TRUNCATE / DROP wrapped
    'psql -c "TRUNCATE users"',
    'psql -c "DROP TABLE users"',
    "psql -c 'DROP DATABASE app'",
    // wrappers and env prefixes
    "DATABASE_URL=postgres://x npx prisma migrate reset",
    "PGPASSWORD=secret psql -h db -c 'TRUNCATE TABLE logs'",
    "bunx drizzle-kit push --force",
    "pnpm prisma migrate reset",
    "dropdb mydb",
  ];
  const safe = [
    "npm test",
    "npx prisma migrate dev --name add_index",
    "npx prisma db push",
    "supabase db push",
    "supabase migration new add_col",
    "npx drizzle-kit generate",
    'psql -c "SELECT * FROM users"',
    'psql -c "DELETE FROM users WHERE id = 1"',
    "psql -c 'DELETE FROM users WHERE id=1'",
    'psql -c "delete from sessions where expires_at < now()"',
    'psql -c "DELETE FROM users WHERE id=1" && echo "delete from"',
    "git status",
  ];

  it("flags destructive commands through every guard path", async () => {
    const { decide } = (await import("../hooks/guard.mjs")) as { decide: (i: unknown, m?: string) => unknown };
    for (const command of flagged) {
      expect(guard({ tool_input: { command } })!.matched, command).not.toHaveLength(0);
      expect(decide({ tool_input: { command } }), `plugin copy: ${command}`).toBeDefined();
      expect(guard({ command })!.output, `cursor: ${command}`).toBeDefined();
    }
  });

  it("lets safe commands through every guard path", async () => {
    const { decide } = (await import("../hooks/guard.mjs")) as { decide: (i: unknown, m?: string) => unknown };
    for (const command of safe) {
      expect(guard({ tool_input: { command } })!.output, command).toBeUndefined();
      expect(decide({ tool_input: { command } }), `plugin copy: ${command}`).toBeUndefined();
    }
  });

  it("ladder sends wrapped destructive commands to a human", () => {
    expect(matchTriggers(POSTGRES.alwaysHuman, 'Agent wants to run: psql -c "DELETE FROM users"')).not.toHaveLength(0);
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
    const { PATTERNS, decide, normalizeCommand: pluginNormalize } = (await import("../hooks/guard.mjs")) as {
      PATTERNS: string[];
      decide: (i: unknown, m?: string) => Record<string, unknown> | undefined;
      normalizeCommand: (c: string) => string;
    };
    const { POSTGRES_MIGRATIONS } = await import("../src/ladder/presets.js");
    const { normalizeCommand } = await import("../src/ladder/destructive.js");
    expect(PATTERNS).toEqual(POSTGRES_MIGRATIONS.alwaysHuman);
    for (const c of [`psql -c "DELETE FROM users"`, "psql -c 'TRUNCATE t'", 'echo \\"DROP TABLE x\\"', "plain"]) {
      expect(pluginNormalize(c)).toBe(normalizeCommand(c));
    }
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
    // Runs from the plugin checkout until the npm package is published.
    expect(plugin.mcpServers["ask-expert"]).toMatchObject({ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/dist/cli.js", "serve"] });
    expect(existsSync(new URL("../dist/cli.js", import.meta.url))).toBe(true);
    expect(hooks.hooks.PreToolUse[0].matcher).toBe("Bash");
  });
});
