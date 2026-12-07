/**
 * Minimal client for any OpenAI-compatible /chat/completions endpoint.
 * OpenRouter is the default because one key reaches every model, and it
 * reports the real cost of each call in usage.cost.
 */
export class OpenAICompatibleClient {
    opts;
    name = "openai-compatible";
    fetchImpl;
    constructor(opts) {
        this.opts = opts;
        this.fetchImpl = opts.fetchImpl ?? fetch;
    }
    async complete(model, messages, o = {}) {
        const started = Date.now();
        const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 120_000);
        const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
        const body = {
            model,
            messages,
            max_tokens: o.maxTokens ?? 1200,
            temperature: o.temperature ?? 0,
        };
        if (o.json)
            body.response_format = { type: "json_object" };
        if (this.opts.baseUrl.includes("openrouter.ai"))
            body.usage = { include: true };
        let lastErr;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const res = await this.fetchImpl(this.opts.baseUrl.replace(/\/$/, "") + "/chat/completions", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${this.opts.apiKey}`,
                        ...this.opts.headers,
                    },
                    body: JSON.stringify(body),
                    signal,
                });
                if (res.status === 429 || res.status >= 500) {
                    lastErr = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
                    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
                    continue;
                }
                if (!res.ok)
                    throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
                const data = (await res.json());
                if (data.error)
                    throw new Error(data.error.message ?? "provider error");
                return {
                    text: data.choices?.[0]?.message?.content ?? "",
                    model: data.model ?? model,
                    promptTokens: data.usage?.prompt_tokens ?? 0,
                    completionTokens: data.usage?.completion_tokens ?? 0,
                    costUsd: typeof data.usage?.cost === "number" ? data.usage.cost : undefined,
                    latencyMs: Date.now() - started,
                };
            }
            catch (e) {
                lastErr = e;
                if (signal.aborted)
                    break;
                if (e instanceof Error && /^HTTP 4\d\d/.test(e.message) && !e.message.startsWith("HTTP 429"))
                    break;
            }
        }
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    }
}
//# sourceMappingURL=openai-compatible.js.map