import { renderTelegram } from "./format.js";
/**
 * Telegram channel using the Bot API directly (no extra dependency).
 * Questions arrive as a message with optional inline option buttons.
 * The human taps a button or replies to the message. If a chat has only one
 * open question, a plain message also counts as the answer.
 */
export class TelegramChannel {
    opts;
    name = "telegram";
    pending = new Map(); // key: chatId:messageId
    sent = new Map(); // key: requestId:chatId -> messageId
    offset = 0;
    running = false;
    loopCtrl;
    loopDone;
    fetchImpl;
    apiBase;
    log;
    constructor(opts) {
        this.opts = opts;
        if (!opts.token)
            throw new Error("Telegram bot token is empty");
        this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
        this.apiBase = (opts.apiBase ?? "https://api.telegram.org").replace(/\/$/, "");
        this.log = opts.log ?? ((m) => process.stderr.write(`[telegram] ${m}\n`));
    }
    async call(method, body = {}, signal) {
        const res = await this.fetchImpl(`${this.apiBase}/bot${this.opts.token}/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal,
        });
        const data = (await res.json());
        if (!data.ok)
            throw new Error(`Telegram ${method} failed: ${data.description ?? res.status}`);
        return data.result;
    }
    async start() {
        if (this.running)
            return;
        this.running = true;
        this.loopDone = this.loop();
    }
    async stop() {
        this.running = false;
        this.loopCtrl?.abort();
        await this.loopDone?.catch(() => undefined);
    }
    async loop() {
        let backoff = 1000;
        while (this.running) {
            this.loopCtrl = new AbortController();
            try {
                const updates = await this.call("getUpdates", { offset: this.offset, timeout: this.opts.pollTimeoutSec ?? 25, allowed_updates: ["message", "callback_query"] }, this.loopCtrl.signal);
                backoff = 1000;
                for (const u of updates) {
                    this.offset = Math.max(this.offset, u.update_id + 1);
                    await this.handleUpdate(u).catch((e) => this.log(`update error: ${String(e)}`));
                }
                if ((this.opts.pollTimeoutSec ?? 25) === 0)
                    await sleep(50);
            }
            catch (e) {
                if (!this.running)
                    break;
                this.log(`poll error: ${e instanceof Error ? e.message : String(e)}; retrying in ${backoff}ms`);
                await sleep(backoff);
                backoff = Math.min(backoff * 2, 30_000);
            }
        }
    }
    async deliver(step, request, signal, note) {
        if (!step.address)
            throw new Error(`No Telegram chat id for ${step.name}. Set "address" in the config (see: ask-expert telegram-whoami).`);
        const chatId = step.address;
        const body = {
            chat_id: chatId,
            text: renderTelegram(request, note),
            parse_mode: "HTML",
        };
        if (request.options?.length) {
            body.reply_markup = {
                inline_keyboard: request.options.map((o, i) => [
                    { text: truncate(`${i + 1}. ${o}`, 60), callback_data: `ae|${request.id}|${i}` },
                ]),
            };
        }
        const msg = await this.call("sendMessage", body);
        this.sent.set(`${request.id}:${chatId}`, msg.message_id);
        const key = `${chatId}:${msg.message_id}`;
        return new Promise((resolve, reject) => {
            this.pending.set(key, { request, step, chatId, messageId: msg.message_id, resolve });
            const onAbort = () => {
                this.pending.delete(key);
                reject(new Error("aborted"));
            };
            if (signal.aborted)
                onAbort();
            else
                signal.addEventListener("abort", onAbort, { once: true });
        });
    }
    async resolved(step, request, outcome) {
        if (!step.address)
            return;
        const messageId = this.sent.get(`${request.id}:${step.address}`);
        this.sent.delete(`${request.id}:${step.address}`);
        if (messageId == null)
            return;
        if (request.options?.length) {
            await this.call("editMessageReplyMarkup", { chat_id: step.address, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
        }
        let text;
        if (outcome.status === "answered") {
            text = outcome.bySelf ? "Thanks, sent to the agent." : `Already answered by ${outcome.answeredBy ?? "someone else"}. No action needed.`;
        }
        else if (outcome.status === "cancelled") {
            text = "The agent cancelled this question. No action needed.";
        }
        else {
            text = "This question expired without an answer.";
        }
        await this.call("sendMessage", { chat_id: step.address, text, reply_to_message_id: messageId }).catch(() => undefined);
    }
    /** Exposed for tests. */
    async handleUpdate(u) {
        if (u.callback_query) {
            const cq = u.callback_query;
            const m = /^ae\|([^|]+)\|(\d+)$/.exec(cq.data ?? "");
            const chatId = cq.message ? String(cq.message.chat.id) : undefined;
            const p = m && chatId ? this.findByRequest(m[1], chatId) : undefined;
            if (!m || !p) {
                await this.call("answerCallbackQuery", { callback_query_id: cq.id, text: "This question is closed." }).catch(() => undefined);
                return;
            }
            const idx = Number(m[2]);
            await this.call("answerCallbackQuery", { callback_query_id: cq.id, text: "Got it" }).catch(() => undefined);
            this.take(p, { text: p.request.options?.[idx] ?? String(idx + 1), optionIndex: idx, responder: displayName(cq.from) });
            return;
        }
        const msg = u.message;
        if (!msg?.text)
            return;
        const chatId = String(msg.chat.id);
        if (msg.text.startsWith("/start") || msg.text.startsWith("/whoami")) {
            await this.call("sendMessage", { chat_id: chatId, text: `ask_expert is connected. Your chat id is ${chatId}. Put it in the "address" field of your config.` });
            return;
        }
        let p;
        if (msg.reply_to_message)
            p = this.pending.get(`${chatId}:${msg.reply_to_message.message_id}`);
        if (!p) {
            const open = [...this.pending.values()].filter((x) => x.chatId === chatId);
            if (open.length === 1)
                p = open[0];
            else if (open.length > 1) {
                await this.call("sendMessage", {
                    chat_id: chatId,
                    text: `You have ${open.length} open questions. Reply to the specific question message so I know which one you mean.`,
                });
                return;
            }
            else
                return;
        }
        let text = msg.text;
        let optionIndex;
        if (p.request.options?.length && /^\d+$/.test(text.trim())) {
            const n = Number(text.trim()) - 1;
            if (n >= 0 && n < p.request.options.length) {
                optionIndex = n;
                text = p.request.options[n];
            }
        }
        this.take(p, { text, optionIndex, responder: displayName(msg.from) });
    }
    findByRequest(requestId, chatId) {
        for (const p of this.pending.values())
            if (p.request.id === requestId && p.chatId === chatId)
                return p;
        return undefined;
    }
    take(p, reply) {
        this.pending.delete(`${p.chatId}:${p.messageId}`);
        p.resolve(reply);
    }
    /** List chats that have messaged the bot recently, to find your chat id. */
    async discoverChats() {
        const updates = await this.call("getUpdates", { timeout: 0 });
        const seen = new Map();
        for (const u of updates) {
            const m = u.message ?? u.callback_query?.message;
            if (!m)
                continue;
            const c = m.chat;
            seen.set(c.id, { chat_id: c.id, name: c.title ?? c.username ?? c.first_name ?? "?", type: c.type ?? "?" });
        }
        return [...seen.values()];
    }
}
function displayName(u) {
    return u ? (u.username ? `@${u.username}` : u.first_name) : undefined;
}
function truncate(s, n) {
    return s.length <= n ? s : s.slice(0, n - 1) + "…";
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
//# sourceMappingURL=telegram.js.map