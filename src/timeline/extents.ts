import { v4 as uuidv4 } from "uuid";
import { getDatabase } from "../db/connection.js";
import { validateGameExists } from "../tools/game.js";
import { assertT, type T } from "./t.js";
import { assertReference } from "./references.js";
import { replay, type ReplayedEntity } from "./replay.js";

/**
 * Sizes: what a thing measures, where it stands, and what fits (2026-12-21).
 *
 * WHAT IS STORED. An extent per thing (a location, item, spot or character,
 * named by `subject_id`): a footprint `width` by `depth` on a plane, an
 * optional `height`, an optional `on_id` (the thing whose plane it stands
 * on -- a room, or a piece offering a surface) with `x`, `y` (its near corner
 * measured from the near corner of that plane), and an optional `top_height`:
 * the thing offers its top as a surface, of its own footprint, at that
 * height. Units are the caller's; the engine uses them as numbers. Extents are
 * the tenth projected kind, so every column is versioned by the one substrate
 * and reads at a past `t`; a piece moves with an ordinary `set` of `x`, `y`.
 *
 * WHAT IS ANSWERED. `fitsOn` is arithmetic on axis-aligned boxes: is a box of
 * a given size inside the region, and does it overlap anything standing on
 * it. It returns a row (with the overlapped things named) and enforces
 * nothing: no write is ever refused for not fitting (hard rule 2). Rotation,
 * stacking above a surface, and anything not a box are the caller's. A piece
 * on a region with no `x`, `y` has no place and is not counted.
 */

export interface Extent {
  id: string;
  gameId: string;
  subjectId: string;
  width: number;
  depth: number;
  height: number | null;
  onId: string | null;
  x: number | null;
  y: number | null;
  topHeight: number | null;
}

export function createExtent(params: {
  gameId: string;
  subjectId: string;
  width: number;
  depth: number;
  height?: number | null;
  onId?: string | null;
  x?: number | null;
  y?: number | null;
  topHeight?: number | null;
}): Extent {
  validateGameExists(params.gameId);
  const row = {
    height: params.height ?? null,
    onId: params.onId ?? null,
    x: params.x ?? null,
    y: params.y ?? null,
    topHeight: params.topHeight ?? null,
  };
  const check = (column: string, value: string | number | null) =>
    assertReference({ table: "extents", column, value, gameId: params.gameId });
  check("subject_id", params.subjectId);
  check("on_id", row.onId);
  check("width", params.width);
  check("depth", params.depth);
  check("height", row.height);
  check("top_height", row.topHeight);
  check("x", row.x);
  check("y", row.y);
  const db = getDatabase();
  if (db.prepare(`SELECT 1 FROM extents WHERE game_id = ? AND subject_id = ?`).get(params.gameId, params.subjectId)) {
    throw new Error(`timeline: '${params.subjectId}' already has a size; set its columns instead; refused before any write`);
  }
  const id = uuidv4();
  db.prepare(
    `INSERT INTO extents (id, game_id, subject_id, width, depth, height, on_id, x, y, top_height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, params.gameId, params.subjectId, params.width, params.depth, row.height, row.onId, row.x, row.y, row.topHeight);
  return { id, gameId: params.gameId, subjectId: params.subjectId, width: params.width, depth: params.depth, ...row };
}

/** One extent as it read at `t`. A row, never a verdict. */
export interface ExtentRow {
  extentId: string;
  subjectId: string;
  width: number;
  depth: number;
  height: number | null;
  onId: string | null;
  x: number | null;
  y: number | null;
  topHeight: number | null;
}

function factOf(entity: ReplayedEntity, key: string): string | null {
  return entity.facts[key]?.value ?? null;
}

function numberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function rowOf(e: ReplayedEntity): ExtentRow {
  return {
    extentId: e.id,
    subjectId: factOf(e, "subject_id") as string,
    width: Number(factOf(e, "width")),
    depth: Number(factOf(e, "depth")),
    height: numberOrNull(factOf(e, "height")),
    onId: factOf(e, "on_id"),
    x: numberOrNull(factOf(e, "x")),
    y: numberOrNull(factOf(e, "y")),
    topHeight: numberOrNull(factOf(e, "top_height")),
  };
}

/** The sized things standing on `onId` at `t`, in the order they were registered. */
export function extentsOn(params: { gameId: string; t: T; onId: string }): ExtentRow[] {
  assertT(params.t);
  return replay({ gameId: params.gameId, t: params.t })
    .entities.filter((e) => e.kind === "extent")
    .map(rowOf)
    .filter((r) => r.onId === params.onId);
}

/**
 * Whether a box fits, and what it would touch. `place` is where it fits:
 * the given `x`, `y`, or, when none is given, the first free near corner
 * found (lowest `y`, then lowest `x`, among the region's corner and the far
 * edges of what stands there), or null when there is none. `touching` names
 * the subjects overlapped (edges that only meet do not touch). `tooBig` is
 * true when the box exceeds the region itself (or a room's height), however
 * empty it is.
 */
export interface FitRow {
  fits: boolean;
  x: number | null;
  y: number | null;
  touching: string[];
  tooBig: boolean;
}

const EPS = 1e-9;

/**
 * Does a box of `width` by `depth` (and `height`) fit on `regionId` at `t`?
 * The region is a thing with an extent: a room (its plane is its footprint,
 * its height a ceiling) or a piece with a `top_height` (its plane is its top).
 * `except` names subjects to leave out (a piece being moved). Refused: a
 * region with no size, or with no surface.
 */
export function fitsOn(params: {
  gameId: string;
  t: T;
  regionId: string;
  width: number;
  depth: number;
  height?: number | null;
  x?: number | null;
  y?: number | null;
  except?: readonly string[];
}): FitRow {
  const { gameId, t, regionId } = params;
  assertT(t);
  for (const [name, v] of [["width", params.width], ["depth", params.depth]] as const) {
    if (!Number.isFinite(v) || v <= 0) throw new Error(`fitsOn: ${name} must be a finite number above 0, got ${v}`);
  }
  const snap = replay({ gameId, t });
  const rows = snap.entities.filter((e) => e.kind === "extent").map(rowOf);
  const region = rows.find((r) => r.subjectId === regionId);
  if (!region) throw new Error(`fitsOn: '${regionId}' has no size of game '${gameId}' at t=${t}`);
  const isRoom = snap.entities.find((e) => e.id === regionId)?.kind === "location";
  if (!isRoom && region.topHeight === null) throw new Error(`fitsOn: '${regionId}' offers no surface at t=${t}`);
  const except = new Set(params.except ?? []);
  const others = rows.filter((r) => r.onId === regionId && r.x !== null && r.y !== null && !except.has(r.subjectId));

  const tooBig =
    params.width > region.width + EPS ||
    params.depth > region.depth + EPS ||
    (isRoom && region.height !== null && params.height != null && params.height > region.height + EPS);

  const touchedAt = (x: number, y: number) =>
    others
      .filter((o) => x < (o.x as number) + o.width - EPS && x + params.width > (o.x as number) + EPS && y < (o.y as number) + o.depth - EPS && y + params.depth > (o.y as number) + EPS)
      .map((o) => o.subjectId);
  const inside = (x: number, y: number) =>
    x >= -EPS && y >= -EPS && x + params.width <= region.width + EPS && y + params.depth <= region.depth + EPS;

  if (params.x != null && params.y != null) {
    const touching = touchedAt(params.x, params.y);
    return { fits: !tooBig && inside(params.x, params.y) && touching.length === 0, x: params.x, y: params.y, touching, tooBig };
  }
  if (tooBig) return { fits: false, x: null, y: null, touching: [], tooBig };
  const xs = [0, ...others.map((o) => (o.x as number) + o.width)].sort((a, b) => a - b);
  const ys = [0, ...others.map((o) => (o.y as number) + o.depth)].sort((a, b) => a - b);
  for (const y of ys) {
    for (const x of xs) {
      if (inside(x, y) && touchedAt(x, y).length === 0) return { fits: true, x, y, touching: [], tooBig };
    }
  }
  return { fits: false, x: null, y: null, touching: [], tooBig };
}
