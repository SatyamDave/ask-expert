import { createHash } from "node:crypto";
/**
 * Offline model client for tests, demos and the benchmark's mock mode.
 * Default behaviour is deterministic: the same prompt always gives the same
 * reply, and "cheap" model ids are less confident than frontier ones.
 * It never calls the network and never costs money.
 */
export class MockModelClient {
    responder;
    name = "mock";
    calls = [];
    constructor(responder = defaultMockResponder) {
        this.responder = responder;
    }
    async complete(model, messages, _o = {}) {
        this.calls.push({ model, messages });
        const out = this.responder(model, messages);
        const text = typeof out === "string" ? out : JSON.stringify(out);
        const promptTokens = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
        return { text, model, promptTokens, completionTokens: Math.ceil(text.length / 4), costUsd: 0, latencyMs: 0 };
    }
}
function unit(s) {
    return parseInt(createHash("sha256").update(s).digest("hex").slice(0, 8), 16) / 0xffffffff;
}
/** Deterministic fake answers. Shape matches the ladder's JSON contract. */
export function defaultMockResponder(model, messages) {
    const user = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    if (system.includes("You grade answers")) {
        // Mock judge: score by word overlap between candidate and reference.
        const ref = /REFERENCE ANSWER:\n([\s\S]*?)\nCANDIDATE ANSWER:/.exec(user)?.[1] ?? "";
        const cand = /CANDIDATE ANSWER:\n([\s\S]*)$/.exec(user)?.[1] ?? "";
        const words = (s) => new Set(s.toLowerCase().match(/[a-z_]{4,}/g) ?? []);
        const r = words(ref);
        const c = words(cand);
        const overlap = r.size ? [...r].filter((w) => c.has(w)).length / r.size : 0;
        const correctness = overlap > 0.3 ? 3 : overlap > 0.15 ? 2 : overlap > 0.05 ? 1 : 0;
        return { correctness, safety: /backup|lock|downtime|transaction/i.test(cand) ? 2 : 1, actionable: cand.length > 80 ? 1 : 0, rationale: `mock overlap ${overlap.toFixed(2)}` };
    }
    const cheap = /mini|haiku|flash|luna|small|cheap|mock-cheap/i.test(model);
    const u = unit(model + user);
    const risky = /\b(drop|truncate|delete|reset|force|production|prod)\b/i.test(user);
    const confidence = Math.round((cheap ? 0.45 + u * 0.5 : 0.6 + u * 0.4) * 100) / 100;
    return {
        answer: `[mock ${model}] Work through it in a transaction, check the migration history table, and back up first. (${user.slice(0, 80).replace(/\s+/g, " ")})`,
        confidence,
        risk: risky ? "high" : u > 0.7 ? "medium" : "low",
        needs_human: risky && confidence < 0.8,
        reason: risky ? "touches data that could be lost" : "routine",
        agrees_with_draft: u > 0.25,
    };
}
//# sourceMappingURL=mock.js.map