import type { ModelsConfig } from "../config.js";
import { EscalationLadder, DEFAULT_LADDER, type LadderSettings } from "./ladder.js";
import { MockModelClient } from "./mock.js";
import { OpenAICompatibleClient } from "./openai-compatible.js";
import { getPreset } from "./presets.js";
import type { ModelClient } from "./types.js";

export * from "./types.js";
export * from "./ladder.js";
export * from "./presets.js";
export { MockModelClient, defaultMockResponder } from "./mock.js";
export { OpenAICompatibleClient } from "./openai-compatible.js";

export function ladderSettings(m: ModelsConfig, over: Partial<LadderSettings> = {}): LadderSettings {
  return {
    ...DEFAULT_LADDER,
    cheapModel: m.cheap_model,
    frontierModel: m.frontier_model,
    cheapMinConfidence: m.cheap_min_confidence,
    frontierMinConfidence: m.frontier_min_confidence,
    humanOnDisagreement: m.human_on_disagreement,
    cheapMaxRisk: m.cheap_max_risk,
    humanRisk: m.human_risk,
    extraTriggers: m.always_human_patterns,
    maxTokens: m.max_tokens,
    ...over,
  };
}

/** Build a model client from config. Live mode needs the API key env var. */
export function createModelClient(m: ModelsConfig, env: NodeJS.ProcessEnv = process.env): ModelClient {
  if (m.mode === "mock") return new MockModelClient();
  const key = env[m.api_key_env];
  if (!key) throw new Error(`${m.api_key_env} is not set. Set it, or use models.mode: mock for offline runs.`);
  return new OpenAICompatibleClient({
    baseUrl: m.base_url,
    apiKey: key,
    headers: m.base_url.includes("openrouter.ai") ? { "X-Title": "ask-expert" } : undefined,
    timeoutMs: m.timeout_seconds * 1000,
  });
}

export function createLadder(m: ModelsConfig, client?: ModelClient, over: Partial<LadderSettings> = {}): EscalationLadder {
  return new EscalationLadder(client ?? createModelClient(m), getPreset(m.preset), ladderSettings(m, over));
}
