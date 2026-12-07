import { describe, it, expect } from "vitest";
import { CliChannel } from "../src/channels/cli.js";
import { TelegramChannel } from "../src/channels/telegram.js";
import { memStore, until } from "./helpers.js";
import type { AskRequest, ChainStep, HumanReply } from "../src/types.js";

const req: AskRequest = { id: "ae_test1", createdAt: Date.now(), question: "Design A or B?", context: "A: queue\nB: cron", urgency: "high", category: "architecture", options: ["A", "B"] };

describe("CLI channel", () => {
  it("delivers through the shared store and picks up an answer", async () => {
    const store = memStore();
    store.insertRequest(req);
    const printed: string[] = [];
    const ch = new CliChannel(store, 10, (s) => printed.push(s));
    const step: ChainStep = { role: "owner", name: "me", via: "cli" };
    const p = ch.deliver(step, req, new AbortController().signal);
    expect(store.cliPending()).toHaveLength(1);
    expect(printed[0]).toMatch(/Design A or B\?/);
    store.cliPostAnswer(req.id, "2");
    const reply = await p;
    expect(reply).toMatchObject({ text: "B", optionIndex: 1 });
    expect(store.cliPending()).toHaveLength(0);
  });

  it("rejects and closes on abort", async () => {
    const store = memStore();
    store.insertRequest(req);
    const ch = new CliChannel(store, 10, () => {});
    const ctrl = new AbortController();
    const p = ch.deliver({ role: "owner", name: "me", via: "cli" }, req, ctrl.signal);
    ctrl.abort();
    await expect(p).rejects.toThrow("aborted");
    expect(store.cliPending()).toHaveLength(0);
  });
});

function fakeTelegram() {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let nextId = 100;
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(init?.body ?? "{}");
    calls.push({ method, body });
    let result: unknown = true;
    if (method === "sendMessage") result = { message_id: nextId++, chat: { id: Number(body.chat_id) } };
    if (method === "getUpdates") result = [];
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  return { calls, fetchImpl };
}

describe("Telegram channel", () => {
  const step: ChainStep = { role: "owner", name: "me", via: "telegram", address: "555" };

  it("sends the question with option buttons and resolves on a button tap", async () => {
    const { calls, fetchImpl } = fakeTelegram();
    const tg = new TelegramChannel({ token: "t", fetchImpl });
    const p = tg.deliver(step, req, new AbortController().signal);
    await until(() => calls.some((c) => c.method === "sendMessage"));
    const sent = calls.find((c) => c.method === "sendMessage")!.body;
    expect(sent.chat_id).toBe("555");
    expect(String(sent.text)).toContain("Design A or B?");
    expect(JSON.stringify(sent.reply_markup)).toContain("ae|ae_test1|1");
    await new Promise((r) => setTimeout(r, 0));
    await tg.handleUpdate({ update_id: 1, callback_query: { id: "cb", data: "ae|ae_test1|1", from: { id: 1, username: "sam" }, message: { message_id: 100, chat: { id: 555 } } } });
    const reply: HumanReply = await p;
    expect(reply).toMatchObject({ text: "B", optionIndex: 1, responder: "@sam" });
    expect(calls.some((c) => c.method === "answerCallbackQuery")).toBe(true);
  });

  it("resolves on an in-thread reply, and ignores other chats", async () => {
    const { fetchImpl } = fakeTelegram();
    const tg = new TelegramChannel({ token: "t", fetchImpl });
    const p = tg.deliver(step, { ...req, options: undefined }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 0));
    let settled = false;
    p.then(() => (settled = true));
    await tg.handleUpdate({ update_id: 2, message: { message_id: 7, chat: { id: 999 }, text: "hijack", reply_to_message: { message_id: 100 } } });
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false);
    await tg.handleUpdate({ update_id: 3, message: { message_id: 8, chat: { id: 555 }, text: "Go with A", reply_to_message: { message_id: 100 } } });
    expect((await p).text).toBe("Go with A");
  });

  it("tells the human when someone else answered", async () => {
    const { calls, fetchImpl } = fakeTelegram();
    const tg = new TelegramChannel({ token: "t", fetchImpl });
    const ctrl = new AbortController();
    const p = tg.deliver(step, req, ctrl.signal).catch(() => "aborted");
    await new Promise((r) => setTimeout(r, 0));
    ctrl.abort();
    expect(await p).toBe("aborted");
    await tg.resolved(step, req, { status: "answered", answeredBy: "alice", bySelf: false });
    expect(calls.some((c) => c.method === "editMessageReplyMarkup")).toBe(true);
    expect(String(calls.at(-1)!.body.text)).toMatch(/Already answered by alice/);
  });

  it("fails fast when a step has no chat id", async () => {
    const { fetchImpl } = fakeTelegram();
    const tg = new TelegramChannel({ token: "t", fetchImpl });
    await expect(tg.deliver({ ...step, address: undefined }, req, new AbortController().signal)).rejects.toThrow(/No Telegram chat id/);
  });
});

describe("Telegram polling loop", () => {
  it("picks up a reply via getUpdates and advances the offset", async () => {
    const offsets: number[] = [];
    let served = false;
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      const method = url.split("/").pop()!;
      const body = JSON.parse(init?.body ?? "{}");
      let result: unknown = true;
      if (method === "sendMessage") result = { message_id: 42, chat: { id: 555 } };
      if (method === "getUpdates") {
        offsets.push(body.offset);
        result = !served && offsets.length > 1
          ? ((served = true), [{ update_id: 10, message: { message_id: 43, chat: { id: 555 }, text: "LGTM", reply_to_message: { message_id: 42 } } }])
          : [];
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
    };
    const tg = new TelegramChannel({ token: "t", fetchImpl, pollTimeoutSec: 0, log: () => {} });
    await tg.start();
    const reply = await tg.deliver({ role: "owner", name: "me", via: "telegram", address: "555" }, { ...req, options: undefined }, new AbortController().signal);
    expect(reply.text).toBe("LGTM");
    await until(() => offsets.includes(11));
    await tg.stop();
  });
});
