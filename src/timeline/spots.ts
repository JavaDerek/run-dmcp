import { v4 as uuidv4 } from "uuid";
import { getDatabase } from "../db/connection.js";
import { validateGameExists } from "../tools/game.js";
import { assertT, type T } from "./t.js";
import { assertReference, wayIds } from "./references.js";
import { replay, type ReplayedEntity } from "./replay.js";
import type { IntendedSet } from "./resolve.js";

/**
 * Spots, who is on them, and the ways to them (2026-12-20).
 *
 * WHY A TABLE AND NOT A CHILD LOCATION. Locations do not nest today (no
 * parent column), so a child location would add a parent column to every
 * location AND an anchor and a capacity, and every spot would then appear
 * wherever locations are listed as a place a character may be "in". A spot
 * is not a place a story is set; it is a position the caller compares. A
 * separate projected kind (`spot`) leaves what a location is untouched, and
 * costs one table.
 *
 * WHAT IS STORED. A spot: its location, optionally an item it is at/in front
 * of, optionally a capacity -- a number the caller compares; the engine
 * never enforces it -- and optionally a `way`: the ordered ids of the spots
 * one passes over to reach it. `way` is a column of a projected table, so it
 * is versioned by the one substrate (rule 7) and readable at any past `t`
 * with every other column; a many-to-many relation table would have been a
 * second history. One spot may appear in the `way` of any number of spots.
 * Occupancy is `characters.spot_id`, written by the existing `set`.
 *
 * WHAT IS NOT. Nothing here says a spot is full, a way is blocked, or a
 * character is in anyone's way. The queries return rows; the caller reads
 * them (rule 2).
 */

export interface Spot {
  id: string;
  gameId: string;
  locationId: string;
  anchorItemId: string | null;
  capacity: number | null;
  /** The spots passed over to reach this one, in order; this spot is not in it. */
  way: string[];
}

/**
 * Creates a spot outside a resolution -- the setup path, as `createLocation`
 * is. In a resolution, a `create` leg with `entityKind: "spot"` makes one the
 * same way. Both refuse a location, anchor item or way step that is not of
 * this game, before any write.
 */
export function createSpot(params: {
  gameId: string;
  locationId: string;
  anchorItemId?: string | null;
  capacity?: number | null;
  way?: readonly string[];
}): Spot {
  validateGameExists(params.gameId);
  const anchorItemId = params.anchorItemId ?? null;
  const capacity = params.capacity ?? null;
  const way = params.way && params.way.length > 0 ? JSON.stringify(params.way) : null;
  assertReference({ table: "spots", column: "location_id", value: params.locationId, gameId: params.gameId });
  assertReference({ table: "spots", column: "anchor_item_id", value: anchorItemId, gameId: params.gameId });
  assertReference({ table: "spots", column: "capacity", value: capacity, gameId: params.gameId });
  assertReference({ table: "spots", column: "way", value: way, gameId: params.gameId });

  const id = uuidv4();
  getDatabase()
    .prepare(`INSERT INTO spots (id, game_id, location_id, anchor_item_id, capacity, way) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, params.gameId, params.locationId, anchorItemId, capacity, way);
  return { id, gameId: params.gameId, locationId: params.locationId, anchorItemId, capacity, way: [...(params.way ?? [])] };
}

/** One spot as it read at `t`, with who was on it. A row, never a verdict. */
export interface SpotRow {
  spotId: string;
  locationId: string;
  anchorItemId: string | null;
  capacity: number | null;
  way: string[];
  occupants: string[];
}

function factOf(entity: ReplayedEntity, key: string): string | null {
  return entity.facts[key]?.value ?? null;
}

function numberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function wayOf(spot: ReplayedEntity): string[] {
  const raw = factOf(spot, "way");
  return raw === null ? [] : wayIds(raw);
}

function occupantsBySpot(characters: ReplayedEntity[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const c of characters) {
    const spot = factOf(c, "spot_id");
    if (spot !== null) map.set(spot, [...(map.get(spot) ?? []), c.id]);
  }
  return map;
}

/**
 * The spots in a location and/or anchored to an item, at `t`, in the order
 * they were created, each with the characters on it (in the order those
 * characters were created). At least one of `locationId`, `anchorItemId` is
 * required; given both, a spot must match both.
 */
export function spotsAt(params: { gameId: string; t: T; locationId?: string; anchorItemId?: string }): SpotRow[] {
  const { gameId, t, locationId, anchorItemId } = params;
  if (locationId === undefined && anchorItemId === undefined) {
    throw new Error("spotsAt: say which spots -- locationId, anchorItemId, or both");
  }
  assertT(t);
  const entities = replay({ gameId, t }).entities;
  const occupants = occupantsBySpot(entities.filter((e) => e.kind === "character"));
  return entities
    .filter((e) => e.kind === "spot")
    .filter((s) => (locationId === undefined || factOf(s, "location_id") === locationId))
    .filter((s) => (anchorItemId === undefined || factOf(s, "anchor_item_id") === anchorItemId))
    .map((s) => ({
      spotId: s.id,
      locationId: factOf(s, "location_id") as string,
      anchorItemId: factOf(s, "anchor_item_id"),
      capacity: numberOrNull(factOf(s, "capacity")),
      way: wayOf(s),
      occupants: occupants.get(s.id) ?? [],
    }));
}

/** One spot on a way, at `t`. */
export interface WayRow {
  spotId: string;
  step: number;
  capacity: number | null;
  occupants: string[];
}

/**
 * The spots one passes over to reach `spotId`, at `t`, ordered by `step`
 * (0 is the first passed over), with the characters on each. The target is
 * the last row, its step the number of spots in its way; a spot with no way
 * answers with itself alone at step 0. A step whose spot no longer exists at
 * `t` is left out and the others keep their step numbers. No row says
 * whether it is blocked or full: `capacity` and `occupants` are the data.
 */
export function occupantsAlongWay(params: { gameId: string; t: T; spotId: string }): WayRow[] {
  const { gameId, t, spotId } = params;
  assertT(t);
  const entities = replay({ gameId, t }).entities;
  const byId = new Map(entities.map((e) => [e.id, e]));
  const target = byId.get(spotId);
  if (!target || target.kind !== "spot") {
    throw new Error(`occupantsAlongWay: '${spotId}' is no spot of game '${gameId}' at t=${t}`);
  }
  const occupants = occupantsBySpot(entities.filter((e) => e.kind === "character"));
  const way = wayOf(target);
  const rows: WayRow[] = [];
  [...way, spotId].forEach((id, step) => {
    const spot = byId.get(id);
    if (!spot || spot.kind !== "spot") return;
    rows.push({ spotId: id, step, capacity: numberOrNull(factOf(spot, "capacity")), occupants: occupants.get(id) ?? [] });
  });
  return rows;
}

/**
 * The `set` changes that put what `holderId` (a character) owns at `t` down
 * at `locationId` -- each item's `owner_id` then its `owner_type` -- except
 * the items in `keep` (ids not held are ignored). Items in the order they
 * were created. Returned for a mechanic's `changes`; nothing is written here.
 * Refused: a holder that is no character, or a location that is no location,
 * of this game at `t`.
 */
export function returnHeldItems(params: {
  gameId: string;
  t: T;
  holderId: string;
  locationId: string;
  keep: readonly string[];
}): IntendedSet[] {
  const { gameId, t, holderId, locationId, keep } = params;
  assertT(t);
  const entities = replay({ gameId, t }).entities;
  if (!entities.some((e) => e.id === holderId && e.kind === "character")) {
    throw new Error(`returnHeldItems: holder '${holderId}' is no character of game '${gameId}' at t=${t}`);
  }
  if (!entities.some((e) => e.id === locationId && e.kind === "location")) {
    throw new Error(`returnHeldItems: '${locationId}' is no location of game '${gameId}' at t=${t}`);
  }
  const kept = new Set(keep);
  const changes: IntendedSet[] = [];
  for (const item of entities) {
    if (item.kind !== "item" || kept.has(item.id)) continue;
    if (factOf(item, "owner_id") !== holderId || factOf(item, "owner_type") !== "character") continue;
    changes.push({ kind: "set", entityId: item.id, key: "owner_id", value: locationId });
    changes.push({ kind: "set", entityId: item.id, key: "owner_type", value: "location" });
  }
  return changes;
}
