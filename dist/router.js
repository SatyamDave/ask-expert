import { randomBytes } from "node:crypto";
import { buildChain, stepTimeoutMs } from "./config.js";
import { AnswerCache } from "./cache.js";
import { NoopTelemetry } from "./telemetry.js";
export function newRequestId() {
    return "ae_" + randomBytes(5).toString("hex");
}
export function rowToResult(row) {
    const r = { request_id: row.id, status: row.status };
    if (row.answer != null)
        r.answer = row.answer;
    if (row.selected_option != null)
        r.selected_option = row.selected_option;
    if (row.answered_by != null)
        r.answered_by = row.answered_by;
    if (row.answered_by_role != null)
        r.answered_by_role = row.answered_by_role;
    if (row.channel != null)
        r.channel = row.channel;
    if (row.latency_ms != null)
        r.latency_ms = row.latency_ms;
    if (row.escalation_level != null)
        r.escalation_level = row.escalation_level;
    if (row.status !== "pending")
        r.went_past_owner = Boolean(row.went_past_owner);
    if (row.cached) {
        r.cached = true;
        if (row.cached_from)
            r.cached_from = row.cached_from;
        if (row.cache_similarity != null)
            r.cache_similarity = Math.round(row.cache_similarity * 1000) / 1000;
    }
    if (row.note)
        r.note = row.note;
    if (row.ladder_json) {
        try {
            r.ladder = JSON.parse(row.ladder_json);
        }
        catch {
            // ignore a corrupt row
        }
    }
    return r;
}
/**
 * Routes a question down the chain: owner, then teammates, then the expert
 * provider. Each step gets a timeout based on urgency. When it passes, the
 * next person is also asked. Earlier people can still answer; the first
 * reply wins and everyone else is told it is resolved.
 */
export class Router {
    deps;
    channels = new Map();
    providers = new Map();
    inflight = new Map();
    cache;
    telemetry;
    log;
    constructor(deps) {
        this.deps = deps;
        for (const c of deps.channels)
            this.channels.set(c.name, c);
        for (const p of deps.providers ?? [])
            this.providers.set(p.name, p);
        this.cache = new AnswerCache(deps.store, deps.similarity, {
            threshold: deps.config.cache.threshold,
            maxAgeDays: deps.config.cache.max_age_days,
            includeModelAnswers: deps.config.cache.include_model_answers,
        });
        this.telemetry = deps.telemetry ?? new NoopTelemetry();
        this.log = deps.log ?? ((m) => process.stderr.write(`[ask_expert] ${m}\n`));
    }
    get config() {
        return this.deps.config;
    }
    /** Create a request. Returns immediately with a cached answer or a pending id. */
    submit(input) {
        const { store, config } = this.deps;
        const request = { ...input, id: newRequestId(), createdAt: Date.now() };
        if (config.cache.enabled && input.allowCache !== false) {
            const hit = this.cache.lookup(input.question, input.context, input.category, input.options);
            if (hit) {
                store.insertRequest(request);
                store.updateRequest(request.id, {
                    status: "answered",
                    answer: hit.row.answer,
                    selected_option: hit.row.selected_option,
                    answered_by: hit.row.answered_by,
                    answered_by_role: hit.row.answered_by_role,
                    channel: "cache",
                    answered_at: Date.now(),
                    latency_ms: 0,
                    escalation_level: 0,
                    went_past_owner: 0,
                    cached: 1,
                    cached_from: hit.row.id,
                    cache_similarity: hit.similarity,
                    note: "Answer reused from a previous, similar question. Ask again with allow_cache=false if it does not fit.",
                });
                this.emitTelemetry(store.getRequest(request.id));
                return rowToResult(store.getRequest(request.id));
            }
        }
        const chain = buildChain(config, input.category);
        store.insertRequest(request);
        const f = {
            request,
            chain,
            controllers: [],
            timers: [],
            started: [],
            failed: new Set(),
            done: false,
            waiters: [],
        };
        this.inflight.set(request.id, f);
        f.timers.push(setTimeout(() => this.finish(f, "expired", undefined, -1, "No human answered before the request timeout."), config.escalation.request_timeout_seconds * 1000));
        if (input.allowModels !== false && this.ladderApplies(input.category))
            this.runLadder(f);
        else
            this.startStep(f, 0);
        return rowToResult(store.getRequest(request.id));
    }
    ladderApplies(category) {
        const m = this.deps.config.models;
        return Boolean(this.deps.ladder) && m.enabled && (m.categories.length === 0 || m.categories.includes(category));
    }
    /** Cheap model, then frontier model. Hands off to the human chain when they cannot settle it. */
    runLadder(f) {
        const ladder = this.deps.ladder;
        const ctrl = new AbortController();
        f.ladderCtrl = ctrl;
        const timeout = AbortSignal.timeout(this.deps.config.models.timeout_seconds * 1000);
        const signal = AbortSignal.any([ctrl.signal, timeout]);
        const id = f.request.id;
        this.log(`${id}: trying model ladder (${ladder.presetId})`);
        ladder.run(f.request, signal).then((res) => {
            if (f.done)
                return;
            const summary = summarize(res);
            this.deps.store.updateRequest(id, { ladder_json: JSON.stringify(summary) });
            if (res.decision === "answered" && res.answeredBy) {
                this.finishModel(f, res, summary);
                return;
            }
            const draft = res.answer ? ` Best model draft: ${truncate(res.answer, 600)}` : "";
            f.ladderNote = `Models escalated to a human (${res.reasons.join("; ")}).${draft}`;
            this.startStep(f, 0);
        }, (err) => {
            if (f.done)
                return;
            const msg = err instanceof Error ? err.message : String(err);
            this.log(`${id}: model ladder failed: ${msg}`);
            const summary = { decision: "error", reasons: [`model ladder failed: ${msg}`] };
            this.deps.store.updateRequest(id, { ladder_json: JSON.stringify(summary) });
            f.ladderNote = "Model ladder failed, asking humans directly.";
            this.startStep(f, 0);
        });
    }
    finishModel(f, res, summary) {
        if (f.done)
            return;
        f.done = true;
        for (const t of f.timers)
            clearTimeout(t);
        const t = res.answeredBy;
        const now = Date.now();
        this.deps.store.updateRequest(f.request.id, {
            status: "answered",
            answer: t.answer,
            answered_by: `model:${t.model}`,
            answered_by_role: "model",
            channel: `model-${t.tier}`,
            answered_at: now,
            latency_ms: now - f.request.createdAt,
            escalation_level: 0,
            went_past_owner: 0,
            ladder_json: JSON.stringify(summary),
        });
        const row = this.deps.store.getRequest(f.request.id);
        this.log(`${f.request.id}: answered by ${row.answered_by} (${t.tier})`);
        this.emitTelemetry(row);
        for (const w of f.waiters)
            w();
        f.waiters = [];
        this.inflight.delete(f.request.id);
    }
    /** Current state of a request. */
    get(requestId) {
        const row = this.deps.store.getRequest(requestId);
        return row ? rowToResult(row) : undefined;
    }
    /** Wait up to timeoutMs for a final answer, then return whatever state it is in. */
    async waitFor(requestId, timeoutMs) {
        const f = this.inflight.get(requestId);
        if (f && !f.done && timeoutMs > 0) {
            await new Promise((resolve) => {
                const t = setTimeout(done, timeoutMs);
                function done() {
                    clearTimeout(t);
                    resolve();
                }
                f.waiters.push(done);
            });
        }
        return this.get(requestId);
    }
    /** Cancel a pending request. */
    cancel(requestId) {
        const f = this.inflight.get(requestId);
        if (f && !f.done)
            this.finish(f, "cancelled", undefined, -1, "Cancelled by the agent.");
        return this.get(requestId);
    }
    pendingCount() {
        return [...this.inflight.values()].filter((f) => !f.done).length;
    }
    /** Abort everything still in flight (used on shutdown and in tests). */
    shutdown() {
        for (const f of this.inflight.values()) {
            if (!f.done)
                this.finish(f, "expired", undefined, -1, "Server shut down before an answer arrived.");
        }
    }
    startStep(f, index, note) {
        if (f.done || index >= f.chain.length || f.started.includes(index))
            return;
        const step = f.chain[index];
        const ctrl = new AbortController();
        f.controllers[index] = ctrl;
        f.started.push(index);
        this.deps.store.recordAttempt(f.request.id, index, step.role, step.name, step.via);
        this.log(`${f.request.id}: asking ${step.role} ${step.name} via ${step.via}`);
        const fullNote = [f.ladderNote, note].filter(Boolean).join(" ") || undefined;
        let delivery;
        try {
            delivery = this.deliver(step, f.request, ctrl.signal, fullNote);
        }
        catch (err) {
            delivery = Promise.reject(err);
        }
        delivery.then((reply) => this.finish(f, "answered", reply, index), (err) => {
            if (f.done || ctrl.signal.aborted)
                return;
            const msg = err instanceof Error ? err.message : String(err);
            this.log(`${f.request.id}: step ${index} (${step.name}) failed: ${msg}`);
            f.failed.add(index);
            this.deps.store.endAttempt(f.request.id, index, `error: ${msg}`);
            if (index + 1 < f.chain.length) {
                this.startStep(f, index + 1, `${step.name} could not be reached.`);
            }
            else if (f.started.every((i) => f.failed.has(i))) {
                this.finish(f, "expired", undefined, -1, "Nobody in the routing chain could be reached. Check the server log and config.");
            }
        });
        if (index + 1 < f.chain.length) {
            const ms = stepTimeoutMs(this.deps.config, f.request.urgency);
            f.timers.push(setTimeout(() => {
                if (f.done || f.started.includes(index + 1))
                    return;
                this.deps.store.endAttempt(f.request.id, index, "timeout_escalated");
                this.startStep(f, index + 1, `No answer from ${step.name} after ${formatDuration(ms)}.`);
            }, ms));
        }
    }
    deliver(step, request, signal, note) {
        if (step.role === "expert") {
            const p = this.providers.get(step.via);
            if (!p)
                return Promise.reject(new Error(`expert provider "${step.via}" is not registered`));
            return p.ask(request, signal);
        }
        const ch = this.channels.get(step.via);
        if (!ch)
            return Promise.reject(new Error(`channel "${step.via}" is not configured`));
        return ch.deliver(step, request, signal, note);
    }
    finish(f, status, reply, index, note) {
        if (f.done)
            return;
        f.done = true;
        for (const t of f.timers)
            clearTimeout(t);
        f.ladderCtrl?.abort();
        f.controllers.forEach((c, i) => {
            if (i !== index)
                c?.abort();
        });
        const { store } = this.deps;
        const now = Date.now();
        const id = f.request.id;
        if (status === "answered" && reply) {
            const step = f.chain[index];
            const ownerIndex = f.chain.findIndex((s) => s.role === "owner");
            const selected = reply.optionIndex != null && f.request.options ? f.request.options[reply.optionIndex] : undefined;
            store.updateRequest(id, {
                status: "answered",
                answer: reply.text,
                selected_option: selected ?? null,
                answered_by: step.name,
                answered_by_role: step.role,
                channel: step.via,
                answered_at: now,
                latency_ms: now - f.request.createdAt,
                escalation_level: Math.max(...f.started),
                went_past_owner: f.started.some((i) => i !== ownerIndex) ? 1 : 0,
            });
            store.endAttempt(id, index, "answered");
        }
        else {
            store.updateRequest(id, {
                status,
                note: note ?? null,
                escalation_level: f.started.length ? Math.max(...f.started) : 0,
                went_past_owner: f.started.length > 1 ? 1 : 0,
            });
        }
        for (const i of f.started) {
            if (i !== index)
                store.endAttempt(id, i, status === "answered" ? "superseded" : status);
        }
        const row = store.getRequest(id);
        this.log(`${id}: ${status}${row.answered_by ? ` by ${row.answered_by}` : ""}`);
        this.emitTelemetry(row);
        for (const i of f.started) {
            const step = f.chain[i];
            if (step.role === "expert")
                continue;
            const ch = this.channels.get(step.via);
            ch?.resolved?.(step, f.request, {
                status,
                answeredBy: row.answered_by ?? undefined,
                answeredByRole: row.answered_by_role ?? undefined,
                bySelf: i === index,
            }).catch((e) => this.log(`resolve notice failed: ${String(e)}`));
        }
        for (const w of f.waiters)
            w();
        f.waiters = [];
        this.inflight.delete(id);
    }
    emitTelemetry(row) {
        try {
            this.telemetry.record({
                category: row.category,
                urgency: row.urgency,
                status: row.status,
                answered_by_role: row.answered_by_role ?? undefined,
                went_past_owner: Boolean(row.went_past_owner),
                cached: Boolean(row.cached),
                latency_ms: row.latency_ms ?? undefined,
            });
        }
        catch {
            // Telemetry must never break routing.
        }
    }
}
export function formatDuration(ms) {
    if (ms < 1000)
        return `${ms}ms`;
    const s = Math.round(ms / 1000);
    if (s < 120)
        return `${s}s`;
    const m = Math.round(s / 60);
    return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`;
}
function truncate(s, n) {
    return s.length <= n ? s : s.slice(0, n - 1) + "…";
}
export function summarize(res) {
    const t = res.answeredBy;
    return {
        decision: res.decision,
        tier: t?.tier,
        model: t?.model,
        confidence: t?.confidence,
        risk: t?.risk,
        reasons: res.reasons,
        matched_triggers: res.matchedTriggers.length ? res.matchedTriggers : undefined,
        cost_usd: Math.round(res.costUsd * 1e6) / 1e6,
        draft: res.decision === "needs_human" ? res.answer : undefined,
    };
}
//# sourceMappingURL=router.js.map