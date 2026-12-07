/** Model side of the escalation ladder. */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionOptions {
  maxTokens?: number;
  temperature?: number;
  /** Ask the provider for a JSON object back when it supports it. */
  json?: boolean;
  signal?: AbortSignal;
}

export interface Completion {
  text: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** Cost in USD when the provider reports it (OpenRouter does). */
  costUsd?: number;
  latencyMs: number;
}

/** Anything that can answer a chat prompt. Live HTTP client or offline mock. */
export interface ModelClient {
  readonly name: string;
  complete(model: string, messages: ChatMessage[], opts?: CompletionOptions): Promise<Completion>;
}

export type Risk = "low" | "medium" | "high";

/** What a model tier returns after parsing its JSON reply. */
export interface TierAnswer {
  tier: "cheap" | "frontier";
  model: string;
  answer: string;
  confidence: number;
  risk: Risk;
  needsHuman: boolean;
  reason: string;
  /** Frontier only: does it agree with the cheap draft? */
  agreesWithDraft?: boolean;
  costUsd: number;
  latencyMs: number;
  /** True when the reply was not valid JSON and we fell back to raw text. */
  parseFailed?: boolean;
}

export type LadderDecision = "answered" | "needs_human";

export interface LadderResult {
  decision: LadderDecision;
  /** Best model answer we have, even when a human is still needed. */
  answer?: string;
  answeredBy?: TierAnswer;
  tiers: TierAnswer[];
  /** Why the ladder stopped where it did. Plain words, shown to humans. */
  reasons: string[];
  /** Patterns from config that forced a human, if any. */
  matchedTriggers: string[];
  costUsd: number;
}
