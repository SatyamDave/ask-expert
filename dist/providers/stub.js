/**
 * Example expert provider. It does not contact anyone. Use it to test the
 * expert step of the chain, or copy it as a template for a real adapter.
 * There are no payments in this interface by design.
 */
export class StubExpertProvider {
    opts;
    name = "stub";
    constructor(opts = {}) {
        this.opts = opts;
    }
    ask(request, signal) {
        return new Promise((resolve, reject) => {
            if (this.opts.answer == null) {
                // No expert pool configured: stay pending until aborted so the request times out cleanly.
                signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                return;
            }
            const t = setTimeout(() => resolve({ text: `[stub expert] ${this.opts.answer}`, responder: "stub-expert" }), this.opts.delayMs ?? 0);
            signal.addEventListener("abort", () => {
                clearTimeout(t);
                reject(new Error("aborted"));
            }, { once: true });
            void request;
        });
    }
}
//# sourceMappingURL=stub.js.map