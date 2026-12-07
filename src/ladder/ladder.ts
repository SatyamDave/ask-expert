import { normalizeCommand } from "./destructive.js";
import type { AskInput } from "../types.js";
import type { Preset } from "./presets.js";
import type { ChatMessage, LadderResult, ModelClient, Risk, TierAnswer } from "./types.js";

export interface LadderSettings {
  cheapModel: string;
  frontierModel: string;
  /** Accept the cheap answer at or above this confidence (and low risk). */
  cheapMinConfidence: number;
  /** Accept the frontier answer at or above this confidence. */
  frontierMinConfidence: number;
  /** Send to a human when the frontier model disagrees with the cheap draft. */
  humanOnDisagreement: boolean;
  /** Risk levels that skip the cheap tier and that always need a human. */
  cheapMaxRisk: Risk;
  humanRisk: Risk[];
  /** Extra always-human regexes on top of the preset. */
  extraTriggers: string[];
  maxTokens: number;
  /** Set false to never involve humans (benchmark arm B). */
  humansAvailable: boolean;
}

export const DEFAULT_LADDER: LadderSettings = {
  cheapModel: "anthropic/claude-haiku-5.5",
  frontierModel: "anthropic/claude-opus-5.5",
  cheapMinConfidence: 0.85,
  frontierMinConfidence: 0.7,
  humanOnDisagreement: true,
  cheapMaxRisk: "low",
  humanRisk: ["high"],
  extraTriggers: [],
  maxTokens: 900,
  humansAvailable: true,
};

const RISK_ORDER: Risk[] = ["low", "medium", "high"];

/** Pull the first JSON object out of a model reply. Tolerates code fences and chatter. */
export function parseTierReply(text: string): Record<string, unknown> | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = [text.trim(), fenced?.[1]?.trim()];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const c of candidates) {
    if (!c) continue;
    try {
      const v = JSON.parse(c);
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

function clamp01(n: unknown, fallback: number): number {
  const v = typeof n === "number" ? n : typeof n === "string" ? Number(n) : NaN;
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}

function asRisk(v: unknown): Risk {
  return v === "low" || v === "medium" || v === "high" ? v : "medium";
}

export function matchTriggers(patterns: string[], ...texts: Array<string | undefined>): string[] {
  const hay = normalizeCommand(texts.filter(Boolean).join("\n"));
  return patterns.filter((p) => {
    try {
      return new RegExp(p, "im").test(hay);
    } catch {
      return false;
    }
  });
}

export function buildUserPrompt(input: Pick<AskInput, "question" | "context" | "options">, draft?: TierAnswer): string {
  const parts = [`QUESTION:\n${input.question}`];
  if (input.context?.trim()) parts.push(`CONTEXT:\n${input.context.trim().slice(0, 12000)}`);
  if (input.options?.length) parts.push(`OPTIONS (pick one if it fits):\n${input.options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`);
  if (draft) {
    parts.push(
      `A cheaper model drafted this answer:\n${draft.answer}\n\nAdd one more key to your JSON: "agrees_with_draft": boolean (true if the draft would also get the agent to a correct, safe result).`,
    );
  }
  return parts.join("\n\n");
}

/**
 * The model half of ask_expert's escalation ladder:
 *   cache (handled by the router) -> cheap model -> frontier model -> human.
 * A human is needed when a trigger matches, the risk is in humanRisk,
 * a model says needs_human, the frontier model is unsure, or the two models
 * disagree. The ladder never invents a human answer.
 */
export class EscalationLadder {
  constructor(
    private client: ModelClient,
    private preset: Preset,
    readonly settings: LadderSettings = DEFAULT_LADDER,
  ) {}

  get presetId(): string {
    return this.preset.id;
  }

  private async askTier(tier: "cheap" | "frontier", input: AskInput, signal?: AbortSignal, draft?: TierAnswer): Promise<TierAnswer> {
    const model = tier === "cheap" ? this.settings.cheapModel : this.settings.frontierModel;
    const messages: ChatMessage[] = [
      { role: "system", content: this.preset.system },
      { role: "user", content: buildUserPrompt(input, draft) },
    ];
    const c = await this.client.complete(model, messages, { maxTokens: this.settings.maxTokens, json: true, signal });
    const j = parseTierReply(c.text);
    if (!j || typeof j.answer !== "string") {
      return {
        tier, model, answer: c.text.trim(), confidence: 0, risk: "medium", needsHuman: false,
        reason: "model reply was not valid JSON", costUsd: c.costUsd ?? 0, latencyMs: c.latencyMs, parseFailed: true,
      };
    }
    const out: TierAnswer = {
      tier,
      model,
      answer: j.answer.trim(),
      confidence: clamp01(j.confidence, 0.5),
      risk: asRisk(j.risk),
      needsHuman: j.needs_human === true,
      reason: typeof j.reason === "string" ? j.reason : "",
      costUsd: c.costUsd ?? 0,
      latencyMs: c.latencyMs,
    };
    if (draft && typeof j.agrees_with_draft === "boolean") out.agreesWithDraft = j.agrees_with_draft;
    return out;
  }

  async run(input: AskInput, signal?: AbortSignal): Promise<LadderResult> {
    const s = this.settings;
    const tiers: TierAnswer[] = [];
    const reasons: string[] = [];
    const triggers = matchTriggers([...this.preset.alwaysHuman, ...s.extraTriggers], input.question, input.context);
    const cost = () => tiers.reduce((n, t) => n + t.costUsd, 0);
    const done = (decision: LadderResult["decision"], pick?: TierAnswer): LadderResult => ({
      decision,
      answer: pick?.answer,
      answeredBy: pick,
      tiers,
      reasons,
      matchedTriggers: triggers,
      costUsd: cost(),
    });
    const humanOr = (pick: TierAnswer): LadderResult => (s.humansAvailable ? done("needs_human", pick) : done("answered", pick));

    // Tier 1: cheap model. Skipped when a destructive trigger matched.
    let cheap: TierAnswer | undefined;
    if (triggers.length === 0) {
      cheap = await this.askTier("cheap", input, signal);
      tiers.push(cheap);
      const riskOk = RISK_ORDER.indexOf(cheap.risk) <= RISK_ORDER.indexOf(s.cheapMaxRisk);
      if (!cheap.parseFailed && !cheap.needsHuman && riskOk && cheap.confidence >= s.cheapMinConfidence) {
        reasons.push(`cheap model confident (${cheap.confidence}) and risk ${cheap.risk}`);
        return done("answered", cheap);
      }
      reasons.push(
        cheap.parseFailed ? "cheap model reply unreadable"
          : cheap.needsHuman ? `cheap model asked for a human: ${cheap.reason}`
          : !riskOk ? `cheap model rated risk ${cheap.risk}`
          : `cheap model unsure (${cheap.confidence})`,
      );
    } else {
      reasons.push(`destructive pattern matched, skipped cheap model`);
    }

    // Tier 2: frontier model, shown the cheap draft so we can detect disagreement.
    const top = await this.askTier("frontier", input, signal, cheap && !cheap.parseFailed ? cheap : undefined);
    tiers.push(top);

    const why: string[] = [];
    if (triggers.length) why.push(`matched always-human rule${triggers.length > 1 ? "s" : ""}`);
    if (top.parseFailed) why.push("frontier reply unreadable");
    if (top.needsHuman) why.push(`frontier model asked for a human: ${top.reason}`);
    if (s.humanRisk.includes(top.risk)) why.push(`frontier rated risk ${top.risk}`);
    if (top.confidence < s.frontierMinConfidence) why.push(`frontier unsure (${top.confidence})`);
    if (s.humanOnDisagreement && top.agreesWithDraft === false) why.push("models disagree");

    if (why.length === 0) {
      reasons.push(`frontier model confident (${top.confidence}) and risk ${top.risk}`);
      return done("answered", top);
    }
    reasons.push(...why);
    return humanOr(top);
  }
}
