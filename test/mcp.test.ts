import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server.js";
import { Router } from "../src/router.js";
import { FakeChannel, memStore, testConfig, until } from "./helpers.js";

async function connect() {
  const ch = new FakeChannel();
  const router = new Router({ config: testConfig({ teammates: [] }), store: memStore(), channels: [ch], log: () => {} });
  const server = createMcpServer(router);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-agent", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { ch, router, client };
}

const parse = (res: unknown) => JSON.parse((res as { content: Array<{ text: string }> }).content[1].text);

describe("MCP server", () => {
  it("lists the tools", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["ask_expert", "cancel_request", "get_answer"]);
  });

  it("blocking ask_expert returns the human answer", async () => {
    const { client, ch } = await connect();
    const call = client.callTool({ name: "ask_expert", arguments: { question: "Design A or B?", category: "architecture", options: ["A", "B"], wait_seconds: 2 } });
    await until(() => ch.asked().length === 1);
    ch.answer("owner", "A", 0);
    const r = parse(await call);
    expect(r).toMatchObject({ status: "answered", answer: "A", selected_option: "A", answered_by_role: "owner" });
  });

  it("async ask_expert then get_answer polling", async () => {
    const { client, ch } = await connect();
    const first = parse(await client.callTool({ name: "ask_expert", arguments: { question: "Is the rollback plan enough?", category: "deploy" } }));
    expect(first.status).toBe("pending");
    const pending = parse(await client.callTool({ name: "get_answer", arguments: { request_id: first.request_id } }));
    expect(pending.status).toBe("pending");
    await until(() => ch.asked().length === 1);
    ch.answer("owner", "Add a feature flag too.");
    const done = parse(await client.callTool({ name: "get_answer", arguments: { request_id: first.request_id, wait_seconds: 1 } }));
    expect(done).toMatchObject({ status: "answered", answer: "Add a feature flag too." });
  });

  it("errors on an unknown request id", async () => {
    const { client } = await connect();
    const r = (await client.callTool({ name: "get_answer", arguments: { request_id: "nope" } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });
});
