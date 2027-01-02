// The record of turns an EXTERNAL resolver decided (DESIGN.md §5.9).
//
// The resolver here is a ledger in a byte string: its state is a list of the
// commands it has been given, and it answers with a line of text. The engine
// never reads either, which is the whole point.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { getDatabase } from "../../db/connection.js";
import { initializeSchema } from "../../db/schema.js";
import { createGame } from "../../tools/game.js";
import { currentStoryTime, declareTimeAxis } from "../clock.js";
import { timelineDivergences } from "../checkpoint.js";
import { exportTimeline, importTimeline } from "../export.js";
import { saveDatabase, loadDatabase } from "../../db/snapshot.js";
import {
  attachToExternalEntry,
  commitExternalTurn,
  externalCheckpointBytes,
  externalCheckpointRef,
  externalEntries,
  externalHead,
  externalOpening,
  ExternalRecordError,
  openExternalRecord,
  recordExternalImprovised,
  replayExternalRecord,
  takeBackExternalTurn,
  type ExternalEntry,
} from "../externalRecord.js";

const bytes = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
const str = (b: Uint8Array) => Buffer.from(b).toString("utf8");

/** The external resolver: pure, and unknown to the engine. */
const resolveOutside = (checkpoint: Uint8Array, { command }: { command: string }) => ({
  checkpoint: bytes(`${str(checkpoint)}|${command}`),
  text: `counted ${command}`,
});

let db: Database.Database;
let gameId: string;

const newGame = () => createGame({ name: "The Granary", setting: "grain", style: "plain" }).id;

beforeEach(() => {
  db = createTestDb();
  gameId = newGame();
});
afterEach(() => destroyTestDb());

const open = (id = gameId) => openExternalRecord({ gameId: id, checkpoint: bytes("start"), text: "the opening" });

/** One turn from the head, the way a client does it. */
function play(turnId: string, command: string, id = gameId) {
  const head = externalHead(id);
  const result = resolveOutside(externalCheckpointBytes({ gameId: id, checkpoint: head.checkpoint }), { command });
  return commitExternalTurn({
    gameId: id,
    turnId,
    after: head.entryId,
    from: head.checkpoint,
    input: `please ${command}`,
    command,
    to: result.checkpoint,
    text: result.text,
  });
}

const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ExternalRecordError) return error.reason;
    throw error;
  }
  return "not refused";
};

describe("opening a record", () => {
  it("stores the first checkpoint and text, and answers the same again", () => {
    const first = open();
    expect(first.text).toBe("the opening");
    expect(first.checkpoint).toBe(externalCheckpointRef(bytes("start")));
    expect(str(externalCheckpointBytes({ gameId, checkpoint: first.checkpoint }))).toBe("start");
    const again = openExternalRecord({ gameId, checkpoint: bytes("other"), text: "other" });
    expect(again).toEqual(first);
    expect(externalHead(gameId)).toEqual({ checkpoint: first.checkpoint, turnId: null, entryId: null });
  });

  it("says there is no record before it is opened, and refuses to read or write one", () => {
    expect(externalOpening(gameId)).toBeNull();
    expect(reason(() => externalHead(gameId))).toBe("no-record");
    expect(reason(() => externalEntries({ gameId }))).toBe("no-record");
    expect(reason(() => takeBackExternalTurn(gameId))).toBe("no-record");
  });

  it("refuses a game that does not exist", () => {
    expect(() => openExternalRecord({ gameId: "nobody", checkpoint: bytes("x"), text: "" })).toThrow(/not found/);
  });

  it("refuses a checkpoint it does not hold", () => {
    open();
    expect(reason(() => externalCheckpointBytes({ gameId, checkpoint: "sha256:00" }))).toBe("unknown-checkpoint");
  });

  it("keeps two games' records apart", () => {
    const other = newGame();
    open();
    open(other);
    play("t1", "sow");
    expect(externalEntries({ gameId: other })).toEqual([]);
    expect(reason(() => externalCheckpointBytes({ gameId: other, checkpoint: externalHead(gameId).checkpoint }))).toBe(
      "unknown-checkpoint"
    );
  });
});

describe("committing a turn", () => {
  it("records the turn once, with everything it was made of, and moves the head", () => {
    const opening = open();
    const entry = play("t1", "sow");
    expect(entry).toMatchObject({
      kind: "turn",
      turnId: "t1",
      after: null,
      from: opening.checkpoint,
      input: "please sow",
      command: "sow",
      to: externalCheckpointRef(bytes("start|sow")),
      text: "counted sow",
      attachments: [],
      undone: false,
    });
    expect(externalHead(gameId)).toEqual({ checkpoint: entry.to, turnId: "t1", entryId: entry.id });
    expect(externalEntries({ gameId })).toEqual([entry]);
  });

  it("keeps the caller's own detail verbatim", () => {
    open();
    const head = externalHead(gameId);
    const entry = commitExternalTurn({
      gameId,
      turnId: "t1",
      after: null,
      from: head.checkpoint,
      input: "a",
      command: "a",
      to: bytes("b"),
      text: "c",
      detail: { route: "plain", n: [1, 2] },
    });
    expect(entry).toMatchObject({ detail: { route: "plain", n: [1, 2] } });
    expect(externalEntries({ gameId })[0]).toEqual(entry);
  });

  it("returns the first result when the same turn resolves the same position again", () => {
    open();
    const first = play("t1", "sow");
    const again = commitExternalTurn({
      gameId,
      turnId: "t1",
      after: null,
      from: first.from,
      input: "something else",
      command: "reap",
      to: bytes("elsewhere"),
      text: "a different answer",
    });
    expect(again).toEqual(first);
    expect(externalEntries({ gameId })).toHaveLength(1);
  });

  it("refuses a second turn from a position already resolved, and writes nothing", () => {
    open();
    const first = play("t1", "sow");
    const before = externalEntries({ gameId, includeUndone: true });
    expect(
      reason(() =>
        commitExternalTurn({
          gameId,
          turnId: "t2",
          after: null,
          from: first.from,
          input: "x",
          command: "x",
          to: bytes("fork"),
          text: "",
        })
      )
    ).toBe("already-resolved");
    expect(externalEntries({ gameId, includeUndone: true })).toEqual(before);
    expect(reason(() => externalCheckpointBytes({ gameId, checkpoint: externalCheckpointRef(bytes("fork")) }))).toBe(
      "unknown-checkpoint"
    );
  });

  it("refuses a position that is not live, and a checkpoint that is not that position's", () => {
    open();
    play("t1", "sow");
    const head = externalHead(gameId);
    const turn = { gameId, turnId: "t2", input: "x", command: "x", to: bytes("y"), text: "" };
    expect(reason(() => commitExternalTurn({ ...turn, after: "nothing", from: head.checkpoint }))).toBe(
      "unknown-position"
    );
    expect(reason(() => commitExternalTurn({ ...turn, after: head.entryId, from: "sha256:00" }))).toBe(
      "checkpoint-mismatch"
    );
  });

  it("chains several commands of one turn, even when one leaves the checkpoint as it was", () => {
    open();
    const head = externalHead(gameId);
    const same = externalCheckpointBytes({ gameId, checkpoint: head.checkpoint });
    const turn = { gameId, turnId: "t1", from: head.checkpoint, input: "x", command: "look", to: same, text: "t" };
    const one = commitExternalTurn({ ...turn, after: null });
    const two = commitExternalTurn({ ...turn, after: one.id });
    expect(two.id).not.toBe(one.id);
    expect(externalEntries({ gameId })).toHaveLength(2);
    expect(commitExternalTurn({ ...turn, after: null })).toEqual(one);
  });
});

describe("attachments and improvised entries", () => {
  it("adds an attachment to a committed turn without changing it", () => {
    open();
    const entry = play("t1", "sow");
    const head = externalHead(gameId);
    const attached = attachToExternalEntry({ gameId, entryId: entry.id, kind: "voice", text: "soft", by: "a clerk" });
    const retried = attachToExternalEntry({ gameId, entryId: entry.id, kind: "voice", text: "softer" });
    expect(attached.attachments).toEqual([{ kind: "voice", text: "soft", by: "a clerk" }]);
    expect(retried.attachments.map((a) => a.text)).toEqual(["soft", "softer"]);
    expect({ ...retried, attachments: [] }).toEqual(entry);
    expect(externalHead(gameId)).toEqual(head);
    expect(externalEntries({ gameId })).toHaveLength(1);
  });

  it("refuses an attachment to nothing", () => {
    open();
    expect(reason(() => attachToExternalEntry({ gameId, entryId: "no", kind: "voice", text: "x" }))).toBe(
      "unknown-entry"
    );
  });

  it("keeps an improvised entry apart: no checkpoint moves and it is not a turn", () => {
    open();
    play("t1", "sow");
    const head = externalHead(gameId);
    const entry = recordExternalImprovised({ gameId, input: "hum", detail: { said: "a tune" } });
    expect(entry).toMatchObject({ kind: "improvised", input: "hum", from: head.checkpoint, detail: { said: "a tune" } });
    expect(entry).not.toHaveProperty("to");
    expect(externalHead(gameId)).toEqual(head);
    expect(externalEntries({ gameId }).filter((e) => e.kind === "turn")).toHaveLength(1);
  });

  it("refuses an improvised entry at a checkpoint it does not hold", () => {
    open();
    expect(reason(() => recordExternalImprovised({ gameId, input: "hum", from: "sha256:00" }))).toBe(
      "unknown-checkpoint"
    );
  });
});

describe("taking back", () => {
  it("takes back the improvised entry alone, then the whole last turn, and keeps them all", () => {
    const start = open().checkpoint;
    const a = play("t1", "sow");
    play("t2", "reap");
    play("t2", "bind");
    const beforeHum = externalHead(gameId).checkpoint;
    const hum = recordExternalImprovised({ gameId, input: "hum" });

    expect(takeBackExternalTurn(gameId)).toEqual({ checkpoint: beforeHum, undone: [hum.id] });
    expect(takeBackExternalTurn(gameId).checkpoint).toBe(a.to);
    expect(externalEntries({ gameId })).toHaveLength(1);
    const all = externalEntries({ gameId, includeUndone: true });
    expect(all.map((e) => e.undone)).toEqual([false, true, true, true]);
    expect(takeBackExternalTurn(gameId).checkpoint).toBe(start);
    expect(takeBackExternalTurn(gameId)).toEqual({ checkpoint: start, undone: [] });
  });

  it("frees the position, so another turn may resolve it", () => {
    open();
    play("t1", "sow");
    takeBackExternalTurn(gameId);
    expect(play("t2", "reap")).toMatchObject({ turnId: "t2", after: null, text: "counted reap" });
  });

  it("takes an improvised entry made inside a turn back with that turn", () => {
    const start = open().checkpoint;
    play("t1", "sow");
    recordExternalImprovised({ gameId, input: "hum" });
    play("t1", "reap");
    expect(takeBackExternalTurn(gameId).checkpoint).toBe(start);
    expect(externalEntries({ gameId })).toEqual([]);
  });
});

describe("replay", () => {
  function session(): ExternalEntry[] {
    open();
    for (let i = 1; i <= 12; i++) {
      const entry = play(`t${i}`, `sow ${i}`);
      if (i % 3 === 0) attachToExternalEntry({ gameId, entryId: entry.id, kind: "voice", text: `v${i}` });
      if (i % 4 === 0) recordExternalImprovised({ gameId, input: `hum ${i}` });
      if (i % 5 === 0) {
        takeBackExternalTurn(gameId);
        takeBackExternalTurn(gameId);
      }
    }
    return externalEntries({ gameId, includeUndone: true });
  }

  it("gives the resolver each turn's own starting bytes and finds no difference", () => {
    const entries = session();
    expect(entries.some((e) => e.undone)).toBe(true);
    let calls = 0;
    const differences = replayExternalRecord({
      gameId,
      open: () => ({ checkpoint: bytes("start"), text: "the opening" }),
      resolve: (checkpoint, turn) => {
        calls++;
        return resolveOutside(checkpoint, turn);
      },
    });
    expect(differences).toEqual([]);
    expect(calls).toBe(entries.filter((e) => e.kind === "turn").length);
    expect(externalEntries({ gameId, includeUndone: true })).toEqual(entries);
  });

  it("reports what differs, as rows", () => {
    open();
    const one = play("t1", "sow");
    play("t2", "reap");
    const differences = replayExternalRecord({
      gameId,
      open: () => ({ checkpoint: bytes("start"), text: "another opening" }),
      resolve: (checkpoint, turn) =>
        turn.command === "sow" ? { ...resolveOutside(checkpoint, turn), text: "altered" } : resolveOutside(checkpoint, turn),
    });
    expect(differences).toEqual([
      { entryId: null, key: "text", recorded: "the opening", replayed: "another opening" },
      { entryId: one.id, key: "text", recorded: "counted sow", replayed: "altered" },
    ]);
  });

  it("reports a checkpoint that differs", () => {
    open();
    const one = play("t1", "sow");
    const differences = replayExternalRecord({
      gameId,
      resolve: () => ({ checkpoint: bytes("drift"), text: "counted sow" }),
    });
    expect(differences).toEqual([
      { entryId: one.id, key: "checkpoint", recorded: one.to, replayed: externalCheckpointRef(bytes("drift")) },
    ]);
  });
});

describe("on the timeline", () => {
  it("survives an export and import, order and all", () => {
    open();
    play("t1", "sow");
    const two = play("t2", "reap");
    attachToExternalEntry({ gameId, entryId: two.id, kind: "voice", text: "v" });
    recordExternalImprovised({ gameId, input: "hum" });
    takeBackExternalTurn(gameId);
    const entries = externalEntries({ gameId, includeUndone: true });
    const head = externalHead(gameId);
    const artifact = exportTimeline(gameId);

    destroyTestDb();
    db = createTestDb();
    importTimeline(artifact);
    expect(externalEntries({ gameId, includeUndone: true })).toEqual(entries);
    expect(externalHead(gameId)).toEqual(head);
    expect(str(externalCheckpointBytes({ gameId, checkpoint: head.checkpoint }))).toBe("start|sow|reap");
  });

  it("survives a saved database", () => {
    open();
    play("t1", "sow");
    const head = externalHead(gameId);
    const saved = saveDatabase();
    destroyTestDb();
    db = createTestDb();
    loadDatabase(saved);
    expect(externalHead(gameId)).toEqual(head);
  });

  it("is kept in events, which nothing may edit or remove", () => {
    open();
    play("t1", "sow");
    expect(() => db.exec("UPDATE events SET causes = NULL")).toThrow(/never changes/);
    expect(() => db.exec("DELETE FROM events")).toThrow(/never deleted/);
  });

  it("ticks the engine's own sequence axis once per write, and leaves a declared axis alone", () => {
    const t = () => (currentStoryTime(gameId) as { t: number }).t;
    let before = t();
    open();
    expect(t()).toBe(before + 1);
    play("t1", "sow");
    expect(t()).toBe(before + 2);
    play("t1", "sow");
    before = t();
    expect(timelineDivergences(gameId)).toEqual([]);

    declareTimeAxis({ gameId, axis: { kind: "counter", unit: "turn" } });
    play("t3", "reap");
    expect(t()).toBe(before);
  });

  it("is still there when the file is opened again", () => {
    destroyTestDb();
    const dir = mkdtempSync(join(tmpdir(), "external-record-"));
    try {
      process.env.DMCP_DB_PATH = join(dir, "world.db");
      db = createTestDbOnDisk();
      const id = newGame();
      open(id);
      play("t1", "sow", id);
      destroyTestDb();
      process.env.DMCP_DB_PATH = join(dir, "world.db");
      db = createTestDbOnDisk();
      expect(externalHead(id).turnId).toBe("t1");
    } finally {
      destroyTestDb();
      process.env.DMCP_DB_PATH = ":memory:";
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function createTestDbOnDisk(): Database.Database {
  const handle = getDatabase();
  initializeSchema();
  return handle;
}
