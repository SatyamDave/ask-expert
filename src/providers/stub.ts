import type { AskRequest, ExpertProvider, HumanReply } from "../types.js";

export interface StubProviderOptions {
  /** Milliseconds before the stub "expert" answers. */
  delayMs?: number;
  /** Fixed answer text. If unset, the stub declines (never answers). */
  answer?: string;
}

/**
 * Example expert provider. It does not contact anyone. Use it to test the
 * expert step of the chain, or copy it as a template for a real adapter.
 * There are no payments in this interface by design.
 */
export class StubExpertProvider implements ExpertProvider {
  readonly name = "stub";
  constructor(private opts: StubProviderOptions = {}) {}

  ask(request: AskRequest, signal: AbortSignal): Promise<HumanReply> {
    return new Promise<HumanReply>((resolve, reject) => {
      if (this.opts.answer == null) {
        // No expert pool configured: stay pending until aborted so the request times out cleanly.
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        return;
      }
      const t = setTimeout(
        () => resolve({ text: `[stub expert] ${this.opts.answer}`, responder: "stub-expert" }),
        this.opts.delayMs ?? 0,
      );
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        },
        { once: true },
      );
      void request;
    });
  }
}
