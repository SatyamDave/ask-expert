import { parseConfig, type Config } from "../src/config.js";
import { Store } from "../src/store.js";
import type { AskRequest, ChainStep, Channel, HumanReply, ResolvedOutcome } from "../src/types.js";

export function testConfig(over: Record<string, unknown> = {}): Config {
  return parseConfig({
    owner: { name: "owner", channel: "fake" },
    teammates: [
      { name: "alice", channel: "fake" },
      { name: "bob", channel: "fake", categories: ["database"] },
    ],
    escalation: {
      step_timeout_seconds: { low: 0.2, normal: 0.08, high: 0.05, critical: 0.03 },
      request_timeout_seconds: 0.6,
    },
    cache: { enabled: true, threshold: 0.8 },
    storage: { path: ":memory:" },
    ...over,
  });
}

export function memStore(): Store {
  return new Store(":memory:");
}

interface Open {
  step: ChainStep;
  request: AskRequest;
  note?: string;
  resolve: (r: HumanReply) => void;
  aborted: boolean;
}

/** In-memory channel. Tests answer as a named person. */
export class FakeChannel implements Channel {
  readonly name: string;
  open: Open[] = [];
  delivered: Array<{ name: string; requestId: string; note?: string }> = [];
  resolvedCalls: Array<{ name: string; outcome: ResolvedOutcome }> = [];
  failFor = new Set<string>();

  constructor(name = "fake") {
    this.name = name;
  }

  deliver(step: ChainStep, request: AskRequest, signal: AbortSignal, note?: string): Promise<HumanReply> {
    if (this.failFor.has(step.name)) return Promise.reject(new Error(`cannot reach ${step.name}`));
    this.delivered.push({ name: step.name, requestId: request.id, note });
    return new Promise((resolve, reject) => {
      const o: Open = { step, request, note, resolve, aborted: false };
      this.open.push(o);
      signal.addEventListener("abort", () => {
        o.aborted = true;
        reject(new Error("aborted"));
      });
    });
  }

  async resolved(step: ChainStep, _r: AskRequest, outcome: ResolvedOutcome): Promise<void> {
    this.resolvedCalls.push({ name: step.name, outcome });
  }

  answer(name: string, text: string, optionIndex?: number): void {
    const o = this.open.find((x) => x.step.name === name && !x.aborted);
    if (!o) throw new Error(`${name} has no open question`);
    o.resolve({ text, optionIndex });
  }

  asked(): string[] {
    return this.delivered.map((d) => d.name);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(fn: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}
