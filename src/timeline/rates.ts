import { getDatabase } from "../db/connection.js";
import { boundedResourceDefault, type IntendedWrite } from "./resolve.js";

/** One resource whose number moves at a rate: the current value it holds, and
 *  the rate (per `unit`) the CALLER chose for it. The rate is the caller's
 *  policy; the engine never learns what it stands for. */
export interface RatedResource {
  entityId: string;
  /** The value the resource holds now, as the caller read it. */
  value: number;
  /** Change per `unit` of elapsed time; negative moves it down. */
  rate: number;
  /** Carried onto the write, as any write's `reason` is. */
  reason?: string | null;
}

/**
 * Numbers that move at a rate over elapsed time (2026-12-20): for use INSIDE a
 * resolve mechanic's `adjudicate`, where a caller whose units have duration
 * works out where each of its numbers has got to. Given the current values,
 * the caller's rates per `unit`, the `elapsed` amount (in that same unit's
 * terms: `elapsed / unit` units have passed) and a precision, it returns the
 * intended writes -- the exact `{ kind: "write", mode: "set" }` legs the
 * resolver applies -- each value clamped to the resource's DECLARED bounded
 * constraint, and no write at all for a value that would not change.
 *
 * The arithmetic is exactly, for each resource, and in this order (clamp, then
 * round):
 *
 *     to = round(max(min, min(max, value + rate * elapsed / unit)))
 *     round(n) = Math.round(n * 10 ** decimals) / 10 ** decimals
 *
 * with `min`/`max` the declared bounds (a side the constraint leaves open is
 * not applied). The expression is deliberately the literal one -- `value +
 * ((rate * elapsed) / unit)`, a clamp, one rounding -- because a caller's kept
 * records must reproduce byte for byte, and any "equivalent" rearrangement
 * (multiplying by `elapsed / unit` first, rounding before clamping, summing
 * in a different order) can differ in the last bit. Do not improve it.
 *
 * What it does NOT do: decide a rate, decide what happens at a bound (the
 * value is held there; whether that means anything is the caller's), or
 * return a verdict. It reads the declared bounds when called and remembers
 * nothing. The writes still pass through `writeConstrainedValue` when the
 * resolver applies them, where every constraint is evaluated (hard rule 7).
 *
 * A resource with no declared `bounded` constraint is REFUSED, naming it,
 * rather than moved unclamped: the point of the helper is that a number a
 * caller believes bounded cannot run past its bounds, and with nothing
 * declared there is nothing to clamp to -- silently skipping the clamp would
 * let a missing declaration look like a bounded number. Bounds written on a
 * resource row without the constraint are not a declaration either. The key is
 * `value`, the one key a bounded constraint governs.
 *
 * Refused too, before anything is computed: an unknown resource or one of
 * another game, the same resource named twice, a `unit` that is not positive
 * and finite, an `elapsed` that is negative or not finite (time does not run
 * backward -- clock.ts refuses it likewise), `decimals` that is not an integer
 * from 0 to 15, a non-finite `value` or `rate`. Writes come back in the order
 * the resources were given.
 */
export function ratedWrites(params: {
  gameId: string;
  elapsed: number;
  unit: number;
  decimals: number;
  resources: readonly RatedResource[];
}): IntendedWrite[] {
  const { gameId, elapsed, unit, decimals, resources } = params;

  if (typeof unit !== "number" || !Number.isFinite(unit) || unit <= 0) {
    throw new Error(`rates: unit must be a positive finite number, got ${String(unit)}`);
  }
  if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < 0) {
    throw new Error(`rates: elapsed must be a finite number >= 0, got ${String(elapsed)}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 15) {
    throw new Error(`rates: decimals must be an integer from 0 to 15, got ${String(decimals)}`);
  }

  const seen = new Set<string>();
  const db = getDatabase();
  const prepared = resources.map((resource) => {
    const { entityId, value, rate } = resource;
    if (seen.has(entityId)) {
      throw new Error(`rates: resource '${entityId}' is named twice; one rate per resource`);
    }
    seen.add(entityId);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`rates: the value given for resource '${entityId}' must be a finite number, got ${String(value)}`);
    }
    if (typeof rate !== "number" || !Number.isFinite(rate)) {
      throw new Error(`rates: the rate given for resource '${entityId}' must be a finite number, got ${String(rate)}`);
    }
    const row = db.prepare(`SELECT game_id FROM resources WHERE id = ?`).get(entityId) as { game_id: string } | undefined;
    if (!row || row.game_id !== gameId) {
      throw new Error(`rates: '${entityId}' is not a resource of game '${gameId}'`);
    }
    const bounds = boundedResourceDefault(entityId, "value");
    if (!bounds) {
      throw new Error(
        `rates: resource '${entityId}' has no declared 'bounded' constraint, so there is nothing to clamp its value to; ` +
          `declare one (declare_bounded_constraint) before moving it at a rate.`
      );
    }
    return { resource, bounds };
  });

  const round = (n: number): number => Math.round(n * 10 ** decimals) / 10 ** decimals;

  const writes: IntendedWrite[] = [];
  for (const { resource, bounds } of prepared) {
    const min = bounds.minValue ?? -Infinity;
    const max = bounds.maxValue ?? Infinity;
    const to = round(Math.max(min, Math.min(max, resource.value + (resource.rate * elapsed) / unit)));
    if (to === resource.value) continue;
    writes.push({
      kind: "write",
      entityId: resource.entityId,
      key: "value",
      mode: "set",
      value: to,
      ...(resource.reason !== undefined ? { reason: resource.reason } : {}),
    });
  }
  return writes;
}
