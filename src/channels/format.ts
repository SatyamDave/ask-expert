import type { AskRequest } from "../types.js";

const URGENCY_LABEL: Record<string, string> = {
  low: "low",
  normal: "normal",
  high: "HIGH",
  critical: "CRITICAL",
};

/** Plain text rendering of a question, used by the CLI channel and as a fallback. */
export function renderPlain(r: AskRequest, note?: string): string {
  const lines = [
    `[${r.id}] ${URGENCY_LABEL[r.urgency] ?? r.urgency} | ${r.category}`,
    note ? `(${note})` : "",
    `Q: ${r.question}`,
    r.context ? `Context:\n${r.context}` : "",
    r.options?.length ? `Options:\n${r.options.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Telegram HTML rendering. Context is truncated to stay under the 4096 char limit. */
export function renderTelegram(r: AskRequest, note?: string): string {
  const ctx = r.context ? (r.context.length > 2800 ? r.context.slice(0, 2800) + "\n...(truncated)" : r.context) : "";
  const lines: string[] = [];
  lines.push(`\u{1F916} <b>An agent needs your call</b>  <code>${r.id}</code>`);
  lines.push(`<b>${escapeHtml(URGENCY_LABEL[r.urgency] ?? r.urgency)}</b> | ${escapeHtml(r.category)}`);
  if (note) lines.push(`<i>${escapeHtml(note)}</i>`);
  lines.push("");
  lines.push(`<b>Q:</b> ${escapeHtml(r.question)}`);
  if (ctx) lines.push("", `<pre>${escapeHtml(ctx)}</pre>`);
  lines.push("");
  lines.push(r.options?.length ? "Tap an option, or reply to this message with your answer." : "Reply to this message with your answer.");
  return lines.join("\n");
}
