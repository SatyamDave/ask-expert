export class NoopTelemetry {
    enabled = false;
    record() { }
}
export function latencyBucket(ms) {
    if (ms == null)
        return "none";
    if (ms < 60_000)
        return "<1m";
    if (ms < 600_000)
        return "1-10m";
    if (ms < 3_600_000)
        return "10-60m";
    return ">1h";
}
export function anonymize(e) {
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
export class LocalTelemetry {
    enabled = true;
    events = [];
    record(event) {
        // Only final states are interesting.
        if (event.status === "pending")
            return;
        this.events.push(anonymize(event));
    }
}
/** Category-level summary built from the local log, in the anonymous shape. */
export function telemetryPreview(store) {
    const rows = store.db
        .prepare(`SELECT category, urgency, status, COALESCE(answered_by_role,'none') AS role,
              went_past_owner, cached, COUNT(*) AS n
       FROM requests WHERE status != 'pending'
       GROUP BY category, urgency, status, role, went_past_owner, cached ORDER BY n DESC`)
        .all();
    return rows;
}
//# sourceMappingURL=telemetry.js.map