// The external record's tools, driven as an MCP client drives them.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { createGame } from "../../tools/game.js";
import { createCoreMcpServer } from "../../mcp-server.js";

let client: Client;
let gameId: string;

beforeEach(async () => {
  createTestDb();
  gameId = createGame({ name: "The Granary", setting: "grain", style: "plain" }).id;
  const server = createCoreMcpServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
});
afterEach(async () => {
  await client.close();
  destroyTestDb();
});

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: { gameId, ...args } });
  const body = (result.content as Array<{ text: string }>)[0].text;
  return { isError: result.isError === true, body: result.isError ? body : JSON.parse(body) };
}

describe("the external record tools", () => {
  it("open, commit, attach, improvise, take back and list", async () => {
    const opening = (await call("open_external_record", { checkpoint: b64("start"), text: "the opening" })).body;
    const head = (await call("get_external_head")).body;
    expect(head).toEqual({ checkpoint: opening.checkpoint, turnId: null, entryId: null });

    const turn = {
      turnId: "t1",
      after: null,
      from: head.checkpoint,
      input: "please sow",
      command: "sow",
      to: b64("start|sow"),
      text: "sown",
      detail: JSON.stringify({ route: "plain" }),
    };
    const entry = (await call("commit_external_turn", turn)).body;
    expect(entry).toMatchObject({ kind: "turn", detail: { route: "plain" } });
    expect((await call("commit_external_turn", turn)).body.id).toBe(entry.id);
    const fork = await call("commit_external_turn", { ...turn, turnId: "t2" });
    expect(fork.isError).toBe(true);
    expect(fork.body).toMatch(/already resolved/);

    await call("attach_external_text", { entryId: entry.id, kind: "voice", text: "soft", by: "a clerk" });
    await call("record_external_improvised", { input: "hum" });
    const stored = (await call("get_external_checkpoint", { checkpoint: entry.to })).body;
    expect(stored.bytes).toBe(b64("start|sow"));

    await call("take_back_external_turn");
    await call("take_back_external_turn");
    expect((await call("list_external_entries")).body).toEqual([]);
    const all = (await call("list_external_entries", { includeUndone: true })).body;
    expect(all.map((e: { kind: string }) => e.kind)).toEqual(["turn", "improvised"]);
    expect(all[0].attachments).toEqual([{ kind: "voice", text: "soft", by: "a clerk" }]);
  });

  it("refuses bytes that are not base64 and detail that is not a JSON object", async () => {
    expect((await call("open_external_record", { checkpoint: "!!", text: "" })).isError).toBe(true);
    await call("open_external_record", { checkpoint: b64("start"), text: "" });
    expect((await call("record_external_improvised", { input: "a", detail: "[1]" })).isError).toBe(true);
    expect((await call("record_external_improvised", { input: "a", detail: "{" })).isError).toBe(true);
    expect((await call("list_external_entries")).body).toEqual([]);
  });
});
