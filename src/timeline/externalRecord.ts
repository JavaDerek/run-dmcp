import { createHash } from "node:crypto";
import { v4 as uuidv4 } from "uuid";
import { getDatabase } from "../db/connection.js";
import { validateGameExists } from "../tools/game.js";
import { safeJsonParse } from "../utils/json.js";
import { currentStoryTime } from "./clock.js";

/**
 * The record of turns an EXTERNAL resolver decided (DESIGN.md §5.9).
 *
 * `resolve` (resolve.ts) is for a world whose rules are mechanics registered
 * here. This is for a world whose rules run somewhere else: a caller hands a
 * checkpoint and an input to its own resolver, gets a new checkpoint and the
 * text that resolver said, and gives both to this record to own. A checkpoint
 * is bytes. Nothing here reads them, or any input or text beside them (hard
 * rule 4). ("Checkpoint" here is the caller's saved state; it has nothing to
 * do with the divergence check in checkpoint.ts.)
 *
 * Everything is kept as rows of `events`, which nothing may edit or delete,
 * so an entry is written once by construction, and export, import and a saved
 * database carry the whole record with no table of its own. One game holds
 * one record. A checkpoint's bytes are stored in the entry that first
 * produced them and referred to afterwards by their SHA-256.
 *
 * The record is a chain of POSITIONS. A position is the opening (`null`) or a
 * live turn entry, and holds the checkpoint that entry produced. A position
 * has at most one live turn after it: that is the one-resolve rule, and it is
 * what stops two callers forking a record. A position is named by entry id
 * rather than by checkpoint because a turn may leave the bytes exactly as they
 * were.
 */

const KIND = {
  opened: "external.opened",
  turn: "external.resolved",
  improvised: "external.improvised",
  attached: "external.attached",
  takenBack: "external.taken_back",
} as const;

/** What the caller keeps beside an entry. Stored and handed back, never read. */
export type ExternalDetail = Record<string, unknown>;

export interface ExternalAttachment {
  kind: string;
  text: string;
  /** Whoever the caller says it is from. */
  by?: string;
}

export interface ExternalTurnEntry {
  id: string;
  kind: "turn";
  turnId: string;
  /** The position resolved from: a turn entry's id, or null for the opening. */
  after: string | null;
  from: string;
  input: string;
  command: string;
  to: string;
  text: string;
  detail?: ExternalDetail;
  attachments: ExternalAttachment[];
  undone: boolean;
}

/** Something that happened which changed no checkpoint. It is never a turn. */
export interface ExternalImprovisedEntry {
  id: string;
  kind: "improvised";
  input: string;
  from: string;
  detail?: ExternalDetail;
  attachments: ExternalAttachment[];
  undone: boolean;
}

export type ExternalEntry = ExternalTurnEntry | ExternalImprovisedEntry;

export interface ExternalOpening {
  checkpoint: string;
  text: string;
}

export interface ExternalHead {
  checkpoint: string;
  /** The turn that produced it, or null at the opening. */
  turnId: string | null;
  /** The position: what the next turn names as `after`. */
  entryId: string | null;
}

export type ExternalRecordRefusal =
  | "no-record"
  | "already-resolved"
  | "unknown-position"
  | "checkpoint-mismatch"
  | "unknown-checkpoint"
  | "unknown-entry";

export class ExternalRecordError extends Error {
  constructor(
    readonly reason: ExternalRecordRefusal,
    message: string
  ) {
    super(`external record: ${message}`);
    this.name = "ExternalRecordError";
  }
}

/** One place a replay gave something other than what was recorded. A row,
 *  never a verdict (hard rule 2). `entryId` null is the opening. */
export interface ExternalReplayDifference {
  entryId: string | null;
  key: "checkpoint" | "text";
  recorded: string;
  replayed: string;
}

/** The reference a checkpoint's bytes are known by. */
export function externalCheckpointRef(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

interface Stored {
  /** Order within the record: `t` may be shared, and ids are random. */
  n: number;
  [key: string]: unknown;
}

interface Read {
  opening: ExternalOpening | null;
  entries: ExternalEntry[];
  checkpoints: Map<string, string>;
  next: number;
}

function read(gameId: string): Read {
  const rows = getDatabase()
    .prepare(
      `SELECT id, kind, causes FROM events WHERE game_id = ? AND kind IN (?, ?, ?, ?, ?)
       ORDER BY json_extract(causes, '$.n')`
    )
    .all(gameId, ...Object.values(KIND)) as Array<{ id: string; kind: string; causes: string }>;

  const result: Read = { opening: null, entries: [], checkpoints: new Map(), next: 0 };
  const byId = new Map<string, ExternalEntry>();
  for (const row of rows) {
    const { n, bytes, ...data } = safeJsonParse<Stored>(row.causes, { n: 0 });
    result.next = n + 1;
    const checkpoint = (data.to ?? data.checkpoint) as string | undefined;
    if (typeof bytes === "string" && checkpoint) result.checkpoints.set(checkpoint, bytes);

    if (row.kind === KIND.opened) {
      result.opening = data as unknown as ExternalOpening;
    } else if (row.kind === KIND.turn || row.kind === KIND.improvised) {
      const kind = row.kind === KIND.turn ? "turn" : "improvised";
      const entry = { id: row.id, kind, ...data, attachments: [], undone: false } as unknown as ExternalEntry;
      byId.set(row.id, entry);
      result.entries.push(entry);
    } else if (row.kind === KIND.attached) {
      byId.get(data.entryId as string)?.attachments.push(data.attachment as ExternalAttachment);
    } else {
      for (const id of data.entryIds as string[]) {
        const entry = byId.get(id);
        if (entry) entry.undone = true;
      }
    }
  }
  return result;
}

function opened(gameId: string): Read & { opening: ExternalOpening } {
  const record = read(gameId);
  if (!record.opening) {
    throw new ExternalRecordError("no-record", `game '${gameId}' has no record; open one first`);
  }
  return record as Read & { opening: ExternalOpening };
}

/** "Check, then append" as one step, against other processes too: the write
 *  lock is taken before the check reads anything. */
function locked<T>(fn: () => T): T {
  return getDatabase().transaction(fn).immediate();
}

function append(gameId: string, kind: string, n: number, data: Record<string, unknown>): string {
  const clock = currentStoryTime(gameId);
  if (!clock) {
    throw new Error(`external record: game '${gameId}' has no timeline clock`);
  }
  const db = getDatabase();
  // The sequence axis is "one tick per write", and this is a write. A declared
  // axis is the caller's to move.
  db.prepare(`UPDATE timeline_clock SET current_t = current_t + 1 WHERE game_id = ? AND axis_kind = 'sequence'`).run(
    gameId
  );
  const id = uuidv4();
  db.prepare(
    `INSERT INTO events (id, game_id, at_t, kind, description, causes)
     VALUES (?, ?, (SELECT current_t FROM timeline_clock WHERE game_id = ?), ?, NULL, ?)`
  ).run(id, gameId, gameId, kind, JSON.stringify({ n, ...data }));
  return id;
}

/** The bytes to store with an entry, unless the record already holds them. */
function newBytes(record: Read, bytes: Uint8Array): { bytes?: string } {
  return record.checkpoints.has(externalCheckpointRef(bytes))
    ? {}
    : { bytes: Buffer.from(bytes).toString("base64") };
}

function headOf(record: Read & { opening: ExternalOpening }): ExternalHead {
  const last = record.entries.filter((e): e is ExternalTurnEntry => e.kind === "turn" && !e.undone).at(-1);
  return last
    ? { checkpoint: last.to, turnId: last.turnId, entryId: last.id }
    : { checkpoint: record.opening.checkpoint, turnId: null, entryId: null };
}

const entryById = (gameId: string, id: string): ExternalEntry => {
  const entry = read(gameId).entries.find((e) => e.id === id);
  if (!entry) throw new ExternalRecordError("unknown-entry", `no entry '${id}'`);
  return entry;
};

/**
 * Open a game's record with the resolver's first checkpoint and text. A record
 * already open is returned as it stands and the arguments are ignored, so a
 * caller resuming need not know whether it is the first.
 */
export function openExternalRecord(params: { gameId: string; checkpoint: Uint8Array; text: string }): ExternalOpening {
  const { gameId, checkpoint, text } = params;
  validateGameExists(gameId);
  return locked(() => {
    const record = read(gameId);
    if (record.opening) return record.opening;
    const opening = { checkpoint: externalCheckpointRef(checkpoint), text };
    append(gameId, KIND.opened, record.next, { ...opening, ...newBytes(record, checkpoint) });
    return opening;
  });
}

/** The opening, or null when the game has no record. */
export function externalOpening(gameId: string): ExternalOpening | null {
  return read(gameId).opening;
}

export function externalHead(gameId: string): ExternalHead {
  return headOf(opened(gameId));
}

export function externalEntries(params: { gameId: string; includeUndone?: boolean }): ExternalEntry[] {
  const { entries } = opened(params.gameId);
  return params.includeUndone ? entries : entries.filter((e) => !e.undone);
}

export function externalCheckpointBytes(params: { gameId: string; checkpoint: string }): Uint8Array {
  const stored = read(params.gameId).checkpoints.get(params.checkpoint);
  if (stored === undefined) {
    throw new ExternalRecordError("unknown-checkpoint", `no checkpoint '${params.checkpoint}' in this record`);
  }
  return new Uint8Array(Buffer.from(stored, "base64"));
}

/**
 * Commit what the resolver returned for one position. Once only: a position
 * already resolved answers the same turn id with what was first recorded
 * (whatever is passed the second time), and refuses any other turn id. A turn
 * of several commands is several commits under one turn id, each naming the
 * entry before it.
 */
export function commitExternalTurn(params: {
  gameId: string;
  turnId: string;
  after: string | null;
  from: string;
  input: string;
  command: string;
  to: Uint8Array;
  text: string;
  detail?: ExternalDetail;
}): ExternalTurnEntry {
  const { gameId, turnId, after, from, input, command, to, text, detail } = params;
  return locked(() => {
    const record = opened(gameId);
    const live = record.entries.filter((e): e is ExternalTurnEntry => e.kind === "turn" && !e.undone);

    const successor = live.find((e) => e.after === after);
    if (successor) {
      if (successor.turnId === turnId) return successor;
      throw new ExternalRecordError(
        "already-resolved",
        `that checkpoint is already resolved by turn '${successor.turnId}'`
      );
    }
    const position = after === null ? record.opening.checkpoint : live.find((e) => e.id === after)?.to;
    if (position === undefined) {
      throw new ExternalRecordError("unknown-position", `no live turn entry '${after}'`);
    }
    if (position !== from) {
      throw new ExternalRecordError("checkpoint-mismatch", `'${from}' is not the checkpoint at that position`);
    }

    const id = append(gameId, KIND.turn, record.next, {
      turnId,
      after,
      from,
      input,
      command,
      to: externalCheckpointRef(to),
      text,
      ...(detail === undefined ? {} : { detail }),
      ...newBytes(record, to),
    });
    return entryById(gameId, id) as ExternalTurnEntry;
  });
}

/** Keep something that changed no checkpoint, apart from the turns. */
export function recordExternalImprovised(params: {
  gameId: string;
  input: string;
  /** The checkpoint it happened at; the head's when not given. */
  from?: string;
  detail?: ExternalDetail;
}): ExternalImprovisedEntry {
  const { gameId, input, detail } = params;
  return locked(() => {
    const record = opened(gameId);
    const from = params.from ?? headOf(record).checkpoint;
    if (!record.checkpoints.has(from)) {
      throw new ExternalRecordError("unknown-checkpoint", `no checkpoint '${from}' in this record`);
    }
    const id = append(gameId, KIND.improvised, record.next, {
      input,
      from,
      ...(detail === undefined ? {} : { detail }),
    });
    return entryById(gameId, id) as ExternalImprovisedEntry;
  });
}

/** Add to an entry after it was committed. The entry itself never changes, so
 *  asking again for the words adds words and repeats nothing. */
export function attachToExternalEntry(params: {
  gameId: string;
  entryId: string;
  kind: string;
  text: string;
  by?: string;
}): ExternalEntry {
  const { gameId, entryId, kind, text, by } = params;
  return locked(() => {
    const record = opened(gameId);
    if (!record.entries.some((e) => e.id === entryId)) {
      throw new ExternalRecordError("unknown-entry", `no entry '${entryId}'`);
    }
    const attachment: ExternalAttachment = { kind, text, ...(by === undefined ? {} : { by }) };
    append(gameId, KIND.attached, record.next, { entryId, attachment });
    return entryById(gameId, entryId);
  });
}

/**
 * Take back the newest thing. If that is an improvised entry, it alone. If it
 * is a turn, every live entry from the first of that turn id on. Nothing is
 * removed: the entries stay, marked undone, and the position is free again.
 */
export function takeBackExternalTurn(gameId: string): { checkpoint: string; undone: string[] } {
  return locked(() => {
    const record = opened(gameId);
    const live = record.entries.filter((e) => !e.undone);
    const newest = live.at(-1);
    if (!newest) return { checkpoint: headOf(record).checkpoint, undone: [] };

    const gone =
      newest.kind === "improvised"
        ? [newest]
        : live.slice(live.findIndex((e) => e.kind === "turn" && e.turnId === newest.turnId));
    const undone = gone.map((e) => e.id);
    append(gameId, KIND.takenBack, record.next, { entryIds: undone });
    return { checkpoint: headOf(opened(gameId)).checkpoint, undone };
  });
}

/**
 * Run every recorded turn again, taken-back ones too, through the caller's
 * resolver, each from what the replay itself produced before it. Writes
 * nothing. Returns where the resolver differed; `[]` is the only way this says
 * everything matched. With no `open`, the recorded first checkpoint is used.
 */
export function replayExternalRecord(params: {
  gameId: string;
  resolve: (checkpoint: Uint8Array, turn: ExternalTurnEntry) => { checkpoint: Uint8Array; text: string };
  open?: () => { checkpoint: Uint8Array; text: string };
}): ExternalReplayDifference[] {
  const { gameId, resolve, open } = params;
  const { opening, entries } = opened(gameId);
  const differences: ExternalReplayDifference[] = [];
  const compare = (
    entryId: string | null,
    recorded: ExternalOpening,
    replayed: { checkpoint: Uint8Array; text: string }
  ) => {
    const ref = externalCheckpointRef(replayed.checkpoint);
    if (replayed.text !== recorded.text) {
      differences.push({ entryId, key: "text", recorded: recorded.text, replayed: replayed.text });
    }
    if (ref !== recorded.checkpoint) {
      differences.push({ entryId, key: "checkpoint", recorded: recorded.checkpoint, replayed: ref });
    }
  };

  let first = externalCheckpointBytes({ gameId, checkpoint: opening.checkpoint });
  if (open) {
    const replayed = open();
    compare(null, opening, replayed);
    first = replayed.checkpoint;
  }
  const at = new Map<string | null, Uint8Array>([[null, first]]);
  for (const entry of entries) {
    if (entry.kind !== "turn") continue;
    const from = at.get(entry.after);
    // `after` always names an earlier turn: commitExternalTurn refuses others.
    if (!from) throw new ExternalRecordError("unknown-position", `no turn entry '${entry.after}'`);
    const replayed = resolve(from, entry);
    compare(entry.id, { checkpoint: entry.to, text: entry.text }, replayed);
    at.set(entry.id, replayed.checkpoint);
  }
  return differences;
}
