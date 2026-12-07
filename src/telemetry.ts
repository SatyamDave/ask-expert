import type { Store } from "./store.js";

/**
 * Opt-in, anonymous, category-level telemetry. OFF by default.
 *
 * What an event contains: category, urgency, final status, the role that
 * answered (owner/teammate/expert), whether it went past the owner, whether
 * it was a cache hit, and a coarse latency bucket. Never the question,
 * context, answer, names, or addresses.
 *
 * v0 has no network endpoint. Events are only counted locally so you can see
 * exactly what would be shared (`ask-expert telemetry`).
 */
export interface TelemetryEvent {
  category: string;
  urgency: string;
  status: string;
  answered_by_role?: string;
  went_past_owner: boolean;
  cached: boolean;
  latency_ms?: number;
}

export interface AnonymousEvent {
  category: string;
  urgency: string;
  status: string;
  answered_by_role: string;
  went_past_owner: boolean;
  cached: boolean;
  latency_bucket: string;
}

export interface TelemetrySink {
  readonly enabled: boolean;
  record(event: TelemetryEvent): void;
}

export class NoopTelemetry implements TelemetrySink {
  readonly enabled = false;
  record(): void {}
}

export function latencyBucket(ms?: number): string {
  if (ms == null) return "none";
  if (ms < 60_000) return "<1m";
  if (ms < 600_000) return "1-10m";
  if (ms < 3_600_000) return "10-60m";
  return ">1h";
}

export function anonymize(e: TelemetryEvent): AnonymousEvent {
  return {
    category: e.category.toLowerCase().slice(0, 40),
    urgency: e.urgency,
    status: e.status,
    answered_by_role: e.answered_by_role ?? "none",
    went_past_owner: e.went_past_owner,
    cached: e.cached,
    latency_bucket: latencyBucket(e.latency_ms),
  };
}

/** Keeps anonymized events in memory. A future version could flush them to an endpoint. */
export class LocalTelemetry implements TelemetrySink {
  readonly enabled = true;
  readonly events: AnonymousEvent[] = [];
  record(event: TelemetryEvent): void {
    // Only final states are interesting.
    if (event.status === "pending") return;
    this.events.push(anonymize(event));
  }
}

/** Category-level summary built from the local log, in the anonymous shape. */
export function telemetryPreview(store: Store): Array<Record<string, string | number>> {
  const rows = store.db
    .prepare(
      `SELECT category, urgency, status, COALESCE(answered_by_role,'none') AS role,
              went_past_owner, cached, COUNT(*) AS n
       FROM requests WHERE status != 'pending'
       GROUP BY category, urgency, status, role, went_past_owner, cached ORDER BY n DESC`,
    )
    .all() as Array<Record<string, string | number>>;
  return rows;
}
