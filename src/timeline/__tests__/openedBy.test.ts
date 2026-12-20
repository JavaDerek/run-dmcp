// `factIntervalsOpenedBy` -- which fact intervals one event opened, read-only.
//
// A caller that writes a number at a resolution (say, the t at which something
// lasting ends) and later overwrites it early closes the first fact's interval
// at the later t. The engine already holds that truth -- facts are
// interval-versioned -- but a caller could not ask for the intervals one
// resolution opened, so it kept a second copy of them. This is the question.
//
// Fixtures: grain, treasury, population. Mechanic names are throwaway.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { createGame } from "../../tools/game.js";
import { createResource } from "../../tools/resource.js";
import * as constraintTools from "../../tools/constraint.js";
import { declareTimeAxis, setStoryTime } from "../clock.js";
import { createResolver, type Mechanic, type IntendedChange } from "../resolve.js";
import { factIntervalsOpenedBy } from "../provenance.js";
import { ConstraintViolationError } from "../registry.js";

describe("factIntervalsOpenedBy", () => {
  let db: Database.Database;
  let gameId: string;
  let grain: string;
  let treasury: string;

  beforeEach(() => {
    db = createTestDb();
    gameId = createGame({ name: "grain depot", setting: "test", style: "test" }).id;
    grain = createResource({ gameId, ownerType: "game", name: "grain", value: 50 }).id;
    treasury = createResource({ gameId, ownerType: "game", name: "treasury", value: 50, minValue: 0, maxValue: 100 }).id;
    constraintTools.declareBoundedConstraint({ gameId, resourceId: treasury });
    constraintTools.declareResolveOnlyConstraint({ gameId, resourceId: grain });
  });
  afterEach(() => destroyTestDb());

  const WRITE: Mechanic = {
    name: "WRITE",
    adjudicate: ({ parameters }) => ({ changes: parameters.changes as IntendedChange[] }),
  };
  const resolver = () => createResolver({ mechanics: [WRITE] });
  const set = (entityId: string, value: number): IntendedChange => ({ kind: "write", entityId, key: "value", mode: "set", value });

  it("an interval the resolution opened is still open: validToT null", () => {
    const outcome = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 70)] } });
    const found = factIntervalsOpenedBy({ gameId, eventId: outcome.eventId });
    expect(found).toEqual([
      { factId: outcome.transitions[0].factId, entityId: grain, key: "value", value: "70.0", validFromT: outcome.transitions[0].t, validToT: null },
    ]);
  });

  it("a later overwrite closes it at the later t, and the first resolution still reports it", () => {
    const first = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 70)] } });
    const second = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 10)] } });
    const [closed] = factIntervalsOpenedBy({ gameId, eventId: first.eventId });
    expect(closed.value).toBe("70.0");
    expect(closed.validToT).toBe(second.transitions[0].t);
    expect(closed.validToT).toBeGreaterThan(closed.validFromT);
    const [open] = factIntervalsOpenedBy({ gameId, eventId: second.eventId });
    expect(open).toMatchObject({ value: "10.0", validToT: null });
  });

  it("two keys in one resolution are both returned, in a deterministic order", () => {
    const outcome = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(treasury, 20), set(grain, 5)] } });
    const found = factIntervalsOpenedBy({ gameId, eventId: outcome.eventId });
    expect(found.map((f) => [f.entityId, f.value])).toEqual(expect.arrayContaining([[treasury, "20.0"], [grain, "5.0"]]));
    expect(found).toHaveLength(2);
    expect(found).toEqual(factIntervalsOpenedBy({ gameId, eventId: outcome.eventId }));
    // validFromT ascending; here that is also the order the two legs were written.
    expect(found.map((f) => f.entityId)).toEqual([treasury, grain]);
    expect(found[0].validFromT).toBeLessThan(found[1].validFromT);
  });

  it("a set leg and a create leg of the resolution are opened by it too", () => {
    const outcome = resolver().resolve({
      gameId,
      mechanic: "WRITE",
      parameters: { changes: [{ kind: "create", ref: "a", entityKind: "resource", columns: { owner_type: "game", name: "population", value: 3, created_at: "2026-01-01T00:00:00.000Z" } }] },
    });
    const keys = factIntervalsOpenedBy({ gameId, eventId: outcome.eventId }).map((f) => f.key);
    expect(keys).toContain("value");
    expect(keys).toContain("name");
  });

  it("a write that changes nothing opens nothing: an event that opened nothing gives []", () => {
    const outcome = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 50)] } });
    expect(factIntervalsOpenedBy({ gameId, eventId: outcome.eventId })).toEqual([]);
  });

  it("an unknown event id gives []", () => {
    expect(factIntervalsOpenedBy({ gameId, eventId: "no-such-event" })).toEqual([]);
  });

  it("a projection event that opened a fact is answerable directly (opened_by_event_id)", () => {
    const row = db.prepare(`SELECT opened_by_event_id AS id FROM facts WHERE entity_id = ? AND key = 'value'`).get(grain) as { id: string };
    const found = factIntervalsOpenedBy({ gameId, eventId: row.id });
    expect(found.map((f) => f.key)).toContain("value");
    expect(found.every((f) => f.entityId === grain || f.entityId.length > 0)).toBe(true);
  });

  it("is scoped to the game: the same event id asked through another game gives []", () => {
    const outcome = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 70)] } });
    const other = createGame({ name: "other depot", setting: "test", style: "test" }).id;
    expect(factIntervalsOpenedBy({ gameId: other, eventId: outcome.eventId })).toEqual([]);
    expect(factIntervalsOpenedBy({ gameId, eventId: outcome.eventId })).toHaveLength(1);
  });

  it("a rolled-back resolution leaves none", () => {
    const before = db.prepare(`SELECT COUNT(*) AS c FROM facts`).get() as { c: number };
    expect(() =>
      resolver().resolve({
        gameId,
        mechanic: "WRITE",
        parameters: { changes: [set(grain, 11), { kind: "write", entityId: treasury, key: "value", mode: "set", value: 500 }] },
      })
    ).toThrow(ConstraintViolationError);
    expect(db.prepare(`SELECT COUNT(*) AS c FROM facts`).get()).toEqual(before);
    for (const e of db.prepare(`SELECT id FROM events WHERE game_id = ?`).all(gameId) as { id: string }[]) {
      expect(factIntervalsOpenedBy({ gameId, eventId: e.id }).some((f) => f.value === "11.0")).toBe(false);
    }
  });

  it("a resolution recorded before this feature (no list in its causes) answers []", () => {
    const outcome = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 70)] } });
    db.exec(`DROP TRIGGER IF EXISTS timeline_events_immutable`);
    db.prepare(`UPDATE events SET causes = json_remove(causes, '$.opened_fact_ids') WHERE id = ?`).run(outcome.eventId);
    expect(factIntervalsOpenedBy({ gameId, eventId: outcome.eventId })).toEqual([]);
  });

  describe("two writes at one t (a counter axis does not advance on a write)", () => {
    beforeEach(() => {
      declareTimeAxis({ gameId, axis: { kind: "counter", unit: "turn" } });
      setStoryTime({ gameId, t: 100 });
    });

    it("an overwrite at exactly the t the first was opened at leaves a zero-width interval, still reported", () => {
      const first = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 70)] } });
      const second = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 10)] } });
      const [a] = factIntervalsOpenedBy({ gameId, eventId: first.eventId });
      expect(a).toMatchObject({ value: "70.0", validFromT: 100, validToT: 100 });
      const [b] = factIntervalsOpenedBy({ gameId, eventId: second.eventId });
      expect(b).toMatchObject({ value: "10.0", validFromT: 100, validToT: null });
    });

    it("a stop then a new start inside one resolution: both intervals are reported, the stop one zero-width, in write order", () => {
      const outcome = resolver().resolve({ gameId, mechanic: "WRITE", parameters: { changes: [set(grain, 0), set(grain, 90)] } });
      const found = factIntervalsOpenedBy({ gameId, eventId: outcome.eventId });
      expect(found.map((f) => [f.value, f.validFromT, f.validToT])).toEqual([
        ["0.0", 100, 100],
        ["90.0", 100, null],
      ]);
    });
  });

  it("both lookups by opened_by_event_id use the index, not a scan of facts", () => {
    const plan = (sql: string, ...args: unknown[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("\n");
    // resolveProposal's collection of the facts a resolution opened
    expect(
      plan(`SELECT f.id FROM facts f WHERE f.opened_by_event_id IN (SELECT id FROM events WHERE rowid > ? AND game_id = ?) ORDER BY f.rowid`, 0, gameId)
    ).toContain("USING INDEX idx_facts_opened_by_event");
    // factIntervalsOpenedBy's candidate arm (the listed-ids arm is by primary key)
    expect(plan(`SELECT id FROM facts WHERE opened_by_event_id = ?`, "x")).toContain("USING INDEX idx_facts_opened_by_event");
  });
});
