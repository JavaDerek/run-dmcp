// Saving a whole world's state and putting it back (2026-12-21).
//
// The caller is a clock-driven one whose days follow one another: what a
// household left lying at the end of one day is found at the start of the
// next. The database is in memory, so the process that lived the first day
// is gone before the next begins. `saveDatabase` hands back the bytes of
// everything the engine holds; `loadDatabase` makes a fresh engine hold the
// same. Neutral fixture: a granary, a treasury, stewards.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, destroyTestDb } from "./testDb.js";
import { saveDatabase, loadDatabase } from "../snapshot.js";
import { closeDatabase, getDatabase } from "../connection.js";
import { initializeSchema } from "../schema.js";
import { createGame } from "../../tools/game.js";
import { createCharacter } from "../../tools/character.js";
import { createLocation } from "../../tools/world.js";
import { createItem } from "../../tools/inventory.js";
import { createResource, getResource, updateResourceValue } from "../../tools/resource.js";
import { createResolver, type IntendedChange, type Mechanic } from "../../timeline/resolve.js";
import { declareTimeAxis, currentStoryTime, setStoryTime } from "../../timeline/clock.js";
import { replay } from "../../timeline/replay.js";
import { changesWithin } from "../../timeline/changes.js";
import { timelineDivergences } from "../../timeline/checkpoint.js";
import { createExtent, fitsOn } from "../../timeline/extents.js";

describe("saving and loading a database", () => {
  let gameId: string;
  let granary: string;
  let steward: string;
  let sack: string;
  let grain: string;

  beforeEach(() => {
    createTestDb();
    gameId = createGame({ name: "grain depot", setting: "test", style: "test" }).id;
    declareTimeAxis({ gameId, axis: { kind: "elapsed", unit: "minute" }, startAt: 360 });
    granary = createLocation({ gameId, name: "granary", description: "test" }).id;
    steward = createCharacter({ gameId, name: "steward", isPlayer: false, locationId: granary }).id;
    sack = createItem({ gameId, ownerId: granary, ownerType: "location", name: "sack of grain" }).id;
    grain = createResource({ gameId, ownerType: "game", name: "grain", value: 10 }).id;
  });

  afterEach(() => destroyTestDb());

  function resolve(changes: readonly IntendedChange[]) {
    const mechanic: Mechanic = { name: "TEND", adjudicate: () => ({ changes, description: "tend" }) };
    return createResolver({ mechanics: [mechanic] }).resolve({ gameId, mechanic: "TEND" });
  }
  const spend = (n: number) => updateResourceValue({ resourceId: grain, mode: "delta", value: -n });
  const now = () => {
    const story = currentStoryTime(gameId);
    if (!story) throw new Error("no clock");
    return story.t;
  };
  const grainNow = () => getResource(grain)?.value;

  it("hands back bytes, and a fresh engine loaded from them holds the same world", () => {
    resolve([{ kind: "set", entityId: sack, key: "owner_id", value: steward }]);
    const bytes = saveDatabase();
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBeGreaterThan(0);
    const before = replay({ gameId, t: now() });
    const changes = changesWithin({ gameId, t0: 0, t1: now() });

    closeDatabase(); // the process that lived the day is gone
    process.env.DMCP_DB_PATH = ":memory:";
    loadDatabase(bytes);

    expect(getResource(grain)?.value).toBe(10);
    expect(replay({ gameId, t: now() })).toEqual(before);
    expect(changesWithin({ gameId, t0: 0, t1: now() })).toEqual(changes);
    expect(timelineDivergences(gameId)).toEqual([]);
  });

  it("a world restored and then run gives exactly what the original would", () => {
    setStoryTime({ gameId, t: 400 });
    spend(3);
    const bytes = saveDatabase();
    const afterwards = () => {
      setStoryTime({ gameId, t: now() + 5 });
      spend(2);
      resolve([{ kind: "set", entityId: steward, key: "name", value: "steward two" }]);
      const t = now();
      return {
        grain: grainNow(),
        t,
        world: replay({ gameId, t }),
        changes: changesWithin({ gameId, t0: 0, t1: t }),
      };
    };
    const original = afterwards();

    closeDatabase();
    process.env.DMCP_DB_PATH = ":memory:";
    loadDatabase(bytes);
    const restored = afterwards();

    expect(restored).toEqual(original);
    expect(restored.grain).toBe(5);
  });

  it("replaces what the engine held, including a world begun in it", () => {
    const bytes = saveDatabase();
    spend(9);
    createGame({ name: "second", setting: "test", style: "test" });
    loadDatabase(bytes);
    expect(grainNow()).toBe(10);
    expect(getDatabase().prepare(`SELECT COUNT(*) AS n FROM games`).get()).toEqual({ n: 1 });
  });

  it("the saved bytes are a copy: writing on afterwards does not change them", () => {
    const bytes = saveDatabase();
    const copy = Uint8Array.from(bytes);
    spend(1);
    expect(Buffer.compare(Buffer.from(bytes), Buffer.from(copy))).toBe(0);
    loadDatabase(bytes);
    expect(grainNow()).toBe(10);
  });

  it("survives a file: the bytes written out and read back load the same", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-dmcp-snap-"));
    try {
      const file = join(dir, "world.db");
      writeFileSync(file, saveDatabase());
      spend(4);
      loadDatabase(readFileSync(file));
      expect(grainNow()).toBe(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps foreign keys on and the schema current after a load", () => {
    loadDatabase(saveDatabase());
    expect(getDatabase().pragma("foreign_keys", { simple: true })).toBe(1);
    expect(() => initializeSchema()).not.toThrow(); // idempotent over a loaded world
    expect(grainNow()).toBe(10);
  });

  it("refuses bytes that are not a database, and keeps the world it had", () => {
    expect(() => loadDatabase(new Uint8Array([1, 2, 3, 4]))).toThrow(/database/i);
    expect(() => loadDatabase(new Uint8Array(0))).toThrow(/database/i);
    expect(grainNow()).toBe(10);
  });

  it("sizes survive a save and load: what fits is the same afterwards (2026-12-21)", () => {
    createExtent({ gameId, subjectId: granary, width: 5, depth: 4, height: 2.5 });
    createExtent({ gameId, subjectId: sack, width: 1, depth: 1, onId: granary, x: 0, y: 0 });
    const probe = () => fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1 });
    const original = probe();
    expect(original).toEqual({ fits: true, x: 1, y: 0, touching: [], tooBig: false });
    const bytes = saveDatabase();
    closeDatabase();
    process.env.DMCP_DB_PATH = ":memory:";
    loadDatabase(bytes);
    expect(probe()).toEqual(original);
    expect(timelineDivergences(gameId)).toEqual([]);
  });
});
