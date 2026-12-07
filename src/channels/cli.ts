import type { AskRequest, ChainStep, Channel, HumanReply } from "../types.js";
import type { Store } from "../store.js";
import { renderPlain } from "./format.js";

/**
 * Local channel for testing and solo use. Questions are written to the
 * SQLite file and printed to stderr. A human answers from another terminal:
 *
 *   ask-expert pending
 *   ask-expert answer <request_id> "Yes, ship it"
 *
 * The server polls the shared database for the reply.
 */
export class CliChannel implements Channel {
  readonly name = "cli";
  constructor(
    private store: Store,
    private pollMs = 300,
    private print: (s: string) => void = (s) => process.stderr.write(s + "\n"),
  ) {}

  deliver(step: ChainStep, request: AskRequest, signal: AbortSignal, note?: string): Promise<HumanReply> {
    const target = step.name;
    this.store.cliOpen(request.id, target, note);
    this.print(`\n--- question for ${target} (${step.role}) ---\n${renderPlain(request, note)}\nAnswer with: ask-expert answer ${request.id} "your answer"\n`);
    return new Promise<HumanReply>((resolve, reject) => {
      const timer = setInterval(() => {
        try {
          const a = this.store.cliTakeAnswer(request.id, target);
          if (!a) return;
          clearInterval(timer);
          this.store.cliClose(request.id, target);
          let optionIndex = a.option_index ?? undefined;
          let text = a.text;
          // "2" as a full answer to an options question picks option 2.
          if (optionIndex == null && request.options?.length && /^\d+$/.test(text.trim())) {
            const n = Number(text.trim()) - 1;
            if (n >= 0 && n < request.options.length) optionIndex = n;
          }
          if (optionIndex != null && request.options && text.trim() === "") text = request.options[optionIndex];
          if (optionIndex != null && request.options && /^\d+$/.test(text.trim())) text = request.options[optionIndex];
          resolve({ text, optionIndex, responder: a.responder ?? target });
        } catch (e) {
          clearInterval(timer);
          reject(e);
        }
      }, this.pollMs);
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          this.store.cliClose(request.id, target);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  }
}
