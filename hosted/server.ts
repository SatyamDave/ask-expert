/**
 * HTTP front for the hosted tier. Reference only, not deployed.
 *   STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... TELEGRAM_BOT_TOKEN=... EXPERT_CHAT_ID=-100... \
 *   npx tsx hosted/server.ts
 * Admin: npx tsx hosted/server.ts create-account you@example.com [credits]
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostedService, HttpError } from "./service.js";
import { StripeTestClient } from "./stripe.js";
import { PLANS } from "./plans.js";
import { TelegramChannel } from "../src/channels/telegram.js";
import type { Channel } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, data: unknown, type = "application/json"): void {
  res.writeHead(status, { "content-type": type });
  res.end(type === "application/json" ? JSON.stringify(data) : String(data));
}

export function handler(svc: HostedService) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;
      if (req.method === "GET" && (path === "/" || path === "/pricing")) return send(res, 200, readFileSync(join(here, "pricing.html"), "utf8"), "text/html; charset=utf-8");
      if (req.method === "GET" && path === "/v1/plans") return send(res, 200, PLANS);
      if (req.method === "POST" && path === "/v1/stripe/webhook") {
        const raw = await body(req);
        return send(res, 200, svc.webhook(raw, req.headers["stripe-signature"] as string | undefined));
      }
      const account = svc.authenticate(req.headers.authorization);
      if (req.method === "GET" && path === "/v1/account") return send(res, 200, { id: account, credits: svc.credits(account) });
      if (req.method === "POST" && path === "/v1/checkout") {
        const { plan } = JSON.parse((await body(req)) || "{}") as { plan?: string };
        return send(res, 200, await svc.checkout(account, plan ?? ""));
      }
      if (req.method === "POST" && path === "/v1/requests") return send(res, 201, svc.submit(account, JSON.parse((await body(req)) || "{}")));
      let m = /^\/v1\/requests\/([\w-]+)$/.exec(path);
      if (req.method === "GET" && m) return send(res, 200, svc.get(account, m[1]));
      m = /^\/v1\/requests\/([\w-]+)\/cancel$/.exec(path);
      if (req.method === "POST" && m) return send(res, 200, svc.cancel(account, m[1]));
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      return send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const channel: Channel = token
    ? new TelegramChannel({ token, apiBase: "https://api.telegram.org", log: (m) => process.stderr.write(`[telegram] ${m}\n`) })
    : { name: "none", deliver: () => Promise.reject(new Error("TELEGRAM_BOT_TOKEN not set")) };
  const svc = new HostedService({
    dbPath: process.env.HOSTED_DB ?? join(here, "..", ".hosted", "hosted.db"),
    expertChannel: channel,
    expertAddress: process.env.EXPERT_CHAT_ID ?? "",
    stripe: process.env.STRIPE_SECRET_KEY ? new StripeTestClient({ secretKey: process.env.STRIPE_SECRET_KEY }) : undefined,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    publicUrl: process.env.PUBLIC_URL,
  });
  if (cmd === "create-account") {
    const a = svc.createAccount(rest[0] ?? "test@example.com", Number(rest[1] ?? 0));
    console.log(JSON.stringify(a, null, 2));
    svc.close();
  } else if (cmd === "owed") {
    console.log(JSON.stringify(svc.owed(), null, 2));
    svc.close();
  } else {
    await channel.start?.();
    const port = Number(process.env.PORT ?? 8787);
    createServer(handler(svc)).listen(port, () => process.stderr.write(`[hosted] listening on :${port} (Stripe ${process.env.STRIPE_SECRET_KEY ? "test mode" : "off"})\n`));
  }
}
