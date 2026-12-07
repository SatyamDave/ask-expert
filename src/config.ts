import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { ChainStep, Urgency } from "./types.js";

const personSchema = z.object({
  name: z.string().min(1),
  channel: z.string().default("telegram"),
  /** Channel address. For Telegram this is the numeric chat id. */
  address: z.union([z.string(), z.number()]).transform(String).optional(),
  categories: z.array(z.string()).optional(),
});

const timeoutsSchema = z.object({
  low: z.number().positive().default(1800),
  normal: z.number().positive().default(600),
  high: z.number().positive().default(180),
  critical: z.number().positive().default(60),
});

const riskSchema = z.enum(["low", "medium", "high"]);

export const modelsSchema = z.object({
  enabled: z.boolean().default(false),
  /** live = call the API. mock = offline deterministic answers (tests, demos). */
  mode: z.enum(["live", "mock"]).default("live"),
  /** Niche preset: prompts and always-human rules. */
  preset: z.string().default("postgres-migrations"),
  /** Any OpenAI-compatible endpoint. OpenRouter reaches every major model with one key. */
  base_url: z.string().default("https://openrouter.ai/api/v1"),
  /** Name of the env var holding the API key. The key itself never goes in config. */
  api_key_env: z.string().default("OPENROUTER_API_KEY"),
  cheap_model: z.string().default("anthropic/claude-haiku-5.5"),
  frontier_model: z.string().default("anthropic/claude-opus-5.5"),
  cheap_min_confidence: z.number().min(0).max(1).default(0.85),
  frontier_min_confidence: z.number().min(0).max(1).default(0.7),
  human_on_disagreement: z.boolean().default(true),
  cheap_max_risk: riskSchema.default("low"),
  human_risk: z.array(riskSchema).default(["high"]),
  /** Extra regexes that always go to a human, on top of the preset. */
  always_human_patterns: z.array(z.string()).default([]),
  max_tokens: z.number().int().positive().default(900),
  /** Only run the ladder for these categories. Empty means all. */
  categories: z.array(z.string()).default([]),
  /** Seconds before a model call is abandoned and the question goes to humans. */
  timeout_seconds: z.number().positive().default(90),
});

export type ModelsConfig = z.infer<typeof modelsSchema>;

export const configSchema = z.object({
  owner: personSchema,
  teammates: z.array(personSchema).default([]),
  experts: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.string().default("stub"),
      /** Free-form options passed to the provider. */
      options: z.record(z.string(), z.unknown()).default({}),
    })
    .default({ enabled: false, provider: "stub", options: {} }),
  escalation: z
    .object({
      /** Seconds to wait at each step before also asking the next one. */
      step_timeout_seconds: timeoutsSchema.default({ low: 1800, normal: 600, high: 180, critical: 60 }),
      /** Hard limit for the whole request, in seconds. */
      request_timeout_seconds: z.number().positive().default(7200),
    })
    .default({
      step_timeout_seconds: { low: 1800, normal: 600, high: 180, critical: 60 },
      request_timeout_seconds: 7200,
    }),
  channels: z
    .object({
      telegram: z
        .object({
          bot_token_env: z.string().default("TELEGRAM_BOT_TOKEN"),
          api_base: z.string().default("https://api.telegram.org"),
        })
        .default({ bot_token_env: "TELEGRAM_BOT_TOKEN", api_base: "https://api.telegram.org" }),
      cli: z
        .object({ poll_ms: z.number().positive().default(300) })
        .default({ poll_ms: 300 }),
    })
    .default({
      telegram: { bot_token_env: "TELEGRAM_BOT_TOKEN", api_base: "https://api.telegram.org" },
      cli: { poll_ms: 300 },
    }),
  cache: z
    .object({
      enabled: z.boolean().default(true),
      /** 0..1. Higher means only very close questions hit the cache. */
      threshold: z.number().min(0).max(1).default(0.8),
      /** Ignore cached answers older than this many days. 0 means never. */
      max_age_days: z.number().min(0).default(90),
      /** Also reuse answers the model ladder gave. Off by default. */
      include_model_answers: z.boolean().default(false),
    })
    .default({ enabled: true, threshold: 0.8, max_age_days: 90, include_model_answers: false }),
  storage: z
    .object({ path: z.string().default("~/.ask-expert/ask-expert.db") })
    .default({ path: "~/.ask-expert/ask-expert.db" }),
  telemetry: z
    .object({ enabled: z.boolean().default(false) })
    .default({ enabled: false }),
  /** Model ladder tried before any human: cheap model, then frontier model. */
  models: modelsSchema.default(modelsSchema.parse({})),
});

export type Config = z.infer<typeof configSchema>;

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/** Replace ${VAR} with environment values so configs can stay secret free. */
function expandEnv(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, k: string) => process.env[k] ?? "");
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

export function parseConfig(raw: unknown): Config {
  return configSchema.parse(expandEnv(raw));
}

export function parseConfigText(text: string, format: "yaml" | "json" = "yaml"): Config {
  const raw = format === "json" ? JSON.parse(text) : parseYaml(text);
  return parseConfig(raw);
}

/** Search order: explicit path, $ASK_EXPERT_CONFIG, ./ask-expert.yaml, ~/.ask-expert/config.yaml */
export function findConfigPath(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env.ASK_EXPERT_CONFIG,
    "ask-expert.yaml",
    "ask-expert.yml",
    "ask-expert.json",
    join(homedir(), ".ask-expert", "config.yaml"),
    join(homedir(), ".ask-expert", "config.json"),
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    const p = resolve(expandHome(c));
    if (existsSync(p)) return p;
  }
  return undefined;
}

export function loadConfig(explicit?: string): { config: Config; path: string } {
  const path = findConfigPath(explicit);
  if (!path) {
    throw new Error(
      "No config found. Run `ask-expert init` or set ASK_EXPERT_CONFIG. Looked for ask-expert.yaml and ~/.ask-expert/config.yaml",
    );
  }
  const text = readFileSync(path, "utf8");
  const format = extname(path) === ".json" ? "json" : "yaml";
  return { config: parseConfigText(text, format), path };
}

/**
 * Zero-config defaults so `npx ask-expert` works with nothing set up:
 * the owner answers in a terminal (ask-expert pending / answer). The model
 * ladder stays off until ASK_EXPERT_MODELS=live (uses OPENROUTER_API_KEY)
 * or ASK_EXPERT_MODELS=mock, so nobody gets billed by surprise.
 */
export function defaultConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parseConfig({
    owner: { name: "You", channel: "cli" },
    models: {
      enabled: env.ASK_EXPERT_MODELS === "live" || env.ASK_EXPERT_MODELS === "mock",
      mode: env.ASK_EXPERT_MODELS === "mock" ? "mock" : "live",
      preset: env.ASK_EXPERT_PRESET ?? "postgres-migrations",
    },
  });
}

export function loadConfigOrDefault(explicit?: string, env: NodeJS.ProcessEnv = process.env): { config: Config; path: string } {
  if (explicit || findConfigPath()) return loadConfig(explicit);
  return { config: defaultConfig(env), path: "built-in defaults (no config file found)" };
}

/** Build the ordered routing chain for one request. */
export function buildChain(config: Config, category: string): ChainStep[] {
  const matches = (cats?: string[]) => !cats || cats.length === 0 || cats.includes(category);
  const chain: ChainStep[] = [
    { role: "owner", name: config.owner.name, via: config.owner.channel, address: config.owner.address },
  ];
  for (const t of config.teammates) {
    if (!matches(t.categories)) continue;
    chain.push({ role: "teammate", name: t.name, via: t.channel, address: t.address, categories: t.categories });
  }
  if (config.experts.enabled) {
    chain.push({ role: "expert", name: `expert:${config.experts.provider}`, via: config.experts.provider });
  }
  return chain;
}

export function stepTimeoutMs(config: Config, urgency: Urgency): number {
  return config.escalation.step_timeout_seconds[urgency] * 1000;
}
