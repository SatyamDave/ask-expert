import type { AskRequest, ExpertProvider, HumanReply } from "../types.js";

/**
 * Client for the hosted expert tier (vetted Postgres experts as the last
 * step of the chain). The service is NOT live yet. Contract: hosted/api-contract.md.
 *
 *   POST {baseUrl}/v1/requests          -> { id, status }
 *   GET  {baseUrl}/v1/requests/{id}     -> { id, status: "queued"|"assigned"|"answered"|"refunded", answer?, expert? (display name) }
 *   POST {baseUrl}/v1/requests/{id}/cancel
 */
export interface HostedProviderOptions {
  apiKey: string;
  baseUrl: string;
  pollMs?: number;
  fetchImpl?: typeof fetch;
}

interface HostedRequest {
  id: string;
  status: "queued" | "assigned" | "answered" | "refunded" | "cancelled";
  answer?: string;
  /** Expert display name. */
  expert?: string | null;
  note?: string;
}

export class HostedExpertProvider implements ExpertProvider {
  readonly name = "hosted";
  private fetchImpl: typeof fetch;

  constructor(private opts: HostedProviderOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchImpl(this.opts.baseUrl.replace(/\/$/, "") + path, {
      method,
      headers: { authorization: `Bearer ${this.opts.apiKey}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (res.status === 402) throw new Error("hosted tier: no review credits left. Top up at the billing page.");
    if (!res.ok) throw new Error(`hosted tier HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }

  async ask(request: AskRequest, signal: AbortSignal): Promise<HumanReply> {
    const created = await this.call<HostedRequest>(
      "POST",
      "/v1/requests",
      {
        client_request_id: request.id,
        question: request.question,
        context: request.context,
        category: request.category,
        urgency: request.urgency,
        options: request.options,
      },
      signal,
    );
    const id = created.id;
    const onAbort = () => {
      void this.call("POST", `/v1/requests/${id}/cancel`).catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) throw new Error("aborted");
        const r = await this.call<HostedRequest>("GET", `/v1/requests/${id}`, undefined, signal);
        if (r.status === "answered" && r.answer) {
          const optionIndex = request.options?.indexOf(r.answer);
          return { text: r.answer, responder: r.expert ?? "hosted expert", optionIndex: optionIndex != null && optionIndex >= 0 ? optionIndex : undefined };
        }
        if (r.status === "refunded" || r.status === "cancelled") throw new Error(`hosted tier: request ${r.status}${r.note ? `: ${r.note}` : ""}`);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.opts.pollMs ?? 5000);
          signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
        });
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
