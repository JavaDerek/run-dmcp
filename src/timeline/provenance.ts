import { getDatabase } from "../db/connection.js";
import { type T } from "./t.js";

/**
 * §5.2c's one hop of causality, as the shape every carrier of a
 * fact-with-provenance shares -- there is exactly one owner of this shape
 * in the codebase, here, not one copy per caller.
 *
 * Before this module existed, the one hop was written out twice: once as
 * `irreversible.ts`'s `IrreversibleFact` (with its own module-private
 * `findOpenedByEventId`), and once implicitly wherever `ConstraintFact`
 * (narration.ts, design §5.2b) would otherwise have re-declared the same
 * five fields and re-implemented the same lookup. Two copies of a five-line
 * shape looks harmless right up until someone fixes a bug -- an off-by-one
 * in the tiebreak, say -- in one and not the other, and the two carriers of
 * "the fact and what opened it" silently disagree about what one hop means.
 * `ConstraintViolationError.contradictedFact` (registry.ts) is typed as
 * `IrreversibleFact`, which is itself now `FactProvenance` with nothing
 * added -- so a THIRD fork was never created for that carrier either.
 *
 * Deliberately just the fact plus one edge, never a chain, never a trace of
 * how the engine reached a verdict or which rules it consulted (§5.2c,
 * design's own words: "One hop -- never a trace"). A caller that wants more
 * than this is asking the wrong question of the engine.
 */
export interface FactProvenance {
  factId: string;
  entityId: string;
  key: string;
  value: string;
  validFromT: T;
  /** The event that opened this fact, or null if none is recorded. One hop --
   *  never a chain, never a trace of how the engine reached a verdict. */
  openedByEventId: string | null;
}

interface OpeningEventRow {
  id: string | null;
}

/**
 * The one hop of causality (design §5.2c), READ rather than derived (issue
 * #30). `facts.opened_by_event_id` is stamped by the projection triggers'
 * `_ai`/`_au` bodies (projection.ts) at the moment a fact opens, in the same
 * firing, via `last_insert_rowid()` against the event they just inserted --
 * so this is a direct column lookup now, not a search over `events` keyed by
 * `(at_t, causes.row_id)` with a random-hex tiebreak among rows sharing a
 * `t`. That derivation is gone, along with the failure modes it carried: it
 * could return null for an event whose `causes` was not valid JSON, and it
 * broke ties among same-`t` events arbitrarily.
 *
 * Both internal callers of this shape (`irreversible.ts`, `narration.ts`)
 * no longer call this function at all -- each already queries its own fact
 * row and now selects `opened_by_event_id` directly as part of that same
 * query, which is strictly cheaper than a second round trip through here.
 *
 * This function is kept, and re-pointed at the stored column rather than
 * removed, because it is part of this package's published library surface
 * (`src/index.ts` re-exports it) -- issue #30 did not ask for a public API
 * removal, and removing an exported function silently would be exactly the
 * kind of undocumented break root CLAUDE.md's "what we declare is what we
 * mean" section warns against. A caller that already holds
 * `(gameId, entityId, validFromT)` rather than a fact id can still use it;
 * it now does less work to answer the same question.
 */
export function openingEventId(gameId: string, entityId: string, validFromT: number): string | null {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT f.opened_by_event_id AS id
         FROM facts f
         JOIN entities e ON e.id = f.entity_id
        WHERE e.game_id = ?
          AND f.entity_id = ?
          AND f.valid_from_t = ?
          AND f.opened_by_event_id IS NOT NULL
        ORDER BY f.id
        LIMIT 1`
    )
    .get(gameId, entityId, validFromT) as OpeningEventRow | undefined;
  return row?.id ?? null;
}

/**
 * One interval of a fact, as the timeline holds it. `value` is the stored
 * text, exactly as `replay` hands it back (facts are text; a caller that wrote
 * a number parses it). `validToT` is null while the interval is still open.
 */
export interface FactInterval {
  factId: string;
  entityId: string;
  key: string;
  value: string;
  validFromT: T;
  validToT: T | null;
}

interface FactIntervalRow {
  id: string;
  entity_id: string;
  key: string;
  value: string;
  valid_from_t: number;
  valid_to_t: number | null;
}

/**
 * Which fact intervals one event opened -- read-only, and a question about
 * what the engine already holds (facts are interval-versioned and stamped
 * with `opened_by_event_id`), so a caller need not keep its own record of
 * "the interval I opened at that resolution" and keep it in step.
 *
 * `eventId` may be a resolution's `Outcome.eventId` (the intervals every leg of
 * that resolution opened, recorded in the event's `causes.opened_fact_ids`
 * when it was written), or a projection event's id (the intervals that one
 * row change opened, by `facts.opened_by_event_id`). An unknown id, an event
 * of another game, an event that opened nothing, a resolution that was rolled
 * back (its event never existed), and a resolution recorded before the list
 * was kept, all answer `[]`: absence is absence, never a guess (hard rule 3,
 * and the same stance as `openingEventId`'s null).
 *
 * The intervals are returned as they stand NOW, so one a later write closed
 * carries its `validToT`: an overwrite closes the first interval at the later
 * write's t, and that is how a caller learns an early end without a record of
 * its own.
 *
 * SAME-t WRITES follow the interval rules and nothing more. On an axis that
 * does not advance per write (`elapsed`, `counter`), an overwrite at exactly
 * the t the first interval opened closes it at that same t: a zero-width
 * interval (`validToT === validFromT`; the table allows it, `replay` at any t
 * never sees it, `changesWithin` reports its opening and closing as two rows).
 * It is still an interval the event opened, so it is returned. A stop then a
 * new start at one instant inside ONE resolution therefore returns both: the
 * stop's zero-width interval first, then the open one.
 *
 * Both arms are index-driven (facts by `idx_facts_opened_by_event`, the listed ids by
 * primary key), so the cost follows the answer, not the size of `facts`.
 *
 * Order: `validFromT` ascending, ties in the order the intervals opened
 * (their insertion order). No judgement is attached to any row (hard rule 2).
 */
export function factIntervalsOpenedBy(params: { gameId: string; eventId: string }): FactInterval[] {
  const { gameId, eventId } = params;
  const rows = getDatabase()
    .prepare(
      `SELECT f.id, f.entity_id, f.key, f.value, f.valid_from_t, f.valid_to_t
         FROM facts f
         JOIN entities en ON en.id = f.entity_id
        WHERE en.game_id = ?
          AND f.id IN (
            SELECT id FROM facts WHERE opened_by_event_id = ?
            UNION
            SELECT j.value FROM events ev, json_each(CASE WHEN json_valid(ev.causes) THEN json_extract(ev.causes, '$.opened_fact_ids') END) j
             WHERE ev.id = ? AND ev.game_id = ?
          )
        ORDER BY f.valid_from_t, f.rowid`
    )
    .all(gameId, eventId, eventId, gameId) as FactIntervalRow[];
  return rows.map((row) => ({
    factId: row.id,
    entityId: row.entity_id,
    key: row.key,
    value: row.value,
    validFromT: row.valid_from_t,
    validToT: row.valid_to_t,
  }));
}
