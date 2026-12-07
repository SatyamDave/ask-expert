import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Router } from "./router.js";
import type { AnswerResult } from "./types.js";
import { URGENCIES, type Urgency } from "./types.js";

export const MAX_WAIT_SECONDS = 1800;

function toolResult(r: AnswerResult | undefined, missingId?: string) {
  if (!r) {
    return { isError: true, content: [{ type: "text" as const, text: `Unknown request_id: ${missingId}` }] };
  }
  let summary: string;
  switch (r.status) {
    case "answered":
      summary = r.cached
        ? `Cached answer (similar question answered before by ${r.answered_by ?? "a human"}): ${r.answer}`
        : r.answered_by_role === "model"
          ? `Model answer (${r.ladder?.tier ?? "model"} tier, ${r.answered_by}, confidence ${r.ladder?.confidence ?? "?"}). No human reviewed it. Ask again with allow_models=false if it does not fit: ${r.answer}`
          : `${r.answered_by} (${r.answered_by_role}) answered: ${r.answer}`;
      break;
    case "pending":
      summary = `Still waiting for a human. Call get_answer with request_id "${r.request_id}" (optionally wait_seconds) to check again. Continue with other work meanwhile if you can.`;
      break;
    case "expired":
      summary = `No human answered. ${r.note ?? ""} Decide conservatively or ask again later.`;
      break;
    default:
      summary = `Request ${r.status}. ${r.note ?? ""}`;
  }
  return {
    content: [
      { type: "text" as const, text: summary.trim() },
      { type: "text" as const, text: JSON.stringify(r, null, 2) },
    ],
  };
}

export function createMcpServer(router: Router, version = "0.2.0"): McpServer {
  const server = new McpServer(
    { name: "ask-expert", version },
    {
      instructions:
        "Use ask_expert when you are stuck, when a decision needs human judgment, or before a risky or irreversible action " +
        "(schema migrations, data deletion, auth or security changes, architecture choices). Give a short question, the relevant " +
        "context (diff, plan, error), and options when it is a choice. If a model ladder is configured, a cheap model and then a " +
        "frontier model try first; destructive or uncertain questions go to a human: the owner, then teammates, then experts.",
    },
  );

  server.registerTool(
    "ask_expert",
    {
      title: "Ask a human expert",
      description:
        "Escalate a question to a human (owner first, then teammates, then an expert provider) and get their answer. " +
        "Async by default: returns a request_id to poll with get_answer. Set wait_seconds to block until an answer arrives or the wait ends. " +
        "Near-duplicate questions may be answered from cache (flagged cached=true).",
      inputSchema: {
        question: z.string().min(3).max(2000).describe("One clear question, e.g. 'Is this migration safe to run on prod during business hours?'"),
        context: z.string().max(20000).optional().describe("What the human needs to decide: diff, plan, error output, constraints."),
        urgency: z.enum(URGENCIES as [string, ...string[]]).default("normal").describe("low | normal | high | critical. Controls how fast it escalates."),
        category: z.string().min(1).max(40).default("general").describe("Short topic tag, e.g. database, architecture, security, deploy, product."),
        options: z.array(z.string().min(1).max(200)).min(2).max(8).optional().describe("Fixed choices the human can tap, e.g. ['Design A', 'Design B']."),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(0).describe("0 = return immediately. >0 = block up to this many seconds for an answer."),
        allow_cache: z.boolean().default(true).describe("Set false to force a fresh human answer."),
        allow_models: z.boolean().default(true).describe("Set false to skip the model ladder and go straight to a human."),
      },
    },
    async (args) => {
      const r = router.submit({
        question: args.question,
        context: args.context,
        urgency: args.urgency as Urgency,
        category: args.category.toLowerCase(),
        options: args.options,
        allowCache: args.allow_cache,
        allowModels: args.allow_models,
      });
      if (r.status === "pending" && args.wait_seconds > 0) {
        return toolResult(await router.waitFor(r.request_id, args.wait_seconds * 1000), r.request_id);
      }
      return toolResult(r);
    },
  );

  server.registerTool(
    "get_answer",
    {
      title: "Get the answer to an ask_expert request",
      description: "Check a request created by ask_expert. Set wait_seconds to block until it is answered or the wait ends.",
      inputSchema: {
        request_id: z.string().min(1),
        wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(0),
      },
    },
    async ({ request_id, wait_seconds }) => toolResult(await router.waitFor(request_id, wait_seconds * 1000), request_id),
  );

  server.registerTool(
    "cancel_request",
    {
      title: "Cancel an ask_expert request",
      description: "Cancel a pending request (for example when you solved it yourself). Humans are told no action is needed.",
      inputSchema: { request_id: z.string().min(1) },
    },
    async ({ request_id }) => toolResult(router.cancel(request_id), request_id),
  );

  return server;
}
