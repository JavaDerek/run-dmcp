import { getDatabase } from "../db/connection.js";

/**
 * What a few columns refer to, checked before a write lands (2026-12-20).
 *
 * The engine stores what it is handed (`setProjectedValue`, `createProjectedEntity`)
 * and never learns what a column means -- except that a column which NAMES
 * another entity must name one that exists, in the same game, or the world
 * holds a pointer to nothing. This is existence and game membership only: no
 * capacity, no "is the spot in the character's location" -- those are the
 * caller's policy (hard rule 2). The columns are named here, once, and
 * nothing else is checked.
 *
 *   characters.spot_id       -> a spot of the game
 *   spots.location_id        -> a location of the game
 *   spots.anchor_item_id     -> an item of the game
 *   spots.way                -> a JSON list of distinct spots of the game
 *   spots.capacity           -> a whole number >= 0
 *   extents.subject_id       -> a location, item, spot or character of the game
 *   extents.on_id            -> likewise, or none
 *   extents.width, depth     -> a finite number above 0
 *   extents.height, top_height -> none, or a finite number of at least 0
 *   extents.x, y             -> none, or a finite number
 *
 * `way` is parsed as JSON data this codebase wrote (a list of ids), never
 * read as language.
 */
type Value = string | number | null;

function exists(table: "spots" | "locations" | "items" | "entities", id: string, gameId: string): boolean {
  return getDatabase().prepare(`SELECT 1 FROM ${table} WHERE id = ? AND game_id = ?`).get(id, gameId) !== undefined;
}

function refuse(what: string, detail: string): never {
  throw new Error(`timeline: ${what} ${detail}; refused before any write`);
}

/** The ids in a stored `way` value, as written -- no live lookup, so a past `t` reads its own way. */
export function wayIds(value: Value): string[] {
  let list: unknown;
  try {
    list = typeof value === "string" ? JSON.parse(value) : undefined;
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list) || list.some((id) => typeof id !== "string")) {
    refuse("a way", `must be a JSON list of spot ids, got ${JSON.stringify(value)}`);
  }
  return list as string[];
}

/** The ids of a `way` value about to be written, or a refusal naming why it is not one. */
export function parseWay(value: Value, gameId: string, selfId?: string): string[] {
  const ids = wayIds(value);
  if (new Set(ids).size !== ids.length) refuse("a way", `passes over a spot twice (${JSON.stringify(ids)})`);
  for (const id of ids) {
    if (id === selfId) refuse("a way", `passes over its own spot '${id}'`);
    if (!exists("spots", id, gameId)) refuse("a way", `names spot '${id}', which is no spot of game '${gameId}'`);
  }
  return ids;
}

function isSizedThing(id: string, gameId: string): boolean {
  return getDatabase().prepare(`SELECT 1 FROM entities WHERE id = ? AND game_id = ? AND kind IN ('location','item','spot','character')`).get(id, gameId) !== undefined;
}

/** Checks one column's value, if it is one of the referring columns above. */
export function assertReference(params: { table: string; column: string; value: Value; gameId: string; entityId?: string }): void {
  const { table, column, value, gameId, entityId } = params;
  if (table === "characters" && column === "spot_id") {
    if (value !== null && (typeof value !== "string" || !exists("spots", value, gameId))) {
      refuse("a character's spot", `'${String(value)}' is no spot of game '${gameId}'`);
    }
  } else if (table === "spots" && column === "location_id") {
    if (typeof value !== "string" || !exists("locations", value, gameId)) {
      refuse("a spot's location", `'${String(value)}' is no location of game '${gameId}'`);
    }
  } else if (table === "spots" && column === "anchor_item_id") {
    if (value !== null && (typeof value !== "string" || !exists("items", value, gameId))) {
      refuse("a spot's anchor item", `'${String(value)}' is no item of game '${gameId}'`);
    }
  } else if (table === "spots" && column === "way") {
    if (value !== null) parseWay(value, gameId, entityId);
  } else if (table === "spots" && column === "capacity") {
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
      refuse("a spot's capacity", `must be a whole number of at least 0, got ${JSON.stringify(value)}`);
    }
  } else if (table === "extents" && (column === "subject_id" || column === "on_id")) {
    if (value === null && column === "on_id") return;
    if (typeof value !== "string" || !isSizedThing(value, gameId)) {
      refuse(`an extent's ${column === "subject_id" ? "subject" : "base"}`, `'${String(value)}' is no location, item, spot or character of game '${gameId}'`);
    }
  } else if (table === "extents" && (column === "width" || column === "depth")) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      refuse(`an extent's ${column}`, `must be a finite number above 0, got ${JSON.stringify(value)}`);
    }
  } else if (table === "extents" && (column === "height" || column === "top_height")) {
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
      refuse(`an extent's ${column}`, `must be a finite number of at least 0, got ${JSON.stringify(value)}`);
    }
  } else if (table === "extents" && (column === "x" || column === "y")) {
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
      refuse(`an extent's ${column}`, `must be a finite number, got ${JSON.stringify(value)}`);
    }
  }
}
