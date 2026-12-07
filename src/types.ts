/** Shared types for ask_expert. */

export type Urgency = "low" | "normal" | "high" | "critical";
export const URGENCIES: Urgency[] = ["low", "normal", "high", "critical"];

export type Role = "owner" | "teammate" | "expert" | "model";

export type RequestStatus = "pending" | "answered" | "expired" | "cancelled";

/** A question an agent wants a human to answer. */
export interface AskInput {
  question: string;
  context?: string;
  urgency: Urgency;
  category: string;
  /** Optional fixed choices. Humans can tap one or reply free text. */
  options?: string[];
  /** Set false to skip the answer cache for this request. */
  allowCache?: boolean;
  /** Set false to skip the model ladder and go straight to humans. */
  allowModels?: boolean;
}

export interface AskRequest extends AskInput {
  id: string;
  createdAt: number;
}

/** One person (or provider) in the routing chain. */
export interface ChainStep {
  role: Role;
  name: string;
  /** Channel name ("telegram", "cli") for humans, provider name for experts. */
  via: string;
  /** Channel specific address, e.g. a Telegram chat id. */
  address?: string;
  /** Optional category filter. Empty means every category. */
  categories?: string[];
}

/** What a human sent back. */
export interface HumanReply {
  text: string;
  /** Index into request.options when the human tapped a button. */
  optionIndex?: number;
  /** Display name of whoever answered, if the channel knows it. */
  responder?: string;
}

/** The answer an agent receives. */
export interface AnswerResult {
  request_id: string;
  status: RequestStatus;
  answer?: string;
  selected_option?: string;
  answered_by?: string;
  answered_by_role?: Role;
  channel?: string;
  latency_ms?: number;
  escalation_level?: number;
  went_past_owner?: boolean;
  cached?: boolean;
  cached_from?: string;
  cache_similarity?: number;
  note?: string;
  /** Set when the model ladder ran: which tier answered or why it went to a human. */
  ladder?: LadderSummary;
}

export interface LadderSummary {
  decision: "answered" | "needs_human" | "error";
  tier?: "cheap" | "frontier";
  model?: string;
  confidence?: number;
  risk?: string;
  reasons: string[];
  matched_triggers?: string[];
  cost_usd?: number;
  /** Best model draft, kept even when a human was asked. */
  draft?: string;
}

/**
 * A channel delivers a question to a human and resolves with their reply.
 * The promise must reject (or stay pending) once `signal` aborts.
 * When `signal` aborts the channel should tidy up (for example tell the human
 * the question was answered elsewhere).
 */
export interface Channel {
  readonly name: string;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  deliver(step: ChainStep, request: AskRequest, signal: AbortSignal, escalationNote?: string): Promise<HumanReply>;
  /** Optional hook so a channel can tell the human how it was resolved. */
  resolved?(step: ChainStep, request: AskRequest, outcome: ResolvedOutcome): Promise<void>;
}

export interface ResolvedOutcome {
  status: RequestStatus;
  answeredBy?: string;
  answeredByRole?: Role;
  bySelf: boolean;
}

/**
 * Pluggable expert provider. v0 ships only a stub. A real provider would
 * route to a vetted expert pool. No payments are part of this interface.
 */
export interface ExpertProvider {
  readonly name: string;
  ask(request: AskRequest, signal: AbortSignal): Promise<HumanReply>;
}

/** Pluggable text similarity for the answer cache. Returns 0..1. */
export interface Similarity {
  readonly name: string;
  score(a: string, b: string): number;
}
