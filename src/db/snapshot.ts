import Database from "better-sqlite3";
import { adoptDatabase, getDatabase } from "./connection.js";
import { initializeSchema } from "./schema.js";

/**
 * Saving a whole world's state, and putting it back (2026-12-21).
 *
 * A caller whose units follow one another -- a day after a day -- lives each
 * in a process of its own, and the database may be in memory. `saveDatabase`
 * returns the bytes of everything the engine holds: every table, the
 * timeline, the clock, the triggers. `loadDatabase` makes the engine hold
 * exactly that, replacing whatever it held, so a world restored and then run
 * gives what the original would have given: row order, counters and
 * timestamps are the ones that were saved, not rebuilt.
 *
 * The bytes are the database itself and say nothing of what is in it; the
 * caller keeps them (a file, a column) and decides what a copy is for. They
 * are a copy: writing on afterwards does not change them.
 */
export function saveDatabase(): Uint8Array {
  return new Uint8Array(getDatabase().serialize());
}

/**
 * Replace the engine's database with one saved by `saveDatabase`. Bytes that
 * are not one of this engine's databases are refused before anything is
 * replaced. The schema is then brought up to date, as at any startup, so a
 * copy saved by an older version is migrated and not left behind.
 */
export function loadDatabase(bytes: Uint8Array): void {
  let loaded: Database.Database | null = null;
  try {
    if (bytes.length === 0) throw new Error("no bytes");
    loaded = new Database(Buffer.from(bytes));
    const ok = loaded.pragma("integrity_check", { simple: true });
    const games = loaded.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'games'`).get();
    if (ok !== "ok" || !games) throw new Error("not a saved run-dmcp world");
  } catch (cause) {
    loaded?.close();
    throw new Error(`loadDatabase: these bytes are not a saved database (${(cause as Error).message})`);
  }
  adoptDatabase(loaded);
  initializeSchema();
}
