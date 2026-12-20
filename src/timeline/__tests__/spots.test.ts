// Spots, occupancy, ways, and putting a holder's things down (2026-12-20).
//
// The caller is a clock-driven one whose units have duration: several
// characters stand at positions inside one location, and one may stand where
// another must pass. The engine records positions, who is on them, and the
// ordered positions a way passes over; it never says whether a way is
// blocked or a position full (hard rule 2) -- a capacity is data the caller
// compares.
//
// Neutral fixture: a field with plots, a granary with an anchored plot, a
// depot of stewards. Plots are positions; "furrow" is a way across them.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { initializeSchema } from "../../db/schema.js";
import { createGame } from "../../tools/game.js";
import { createCharacter } from "../../tools/character.js";
import { createLocation } from "../../tools/world.js";
import { createItem } from "../../tools/inventory.js";
import { createResolver, type IntendedChange, type Mechanic } from "../resolve.js";
import { currentStoryTime } from "../clock.js";
import { exportTimeline } from "../export.js";
import { timelineDivergences } from "../checkpoint.js";
import { replay } from "../replay.js";
import { createSpot, spotsAt, occupantsAlongWay, returnHeldItems } from "../spots.js";

describe("spots", () => {
  let db: Database.Database;
  let gameId: string;
  let field: string;
  let granary: string;
  let stewardA: string;
  let stewardB: string;
  let stewardC: string;
  let sack: string;

  beforeEach(() => {
    db = createTestDb();
    gameId = createGame({ name: "grain depot", setting: "test", style: "test" }).id;
    field = createLocation({ gameId, name: "field", description: "test" }).id;
    granary = createLocation({ gameId, name: "granary", description: "test" }).id;
    stewardA = createCharacter({ gameId, name: "steward a", isPlayer: false, locationId: field }).id;
    stewardB = createCharacter({ gameId, name: "steward b", isPlayer: false, locationId: field }).id;
    stewardC = createCharacter({ gameId, name: "steward c", isPlayer: false, locationId: field }).id;
    sack = createItem({ gameId, ownerId: granary, ownerType: "location", name: "sack of grain" }).id;
  });

  afterEach(() => destroyTestDb());

  function resolve(changes: readonly IntendedChange[]) {
    const mechanic: Mechanic = { name: "TEND", adjudicate: () => ({ changes, description: "tend" }) };
    return createResolver({ mechanics: [mechanic] }).resolve({ gameId, mechanic: "TEND" });
  }
  const now = () => {
    const story = currentStoryTime(gameId);
    if (!story) throw new Error("no clock");
    return story.t;
  };
  const stand = (characterId: string, spotId: string | null) =>
    resolve([{ kind: "set", entityId: characterId, key: "spot_id", value: spotId }]);

  describe("creating", () => {
    it("createSpot records a row, a `spot` entity, and one fact per non-null column only", () => {
      const spot = createSpot({ gameId, locationId: field });
      expect(spot.locationId).toBe(field);
      expect(spot.anchorItemId).toBeNull();
      expect(spot.capacity).toBeNull();
      const entity = db.prepare(`SELECT kind, game_id FROM entities WHERE id = ?`).get(spot.id);
      expect(entity).toEqual({ kind: "spot", game_id: gameId });
      const keys = (db.prepare(`SELECT key FROM facts WHERE entity_id = ? ORDER BY key`).all(spot.id) as { key: string }[]).map((r) => r.key);
      expect(keys).toEqual(["game_id", "location_id"]);
    });

    it("carries an anchor item and a capacity, and stores the capacity without enforcing it", () => {
      const spot = createSpot({ gameId, locationId: granary, anchorItemId: sack, capacity: 1 });
      expect(spot).toEqual(expect.objectContaining({ anchorItemId: sack, capacity: 1 }));
      const snap = replay({ gameId, t: now() });
      expect(snap.entities.find((e) => e.id === spot.id)?.facts["capacity"].value).toBe("1");
    });

    it("refuses a location, an anchor item or a way step that is missing or of another game, before writing", () => {
      const other = createGame({ name: "other", setting: "test", style: "test" }).id;
      const foreignLocation = createLocation({ gameId: other, name: "x", description: "x" }).id;
      const foreignItem = createItem({ gameId: other, ownerId: foreignLocation, ownerType: "location", name: "x" }).id;
      const before = db.prepare(`SELECT COUNT(*) AS n FROM spots`).get();
      expect(() => createSpot({ gameId, locationId: "nowhere" })).toThrow(/location/);
      expect(() => createSpot({ gameId, locationId: foreignLocation })).toThrow(/location/);
      expect(() => createSpot({ gameId, locationId: field, anchorItemId: foreignItem })).toThrow(/item/);
      expect(() => createSpot({ gameId, locationId: field, way: ["nowhere"] })).toThrow(/spot/);
      expect(() => createSpot({ gameId, locationId: field, capacity: -1 })).toThrow(/capacity/);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM spots`).get()).toEqual(before);
    });

    it("is creatable in a resolution by a `create` leg, and a later leg may name it by ref", () => {
      const outcome = resolve([
        { kind: "create", ref: "plot", entityKind: "spot", columns: { location_id: field, capacity: 2 } },
        { kind: "set", entityId: stewardA, key: "spot_id", value: { ref: "plot" } },
      ]);
      const plot = outcome.created[0].entityId;
      expect(outcome.created[0].entityKind).toBe("spot");
      expect(db.prepare(`SELECT spot_id FROM characters WHERE id = ?`).get(stewardA)).toEqual({ spot_id: plot });
    });

    it("a `create` leg is held to the same references: a location of another game is refused and nothing lands", () => {
      const other = createGame({ name: "other", setting: "test", style: "test" }).id;
      const foreign = createLocation({ gameId: other, name: "x", description: "x" }).id;
      expect(() => resolve([{ kind: "create", ref: "plot", entityKind: "spot", columns: { location_id: foreign } }])).toThrow(/location/);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM spots`).get()).toEqual({ n: 0 });
    });

    it("every column reads at a past t like any projected column, and a capacity set later is a new interval", () => {
      const spot = createSpot({ gameId, locationId: field, capacity: 1 });
      const t1 = now();
      resolve([{ kind: "set", entityId: spot.id, key: "capacity", value: 3 }]);
      const t2 = now();
      const at = (t: number) => replay({ gameId, t }).entities.find((e) => e.id === spot.id)?.facts["capacity"]?.value;
      expect(at(t1)).toBe("1");
      expect(at(t2)).toBe("3");
    });
  });

  describe("occupancy", () => {
    it("a character is placed on a spot with the existing `set`, and cleared with null", () => {
      const spot = createSpot({ gameId, locationId: field });
      stand(stewardA, spot.id);
      expect(db.prepare(`SELECT spot_id FROM characters WHERE id = ?`).get(stewardA)).toEqual({ spot_id: spot.id });
      stand(stewardA, null);
      expect(db.prepare(`SELECT spot_id FROM characters WHERE id = ?`).get(stewardA)).toEqual({ spot_id: null });
    });

    it("refuses a spot that does not exist or belongs to another game, leaving the character where it was", () => {
      const other = createGame({ name: "other", setting: "test", style: "test" }).id;
      const foreignLocation = createLocation({ gameId: other, name: "x", description: "x" }).id;
      const foreignSpot = createSpot({ gameId: other, locationId: foreignLocation }).id;
      const spot = createSpot({ gameId, locationId: field });
      stand(stewardA, spot.id);
      expect(() => stand(stewardA, "nowhere")).toThrow(/spot/);
      expect(() => stand(stewardA, foreignSpot)).toThrow(/spot/);
      expect(db.prepare(`SELECT spot_id FROM characters WHERE id = ?`).get(stewardA)).toEqual({ spot_id: spot.id });
    });

    it("does not check capacity, or that the spot's location is the character's: both are the caller's policy", () => {
      const spot = createSpot({ gameId, locationId: granary, capacity: 1 });
      stand(stewardA, spot.id);
      stand(stewardB, spot.id); // over capacity; stewardB's location_id is the field
      expect(spotsAt({ gameId, t: now(), locationId: granary })[0].occupants).toEqual([stewardA, stewardB]);
    });

    it("an existing game's facts, checkpoint and export are unchanged by the new column and table", () => {
      // A game written before this change: no spots table, no spot_id column.
      // Triggers reference the column, so drop them first; startup re-creates them.
      db.exec(`DROP TRIGGER IF EXISTS timeline_characters_ai; DROP TRIGGER IF EXISTS timeline_characters_au; DROP TRIGGER IF EXISTS timeline_characters_ad`);
      db.exec(`ALTER TABLE characters DROP COLUMN spot_id`);
      db.exec(`DROP TABLE spots`);
      const factsBefore = db.prepare(`SELECT entity_id, key, value, valid_from_t, valid_to_t FROM facts ORDER BY entity_id, key, valid_from_t`).all();
      const exportBefore = JSON.stringify(exportTimeline(gameId));
      const clockBefore = now();

      initializeSchema(); // the next startup

      expect(db.prepare(`SELECT name FROM pragma_table_info('characters') WHERE name = 'spot_id'`).get()).toBeDefined();
      expect(db.prepare(`SELECT entity_id, key, value, valid_from_t, valid_to_t FROM facts ORDER BY entity_id, key, valid_from_t`).all()).toEqual(factsBefore);
      expect(JSON.stringify(exportTimeline(gameId))).toBe(exportBefore);
      expect(now()).toBe(clockBefore);
      expect(timelineDivergences(gameId)).toEqual([]);
      // and the new column works afterwards
      const spot = createSpot({ gameId, locationId: field });
      stand(stewardA, spot.id);
      expect(timelineDivergences(gameId)).toEqual([]);
    });
  });

  describe("queries", () => {
    it("spotsAt: spots in a location with their occupants, as rows, in creation order", () => {
      const p1 = createSpot({ gameId, locationId: field, capacity: 2 });
      const p2 = createSpot({ gameId, locationId: field });
      createSpot({ gameId, locationId: granary });
      stand(stewardB, p1.id);
      stand(stewardA, p1.id);
      const rows = spotsAt({ gameId, t: now(), locationId: field });
      expect(rows.map((r) => r.spotId)).toEqual([p1.id, p2.id]);
      expect(rows[0]).toEqual({ spotId: p1.id, locationId: field, anchorItemId: null, capacity: 2, way: [], occupants: [stewardA, stewardB] });
      expect(rows[1].occupants).toEqual([]);
    });

    it("spotsAt: spots anchored to an item", () => {
      const anchored = createSpot({ gameId, locationId: granary, anchorItemId: sack });
      createSpot({ gameId, locationId: granary });
      expect(spotsAt({ gameId, t: now(), anchorItemId: sack }).map((r) => r.spotId)).toEqual([anchored.id]);
    });

    it("spotsAt requires a location or an anchor item to ask about", () => {
      expect(() => spotsAt({ gameId, t: now() })).toThrow(/locationId|anchorItemId/);
    });

    it("answers at a past t: who was where, and spots that did not yet exist are absent", () => {
      const p1 = createSpot({ gameId, locationId: field });
      stand(stewardA, p1.id);
      const t1 = now();
      stand(stewardA, null);
      createSpot({ gameId, locationId: field });
      expect(spotsAt({ gameId, t: t1, locationId: field })).toHaveLength(1);
      expect(spotsAt({ gameId, t: t1, locationId: field })[0].occupants).toEqual([stewardA]);
      expect(spotsAt({ gameId, t: now(), locationId: field })[0].occupants).toEqual([]);
    });

    it("a destroyed spot is not listed afterwards, and its occupants are listed nowhere", () => {
      const p1 = createSpot({ gameId, locationId: field });
      stand(stewardA, p1.id);
      const t1 = now();
      resolve([{ kind: "destroy", entityId: p1.id }]);
      expect(spotsAt({ gameId, t: now(), locationId: field })).toEqual([]);
      expect(spotsAt({ gameId, t: t1, locationId: field })[0].occupants).toEqual([stewardA]);
    });
  });

  describe("ways", () => {
    it("a way is the ordered spots passed over to reach a spot; the target is the last row, at step = the number passed over", () => {
      const a = createSpot({ gameId, locationId: field, capacity: 1 });
      const b = createSpot({ gameId, locationId: field, capacity: 2 });
      const target = createSpot({ gameId, locationId: field, way: [a.id, b.id], capacity: 1 });
      stand(stewardA, a.id);
      stand(stewardB, b.id);
      stand(stewardC, b.id);
      const rows = occupantsAlongWay({ gameId, t: now(), spotId: target.id });
      expect(rows).toEqual([
        { spotId: a.id, step: 0, capacity: 1, occupants: [stewardA] },
        { spotId: b.id, step: 1, capacity: 2, occupants: [stewardB, stewardC] },
        { spotId: target.id, step: 2, capacity: 1, occupants: [] },
      ]);
    });

    it("a spot with no way answers with itself alone at step 0", () => {
      const only = createSpot({ gameId, locationId: field });
      expect(occupantsAlongWay({ gameId, t: now(), spotId: only.id })).toEqual([{ spotId: only.id, step: 0, capacity: null, occupants: [] }]);
    });

    it("one spot may lie on several ways", () => {
      const shared = createSpot({ gameId, locationId: field });
      const t1 = createSpot({ gameId, locationId: field, way: [shared.id] });
      const t2 = createSpot({ gameId, locationId: field, way: [shared.id] });
      stand(stewardA, shared.id);
      for (const target of [t1, t2]) {
        expect(occupantsAlongWay({ gameId, t: now(), spotId: target.id })[0]).toEqual(expect.objectContaining({ spotId: shared.id, occupants: [stewardA] }));
      }
    });

    it("a way is versioned like any column: reading at a past t gives the way as it was", () => {
      const a = createSpot({ gameId, locationId: field });
      const b = createSpot({ gameId, locationId: field });
      const target = createSpot({ gameId, locationId: field, way: [a.id] });
      const t1 = now();
      resolve([{ kind: "set", entityId: target.id, key: "way", value: JSON.stringify([b.id]) }]);
      expect(occupantsAlongWay({ gameId, t: t1, spotId: target.id }).map((r) => r.spotId)).toEqual([a.id, target.id]);
      expect(occupantsAlongWay({ gameId, t: now(), spotId: target.id }).map((r) => r.spotId)).toEqual([b.id, target.id]);
    });

    it("refuses a way naming a missing spot, a spot of another game, itself, or the same spot twice -- on set as on create", () => {
      const other = createGame({ name: "other", setting: "test", style: "test" }).id;
      const foreignSpot = createSpot({ gameId: other, locationId: createLocation({ gameId: other, name: "x", description: "x" }).id }).id;
      const a = createSpot({ gameId, locationId: field });
      const target = createSpot({ gameId, locationId: field, way: [a.id] });
      const setWay = (value: unknown) => resolve([{ kind: "set", entityId: target.id, key: "way", value: typeof value === "string" ? value : JSON.stringify(value) }]);
      expect(() => setWay(["nowhere"])).toThrow(/way/);
      expect(() => setWay([foreignSpot])).toThrow(/way/);
      expect(() => setWay([target.id])).toThrow(/way/);
      expect(() => setWay([a.id, a.id])).toThrow(/way/);
      expect(() => setWay("not a list")).toThrow(/way/);
      expect(() => createSpot({ gameId, locationId: field, way: [a.id, a.id] })).toThrow(/way/);
      expect(occupantsAlongWay({ gameId, t: now(), spotId: target.id }).map((r) => r.spotId)).toEqual([a.id, target.id]);
    });

    it("refuses a spot that does not exist at t", () => {
      const a = createSpot({ gameId, locationId: field });
      expect(() => occupantsAlongWay({ gameId, t: now(), spotId: "nowhere" })).toThrow(/spot/);
      expect(() => occupantsAlongWay({ gameId, t: 0, spotId: a.id })).toThrow(/spot/);
    });

    it("a step destroyed since the way was written is left out and the others keep their step numbers", () => {
      const a = createSpot({ gameId, locationId: field });
      const b = createSpot({ gameId, locationId: field });
      const target = createSpot({ gameId, locationId: field, way: [a.id, b.id] });
      resolve([{ kind: "destroy", entityId: a.id }]);
      expect(occupantsAlongWay({ gameId, t: now(), spotId: target.id }).map((r) => [r.spotId, r.step])).toEqual([
        [b.id, 1],
        [target.id, 2],
      ]);
    });

    it("rows carry no verdict: exactly spotId, step, capacity, occupants (and spotsAt exactly its six keys)", () => {
      const a = createSpot({ gameId, locationId: field, capacity: 1 });
      const target = createSpot({ gameId, locationId: field, way: [a.id] });
      stand(stewardA, a.id);
      for (const row of occupantsAlongWay({ gameId, t: now(), spotId: target.id })) {
        expect(Object.keys(row).sort()).toEqual(["capacity", "occupants", "spotId", "step"]);
      }
      expect(Object.keys(spotsAt({ gameId, t: now(), locationId: field })[0]).sort()).toEqual(
        ["anchorItemId", "capacity", "locationId", "occupants", "spotId", "way"]
      );
    });
  });

  describe("returnHeldItems", () => {
    function holdAll(...names: string[]) {
      return names.map((name) => createItem({ gameId, ownerId: stewardA, ownerType: "character", name }).id);
    }

    it("returns a `set` pair (owner_id then owner_type) per held item, in creation order, except those kept", () => {
      const [i1, i2, i3] = holdAll("one", "two", "three");
      createItem({ gameId, ownerId: stewardB, ownerType: "character", name: "not held by a" });
      const changes = returnHeldItems({ gameId, t: now(), holderId: stewardA, locationId: granary, keep: [i2] });
      expect(changes).toEqual([
        { kind: "set", entityId: i1, key: "owner_id", value: granary },
        { kind: "set", entityId: i1, key: "owner_type", value: "location" },
        { kind: "set", entityId: i3, key: "owner_id", value: granary },
        { kind: "set", entityId: i3, key: "owner_type", value: "location" },
      ]);
    });

    it("applied in a resolution, the items belong to the location; the kept one stays", () => {
      const [i1, i2] = holdAll("one", "two");
      resolve(returnHeldItems({ gameId, t: now(), holderId: stewardA, locationId: granary, keep: [i2] }));
      expect(db.prepare(`SELECT owner_id, owner_type FROM items WHERE id = ?`).get(i1)).toEqual({ owner_id: granary, owner_type: "location" });
      expect(db.prepare(`SELECT owner_id, owner_type FROM items WHERE id = ?`).get(i2)).toEqual({ owner_id: stewardA, owner_type: "character" });
    });

    it("reads ownership at t, ignores keep ids that are not held, and is empty for an empty-handed holder", () => {
      const [i1] = holdAll("one");
      const t1 = now();
      resolve(returnHeldItems({ gameId, t: t1, holderId: stewardA, locationId: granary, keep: ["unheld"] }));
      expect(returnHeldItems({ gameId, t: t1, holderId: stewardA, locationId: granary, keep: [] }).map((c) => c.entityId)).toEqual([i1, i1]);
      expect(returnHeldItems({ gameId, t: now(), holderId: stewardA, locationId: granary, keep: [] })).toEqual([]);
    });

    it("refuses a holder that is not a character, or a location that is not a location, of this game at t", () => {
      expect(() => returnHeldItems({ gameId, t: now(), holderId: field, locationId: granary, keep: [] })).toThrow(/holder/);
      expect(() => returnHeldItems({ gameId, t: now(), holderId: stewardA, locationId: stewardB, keep: [] })).toThrow(/location/);
    });
  });
});
