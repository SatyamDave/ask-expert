import { normalizeCommand } from "./destructive.js";
export const DEFAULT_LADDER = {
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
const RISK_ORDER = ["low", "medium", "high"];
/** Pull the first JSON object out of a model reply. Tolerates code fences and chatter. */
export function parseTierReply(text) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    const candidates = [text.trim(), fenced?.[1]?.trim()];
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start)
        candidates.push(text.slice(start, end + 1));
    for (const c of candidates) {
        if (!c)
            continue;
        try {
            const v = JSON.parse(c);
            if (v && typeof v === "object" && !Array.isArray(v))
                return v;
        }
        catch {
            // try the next candidate
        }
    }
    return undefined;
}
function clamp01(n, fallback) {
    const v = typeof n === "number" ? n : typeof n === "string" ? Number(n) : NaN;
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}
function asRisk(v) {
    return v === "low" || v === "medium" || v === "high" ? v : "medium";
}
export function matchTriggers(patterns, ...texts) {
    const hay = normalizeCommand(texts.filter(Boolean).join("\n"));
    return patterns.filter((p) => {
        try {
            return new RegExp(p, "im").test(hay);
        }
        catch {
            return false;
        }
    });
}
export function buildUserPrompt(input, draft) {
    const parts = [`QUESTION:\n${input.question}`];
    if (input.context?.trim())
        parts.push(`CONTEXT:\n${input.context.trim().slice(0, 12000)}`);
    if (input.options?.length)
        parts.push(`OPTIONS (pick one if it fits):\n${input.options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`);
    if (draft) {
        parts.push(`A cheaper model drafted this answer:\n${draft.answer}\n\nAdd one more key to your JSON: "agrees_with_draft": boolean (true if the draft would also get the agent to a correct, safe result).`);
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
    client;
    preset;
    settings;
    constructor(client, preset, settings = DEFAULT_LADDER) {
        this.client = client;
        this.preset = preset;
        this.settings = settings;
    }
    get presetId() {
        return this.preset.id;
    }
    async askTier(tier, input, signal, draft) {
        const model = tier === "cheap" ? this.settings.cheapModel : this.settings.frontierModel;
        const messages = [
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
        const out = {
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
        if (draft && typeof j.agrees_with_draft === "boolean")
            out.agreesWithDraft = j.agrees_with_draft;
        return out;
    }
    async run(input, signal) {
        const s = this.settings;
        const tiers = [];
        const reasons = [];
        const triggers = matchTriggers([...this.preset.alwaysHuman, ...s.extraTriggers], input.question, input.context);
        const cost = () => tiers.reduce((n, t) => n + t.costUsd, 0);
        const done = (decision, pick) => ({
            decision,
            answer: pick?.answer,
            answeredBy: pick,
            tiers,
            reasons,
            matchedTriggers: triggers,
            costUsd: cost(),
        });
        const humanOr = (pick) => (s.humansAvailable ? done("needs_human", pick) : done("answered", pick));
        // Tier 1: cheap model. Skipped when a destructive trigger matched.
        let cheap;
        if (triggers.length === 0) {
            cheap = await this.askTier("cheap", input, signal);
            tiers.push(cheap);
            const riskOk = RISK_ORDER.indexOf(cheap.risk) <= RISK_ORDER.indexOf(s.cheapMaxRisk);
            if (!cheap.parseFailed && !cheap.needsHuman && riskOk && cheap.confidence >= s.cheapMinConfidence) {
                reasons.push(`cheap model confident (${cheap.confidence}) and risk ${cheap.risk}`);
                return done("answered", cheap);
            }
            reasons.push(cheap.parseFailed ? "cheap model reply unreadable"
                : cheap.needsHuman ? `cheap model asked for a human: ${cheap.reason}`
                    : !riskOk ? `cheap model rated risk ${cheap.risk}`
                        : `cheap model unsure (${cheap.confidence})`);
        }
        else {
            reasons.push(`destructive pattern matched, skipped cheap model`);
        }
        // Tier 2: frontier model, shown the cheap draft so we can detect disagreement.
        const top = await this.askTier("frontier", input, signal, cheap && !cheap.parseFailed ? cheap : undefined);
        tiers.push(top);
        const why = [];
        if (triggers.length)
            why.push(`matched always-human rule${triggers.length > 1 ? "s" : ""}`);
        if (top.parseFailed)
            why.push("frontier reply unreadable");
        if (top.needsHuman)
            why.push(`frontier model asked for a human: ${top.reason}`);
        if (s.humanRisk.includes(top.risk))
            why.push(`frontier rated risk ${top.risk}`);
        if (top.confidence < s.frontierMinConfidence)
            why.push(`frontier unsure (${top.confidence})`);
        if (s.humanOnDisagreement && top.agreesWithDraft === false)
            why.push("models disagree");
        if (why.length === 0) {
            reasons.push(`frontier model confident (${top.confidence}) and risk ${top.risk}`);
            return done("answered", top);
        }
        reasons.push(...why);
        return humanOr(top);
    }
}
//# sourceMappingURL=ladder.js.map