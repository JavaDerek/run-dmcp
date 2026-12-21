// Sizes: what a thing measures, where it stands in a plane, and what fits (2026-12-21).
//
// The caller is a clock-driven one whose world is laid out in rooms: before
// it adds a piece to a room it must know whether the piece fits among what
// is already there. The engine registers each thing's footprint (width by
// depth on a plane), its height, optionally the surface its top offers, and
// where it stands on what it is on. It answers, as arithmetic on axis-aligned
// boxes, whether a thing of a given size fits and what it would touch.
// Neutral fixture: a granary floor, a bench, a crate, a sack.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { createGame } from "../../tools/game.js";
import { createLocation } from "../../tools/world.js";
import { createItem } from "../../tools/inventory.js";
import { createResolver, type IntendedChange, type Mechanic } from "../resolve.js";
import { currentStoryTime } from "../clock.js";
import { timelineDivergences } from "../checkpoint.js";
import { exportTimeline } from "../export.js";
import { createExtent, extentsOn, fitsOn } from "../extents.js";

describe("extents", () => {
  let db: Database.Database;
  let gameId: string;
  let granary: string;
  let bench: string;
  let crate: string;
  let sack: string;

  beforeEach(() => {
    db = createTestDb();
    gameId = createGame({ name: "grain depot", setting: "test", style: "test" }).id;
    granary = createLocation({ gameId, name: "granary", description: "test" }).id;
    bench = createItem({ gameId, ownerId: granary, ownerType: "location", name: "bench" }).id;
    crate = createItem({ gameId, ownerId: granary, ownerType: "location", name: "crate" }).id;
    sack = createItem({ gameId, ownerId: granary, ownerType: "location", name: "sack" }).id;
  });
  afterEach(() => destroyTestDb());

  function resolve(changes: readonly IntendedChange[]) {
    const mechanic: Mechanic = { name: "SHIFT", adjudicate: () => ({ changes, description: "shift" }) };
    return createResolver({ mechanics: [mechanic] }).resolve({ gameId, mechanic: "SHIFT" });
  }
  const now = () => {
    const story = currentStoryTime(gameId);
    if (!story) throw new Error("no clock");
    return story.t;
  };

  describe("registering", () => {
    it("records a row, an `extent` entity and one fact per non-null column only", () => {
      const e = createExtent({ gameId, subjectId: granary, width: 5, depth: 4, height: 2.5 });
      expect(e).toEqual(expect.objectContaining({ subjectId: granary, width: 5, depth: 4, height: 2.5, onId: null, x: null, y: null, topHeight: null }));
      expect(db.prepare(`SELECT kind FROM entities WHERE id = ?`).get(e.id)).toEqual({ kind: "extent" });
      const keys = (db.prepare(`SELECT key FROM facts WHERE entity_id = ? ORDER BY key`).all(e.id) as { key: string }[]).map((r) => r.key);
      expect(keys).toEqual(["depth", "game_id", "height", "subject_id", "width"]);
    });

    it("a second size for the same thing is refused", () => {
      createExtent({ gameId, subjectId: bench, width: 1, depth: 1 });
      expect(() => createExtent({ gameId, subjectId: bench, width: 2, depth: 2 })).toThrow(/already has a size/);
    });

    it("refuses a subject or a base that is not of the game, and sizes that are not positive numbers", () => {
      const other = createGame({ name: "other", setting: "t", style: "t" }).id;
      const alien = createLocation({ gameId: other, name: "x", description: "t" }).id;
      expect(() => createExtent({ gameId, subjectId: alien, width: 1, depth: 1 })).toThrow(/refused before any write/);
      expect(() => createExtent({ gameId, subjectId: bench, width: 1, depth: 1, onId: alien })).toThrow(/refused before any write/);
      expect(() => createExtent({ gameId, subjectId: bench, width: 0, depth: 1 })).toThrow(/refused before any write/);
      expect(() => createExtent({ gameId, subjectId: bench, width: 1, depth: Number.NaN })).toThrow(/refused before any write/);
      expect(() => createExtent({ gameId, subjectId: bench, width: 1, depth: 1, height: -1 })).toThrow(/refused before any write/);
      expect(() => createExtent({ gameId, subjectId: bench, width: 1, depth: 1, x: Number.POSITIVE_INFINITY })).toThrow(/refused before any write/);
    });

    it("a `create` leg with entityKind extent makes one in a resolution, and a bad set is refused", () => {
      const outcome = resolve([{ kind: "create", ref: "e", entityKind: "extent", columns: { subject_id: bench, width: 2, depth: 1, on_id: granary } }]);
      expect(outcome.created[0].entityKind).toBe("extent");
      expect(extentsOn({ gameId, t: now(), onId: granary }).map((r) => r.subjectId)).toEqual([bench]);
      expect(() => resolve([{ kind: "create", ref: "f", entityKind: "extent", columns: { subject_id: bench, width: 0, depth: 1 } }])).toThrow(/refused before any write/);
      const e = createExtent({ gameId, subjectId: crate, width: 1, depth: 1 });
      expect(() => resolve([{ kind: "set", entityId: e.id, key: "width", value: -3 }])).toThrow(/refused before any write/);
    });
  });

  describe("fitting", () => {
    beforeEach(() => {
      createExtent({ gameId, subjectId: granary, width: 5, depth: 4, height: 2.5 });
      createExtent({ gameId, subjectId: bench, width: 2, depth: 1, height: 0.5, onId: granary, x: 0, y: 0, topHeight: 0.5 });
      createExtent({ gameId, subjectId: crate, width: 1, depth: 1, height: 1, onId: granary, x: 3, y: 0 });
    });

    it("lists what stands on a region, at t, as rows in registration order", () => {
      const rows = extentsOn({ gameId, t: now(), onId: granary });
      expect(rows.map((r) => r.subjectId)).toEqual([bench, crate]);
      expect(rows[0]).toEqual(expect.objectContaining({ width: 2, depth: 1, x: 0, y: 0, topHeight: 0.5 }));
    });

    it("a thing that fits is given a place, and touches nothing", () => {
      const r = fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1, height: 1 });
      expect(r).toEqual({ fits: true, x: 2, y: 0, touching: [], tooBig: false });
    });

    it("a given place is checked as it is: overlapping a piece says which", () => {
      const r = fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1, x: 3.5, y: 0.5 });
      expect(r.fits).toBe(false);
      expect(r.touching).toEqual([crate]);
    });

    it("edges that only meet do not touch; a thing past the region's edge does not fit", () => {
      expect(fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1, x: 2, y: 0 })).toEqual(expect.objectContaining({ fits: true, touching: [] }));
      const out = fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1, x: 4.5, y: 0 });
      expect(out.fits).toBe(false);
      expect(out.touching).toEqual([]);
    });

    it("a thing taller than the room's height does not fit", () => {
      expect(fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1, height: 3 })).toEqual(expect.objectContaining({ fits: false, tooBig: true }));
    });

    it("a thing larger than the free room anywhere says so, with no place", () => {
      const r = fitsOn({ gameId, t: now(), regionId: granary, width: 6, depth: 4 });
      expect(r).toEqual({ fits: false, x: null, y: null, touching: [], tooBig: true });
      const packed = fitsOn({ gameId, t: now(), regionId: granary, width: 5, depth: 3.5 });
      expect(packed.fits).toBe(false);
      expect(packed.tooBig).toBe(false);
    });

    it("a surface offered by a thing is a region: a sack fits on the bench top, not two", () => {
      expect(fitsOn({ gameId, t: now(), regionId: bench, width: 1, depth: 1 }).fits).toBe(true);
      expect(fitsOn({ gameId, t: now(), regionId: bench, width: 3, depth: 1 }).tooBig).toBe(true);
      createExtent({ gameId, subjectId: sack, width: 1.5, depth: 1, onId: bench, x: 0, y: 0 });
      expect(fitsOn({ gameId, t: now(), regionId: bench, width: 1, depth: 1 })).toEqual(expect.objectContaining({ fits: false, tooBig: false }));
      expect(fitsOn({ gameId, t: now(), regionId: bench, width: 0.5, depth: 1 })).toEqual(expect.objectContaining({ fits: true, x: 1.5, y: 0 }));
    });

    it("`except` leaves out a piece that is itself being moved", () => {
      const r = fitsOn({ gameId, t: now(), regionId: granary, width: 1, depth: 1, x: 3, y: 0, except: [crate] });
      expect(r.fits).toBe(true);
    });

    it("a region with no size, or no surface, is refused", () => {
      expect(() => fitsOn({ gameId, t: now(), regionId: sack, width: 1, depth: 1 })).toThrow(/no size/);
      expect(() => fitsOn({ gameId, t: now(), regionId: crate, width: 1, depth: 1 })).toThrow(/no surface/);
    });

    it("reads a past t as it stood: a piece moved away frees its place", () => {
      const before = now();
      const crateExtent = extentsOn({ gameId, t: before, onId: granary }).find((r) => r.subjectId === crate);
      if (!crateExtent) throw new Error("no crate extent");
      resolve([{ kind: "set", entityId: crateExtent.extentId, key: "x", value: 0 }, { kind: "set", entityId: crateExtent.extentId, key: "y", value: 3 }]);
      const probe = { gameId, regionId: granary, width: 1, depth: 1, x: 3, y: 0 };
      expect(fitsOn({ ...probe, t: before }).fits).toBe(false);
      expect(fitsOn({ ...probe, t: now() }).fits).toBe(true);
    });
  });

  describe("history and saving", () => {
    it("is projected: checkpoint is clean and the export carries it", () => {
      createExtent({ gameId, subjectId: granary, width: 5, depth: 4, height: 2.5 });
      createExtent({ gameId, subjectId: bench, width: 2, depth: 1, onId: granary, x: 0, y: 0, topHeight: 0.5 });
      expect(timelineDivergences(gameId)).toEqual([]);
      expect(JSON.stringify(exportTimeline(gameId))).toContain("extent");
    });
  });
});
