// An event's audience (issue #18's decision, applied to events: 2026-12-20).
//
// A resolution may name an `audience` -- a list of entity ids the CALLER chose,
// the way it chose its actor. The engine records the list with the event and
// decides nothing about perception: no principal relation, no rule for who
// could have seen what. `changesWithin` may then be asked, as a scope the
// caller picks, for only the events whose audience includes one entity. Scoped,
// not filtered (replay.ts, DECISION(#18)): a scoped read is the unscoped one
// restricted to what was asked for.
//
// Fixtures: grain, treasury, population; two depots as entities of a game.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { initializeSchema } from "../../db/schema.js";
import { createGame } from "../../tools/game.js";
import { createResource } from "../../tools/resource.js";
import { createCharacter } from "../../tools/character.js";
import { changesWithin, type EventChange } from "../changes.js";
import { createResolver, ResolveProtocolError, type Mechanic } from "../resolve.js";
import { exportTimeline, importTimeline } from "../export.js";

describe("an event's audience", () => {
  let db: Database.Database;
  let gameId: string;
  let grain: string;
  let steward: string;
  let clerk: string;
  let calls = 0;

  beforeEach(() => {
    calls = 0;
    db = createTestDb();
    gameId = createGame({ name: "grain depot", setting: "test", style: "test" }).id;
    grain = createResource({ gameId, ownerType: "game", name: "grain", value: 50 }).id;
    steward = createCharacter({ gameId, name: "steward", isPlayer: false }).id;
    clerk = createCharacter({ gameId, name: "clerk", isPlayer: false }).id;
  });
  afterEach(() => destroyTestDb());

  const TICK: Mechanic = {
    name: "TICK",
    adjudicate: ({ parameters }) => {
      calls++;
      return { changes: [{ kind: "write", entityId: grain, key: "value", mode: "set", value: Number(parameters.v ?? 1) }] };
    },
  };
  const resolver = () => createResolver({ mechanics: [TICK] });
  const events = (extra: Record<string, unknown> = {}) =>
    changesWithin({ gameId, t0: 0, t1: 1e9, ...extra }).changes.filter((c): c is EventChange => c.kind === "event" && c.eventKind === "resolution.recorded");

  it("is recorded with the event and returned on its row, in the order the caller gave it", () => {
    const outcome = resolver().resolve({ gameId, mechanic: "TICK", audience: [clerk, steward] });
    const [row] = events();
    expect(row.eventId).toBe(outcome.eventId);
    expect(row.audience).toEqual([clerk, steward]);
    expect(db.prepare(`SELECT audience FROM events WHERE id = ?`).get(outcome.eventId)).toEqual({ audience: JSON.stringify([clerk, steward]) });
  });

  it("is never inferred: a resolution that names none has no audience key at all, and neither do other events", () => {
    resolver().resolve({ gameId, mechanic: "TICK" });
    const all = changesWithin({ gameId, t0: 0, t1: 1e9 }).changes.filter((c) => c.kind === "event");
    expect(all.length).toBeGreaterThan(1);
    for (const row of all) expect("audience" in row).toBe(false);
  });

  it("an empty list is recorded as the caller's choice (nobody), and differs from none", () => {
    resolver().resolve({ gameId, mechanic: "TICK", audience: [] });
    const [row] = events();
    expect(row.audience).toEqual([]);
  });

  it("a duplicated id is recorded once, at its first place", () => {
    resolver().resolve({ gameId, mechanic: "TICK", audience: [steward, clerk, steward] });
    expect(events()[0].audience).toEqual([steward, clerk]);
  });

  it("scoped changesWithin returns only the events whose audience includes the entity", () => {
    const a = resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 1 }, audience: [steward] });
    const b = resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 2 }, audience: [clerk] });
    const c = resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 3 }, audience: [steward, clerk] });
    resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 4 } });
    resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 5 }, audience: [] });
    expect(events({ audienceIncludes: steward }).map((e) => e.eventId)).toEqual([a.eventId, c.eventId]);
    expect(events({ audienceIncludes: clerk }).map((e) => e.eventId)).toEqual([b.eventId, c.eventId]);
    expect(events({ audienceIncludes: grain })).toEqual([]);
  });

  it("a scoped read carries events only: no fact rows, and no event without an audience (the engine does not decide who perceives a fact)", () => {
    resolver().resolve({ gameId, mechanic: "TICK", audience: [steward] });
    const scoped = changesWithin({ gameId, t0: 0, t1: 1e9, audienceIncludes: steward }).changes;
    expect(scoped.length).toBe(1);
    expect(scoped.every((c) => c.kind === "event" && c.audience?.includes(steward) === true)).toBe(true);
  });

  it("a scoped read is the unscoped one restricted: same rows, same order, same shape", () => {
    resolver().resolve({ gameId, mechanic: "TICK", audience: [steward] });
    resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 9 }, audience: [clerk] });
    const unscoped = changesWithin({ gameId, t0: 0, t1: 1e9 }).changes;
    const scoped = changesWithin({ gameId, t0: 0, t1: 1e9, audienceIncludes: steward }).changes;
    expect(scoped).toEqual(unscoped.filter((c) => c.kind === "event" && c.audience?.includes(steward)));
  });

  it("an unscoped call returns exactly what it did before, for events that carry no audience", () => {
    resolver().resolve({ gameId, mechanic: "TICK" });
    const before = JSON.stringify(changesWithin({ gameId, t0: 0, t1: 1e9 }));
    expect(JSON.stringify(changesWithin({ gameId, t0: 0, t1: 1e9, audienceIncludes: undefined }))).toBe(before);
    expect(before).not.toContain("audience");
  });

  it("a scope that is not an entity id string is refused loudly", () => {
    for (const bad of ["", 7, null, [steward]]) {
      expect(() => changesWithin({ gameId, t0: 0, t1: 5, audienceIncludes: bad as unknown as string })).toThrow(/audienceIncludes/);
    }
  });

  describe("validation: the ids are entities of the same game, refused before the mechanic runs", () => {
    const refused = (audience: unknown) => {
      let caught: unknown;
      try {
        resolver().resolve({ gameId, mechanic: "TICK", audience: audience as string[] });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ResolveProtocolError);
      expect((caught as ResolveProtocolError).reason).toBe("invalid-audience");
      expect(calls).toBe(0);
      expect(events()).toEqual([]);
      return (caught as Error).message;
    };

    it("an id that names no entity", () => expect(refused([steward, "nobody"])).toContain("nobody"));
    it("an entity of another game", () => {
      const other = createGame({ name: "other depot", setting: "test", style: "test" }).id;
      const outsider = createCharacter({ gameId: other, name: "outsider", isPlayer: false }).id;
      expect(refused([outsider])).toContain(outsider);
    });
    it("not a list", () => refused(steward));
    it("a non-string or empty member", () => {
      refused([7]);
      refused([""]);
    });
    it("nothing is written when it is refused", () => {
      const before = db.prepare(`SELECT COUNT(*) AS c FROM events`).get();
      expect(() => resolver().resolve({ gameId, mechanic: "TICK", audience: ["nobody"] })).toThrow();
      expect(db.prepare(`SELECT COUNT(*) AS c FROM events`).get()).toEqual(before);
    });
  });

  it("survives export and import; an event without one stays without", () => {
    resolver().resolve({ gameId, mechanic: "TICK", audience: [steward] });
    resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 8 } });
    const artifact = exportTimeline(gameId);
    const withAudience = artifact.events.filter((e) => e.audience !== undefined);
    expect(withAudience.map((e) => e.audience)).toEqual([[steward]]);
    expect(artifact.events.filter((e) => e.kind === "resolution.recorded" && e.audience === undefined)).toHaveLength(1);
    // import into a database that has never seen the game
    destroyTestDb();
    createTestDb();
    importTimeline(artifact);
    expect(events().map((e) => e.audience)).toEqual([[steward], undefined]);
  });

  describe("against an existing database that predates the audience column", () => {
    it("opens, reads old events without an audience, and records one for new resolutions", () => {
      resolver().resolve({ gameId, mechanic: "TICK" });
      const beforeRows = JSON.stringify(changesWithin({ gameId, t0: 0, t1: 1e9 }));
      // Fabricate the old shape: rebuild `events` without the column.
      const old = db.prepare(`SELECT id, game_id, at_t, kind, description, causes FROM events`).all() as Record<string, unknown>[];
      db.pragma("foreign_keys = OFF");
      db.exec(`
        DROP TRIGGER IF EXISTS timeline_events_immutable;
        DROP TRIGGER IF EXISTS timeline_events_no_delete;
        DROP TABLE events;
        CREATE TABLE events (id TEXT PRIMARY KEY, game_id TEXT NOT NULL, at_t REAL NOT NULL, kind TEXT NOT NULL, description TEXT, causes TEXT);
      `);
      const ins = db.prepare(`INSERT INTO events (id, game_id, at_t, kind, description, causes) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const e of old) ins.run(e.id, e.game_id, e.at_t, e.kind, e.description, e.causes);
      db.pragma("foreign_keys = ON");
      expect((db.prepare(`PRAGMA table_info(events)`).all() as { name: string }[]).map((c) => c.name)).not.toContain("audience");

      expect(() => initializeSchema()).not.toThrow();
      expect(() => initializeSchema()).not.toThrow(); // idempotent
      expect((db.prepare(`PRAGMA table_info(events)`).all() as { name: string }[]).map((c) => c.name)).toContain("audience");
      expect(JSON.stringify(changesWithin({ gameId, t0: 0, t1: 1e9 }))).toBe(beforeRows);
      expect(events({ audienceIncludes: steward })).toEqual([]);

      resolver().resolve({ gameId, mechanic: "TICK", parameters: { v: 3 }, audience: [steward] });
      expect(events({ audienceIncludes: steward })).toHaveLength(1);
      // and the append-only guard on events survived the reopen
      expect(() => db.prepare(`UPDATE events SET audience = '[]'`).run()).toThrow(/never changes/);
    });
  });
});
