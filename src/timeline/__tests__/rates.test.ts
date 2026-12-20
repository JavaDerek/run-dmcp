// `ratedWrites` -- numbers that move at a rate over elapsed time.
//
// A mechanic's `adjudicate` for a caller whose units have duration: given the
// current values, the rates (the caller's policy -- the engine never learns
// what a rate means), the elapsed amount and its unit, it returns the intended
// writes, each value clamped to that resource's DECLARED bounded constraint and
// rounded, omitting any that would not change. The arithmetic is pinned to one
// formula, in one order, because a caller's kept records must reproduce byte
// for byte:
//
//   to = round(max(min, min(max, value + rate * elapsed / unit)))
//   round(n) = Math.round(n * 10 ** decimals) / 10 ** decimals
//
// Fixtures: grain, treasury, population.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, destroyTestDb } from "../../db/__tests__/testDb.js";
import { createGame } from "../../tools/game.js";
import { createResource, updateResource, getResource } from "../../tools/resource.js";
import * as constraintTools from "../../tools/constraint.js";
import { createResolver, type Mechanic } from "../resolve.js";
import { ratedWrites } from "../rates.js";

/** The formula, written literally -- the oracle every case below is held to. */
function literal(value: number, rate: number, elapsed: number, unit: number, decimals: number, min: number, max: number): number {
  const round = (n: number) => Math.round(n * 10 ** decimals) / 10 ** decimals;
  return round(Math.max(min, Math.min(max, value + (rate * elapsed) / unit)));
}

describe("ratedWrites", () => {
  let gameId: string;
  let grain: string;
  let treasury: string;
  let population: string;
  let third: string;

  beforeEach(() => {
    createTestDb();
    gameId = createGame({ name: "grain depot", setting: "test", style: "test" }).id;
    grain = createResource({ gameId, ownerType: "game", name: "grain", value: 812.37, minValue: 0, maxValue: 1000 }).id;
    treasury = createResource({ gameId, ownerType: "game", name: "treasury", value: 50, minValue: 0, maxValue: 100 }).id;
    population = createResource({ gameId, ownerType: "game", name: "population", value: 20 }).id;
    third = createResource({ gameId, ownerType: "game", name: "third", value: 10, minValue: 0, maxValue: 100 }).id;
    for (const resourceId of [grain, treasury, third]) constraintTools.declareBoundedConstraint({ gameId, resourceId });
  });
  afterEach(() => destroyTestDb());

  it("returns the writes in the shape a mechanic hands the resolver, value computed by the formula to the letter", () => {
    const writes = ratedWrites({ gameId, elapsed: 7, unit: 60, decimals: 2, resources: [{ entityId: grain, value: 812.37, rate: -41.6, reason: "drawn down" }] });
    expect(writes).toEqual([{ kind: "write", entityId: grain, key: "value", mode: "set", value: literal(812.37, -41.6, 7, 60, 2, 0, 1000), reason: "drawn down" }]);
    // not the "improved" arithmetic: the order of operations is the caller's
    expect(writes[0].value).toBe(Math.round((812.37 + (-41.6 * 7) / 60) * 100) / 100);
  });

  it("matches the literal formula bit for bit across many awkward floats", () => {
    let seed = 12345;
    const next = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 300; i++) {
      const value = Math.round(next() * 100000) / 100;
      const rate = (next() - 0.5) * 200;
      const elapsed = Math.floor(next() * 5000) / 7;
      const unit = [1, 3, 7, 60, 3600, 86400][i % 6];
      const decimals = i % 5;
      const [write] = ratedWrites({ gameId, elapsed, unit, decimals, resources: [{ entityId: treasury, value, rate }] });
      const expected = literal(value, rate, elapsed, unit, decimals, 0, 100);
      if (expected === value) expect(write).toBeUndefined();
      else expect(Object.is(write.value, expected)).toBe(true);
    }
  });

  it("clamps to the declared maximum, then rounds", () => {
    const [w] = ratedWrites({ gameId, elapsed: 600, unit: 60, decimals: 2, resources: [{ entityId: treasury, value: 95.123, rate: 5 }] });
    expect(w.value).toBe(100);
  });

  it("clamps to the declared minimum, then rounds", () => {
    const [w] = ratedWrites({ gameId, elapsed: 600, unit: 60, decimals: 2, resources: [{ entityId: treasury, value: 5.5, rate: -5 }] });
    expect(w.value).toBe(0);
  });

  it("clamps before it rounds: a bound that is not on the rounding grid is rounded too", () => {
    const odd = createResource({ gameId, ownerType: "game", name: "odd", value: 1, minValue: 0.123456, maxValue: 0.987654 }).id;
    constraintTools.declareBoundedConstraint({ gameId, resourceId: odd });
    const [lo] = ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 2, resources: [{ entityId: odd, value: 0.5, rate: -10 }] });
    expect(lo.value).toBe(literal(0.5, -10, 1, 1, 2, 0.123456, 0.987654));
    expect(lo.value).toBe(0.12);
  });

  it("a one-sided bound clamps that side only", () => {
    const floor = createResource({ gameId, ownerType: "game", name: "floor", value: 10, minValue: 0 }).id;
    constraintTools.declareBoundedConstraint({ gameId, resourceId: floor });
    expect(ratedWrites({ gameId, elapsed: 10, unit: 1, decimals: 0, resources: [{ entityId: floor, value: 10, rate: -3 }] })[0].value).toBe(0);
    expect(ratedWrites({ gameId, elapsed: 10, unit: 1, decimals: 0, resources: [{ entityId: floor, value: 10, rate: 3000 }] })[0].value).toBe(30010);
  });

  it("omits a write whose value would not change: rate 0, already at a bound, or movement below the precision", () => {
    const writes = ratedWrites({
      gameId,
      elapsed: 1,
      unit: 3600,
      decimals: 2,
      resources: [
        { entityId: grain, value: 812.37, rate: 0 },
        { entityId: treasury, value: 100, rate: 50 },
        { entityId: third, value: 10, rate: 1 },
      ],
    });
    expect(writes).toEqual([]);
  });

  it("returns writes in the order the resources were given, skipping the unchanged ones", () => {
    const writes = ratedWrites({
      gameId,
      elapsed: 60,
      unit: 60,
      decimals: 1,
      resources: [
        { entityId: treasury, value: 50, rate: 1 },
        { entityId: grain, value: 812.4, rate: 0 },
        { entityId: third, value: 10, rate: 2 },
      ],
    });
    expect(writes.map((w) => w.entityId)).toEqual([treasury, third]);
  });

  it("omits `reason` when none is given", () => {
    const [w] = ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: treasury, value: 50, rate: 1 }] });
    expect("reason" in w).toBe(false);
  });

  it("zero elapsed changes nothing", () => {
    expect(ratedWrites({ gameId, elapsed: 0, unit: 60, decimals: 2, resources: [{ entityId: treasury, value: 50, rate: 9 }] })).toEqual([]);
  });

  describe("a resource with no declared bounded constraint is refused, naming it", () => {
    it("none declared at all", () => {
      expect(() => ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: population, value: 20, rate: 1 }] })).toThrow(/population|bounded/);
    });
    it("bounds on the row but no constraint declared: the row's numbers are not a declaration", () => {
      const loose = createResource({ gameId, ownerType: "game", name: "loose", value: 5, minValue: 0, maxValue: 10 }).id;
      expect(() => ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: loose, value: 5, rate: 1 }] })).toThrow(loose);
    });
    it("nothing is returned for the others when one is refused", () => {
      expect(() =>
        ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: treasury, value: 5, rate: 1 }, { entityId: population, value: 1, rate: 1 }] })
      ).toThrow();
    });
  });

  describe("refuses what it cannot compute", () => {
    const one = { entityId: "x", value: 1, rate: 1 };
    it("an unknown resource, and a resource of another game", () => {
      expect(() => ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ ...one, entityId: "nope" }] })).toThrow(/nope/);
      const other = createGame({ name: "other", setting: "test", style: "test" }).id;
      expect(() => ratedWrites({ gameId: other, elapsed: 1, unit: 1, decimals: 0, resources: [{ ...one, entityId: treasury }] })).toThrow(treasury);
    });
    it("a unit that is not a positive finite number", () => {
      for (const unit of [0, -1, NaN, Infinity]) expect(() => ratedWrites({ gameId, elapsed: 1, unit, decimals: 0, resources: [{ ...one, entityId: treasury }] })).toThrow(/unit/);
    });
    it("an elapsed that is negative or not finite", () => {
      for (const elapsed of [-1, NaN, Infinity]) expect(() => ratedWrites({ gameId, elapsed, unit: 1, decimals: 0, resources: [{ ...one, entityId: treasury }] })).toThrow(/elapsed/);
    });
    it("decimals that are not an integer from 0 to 15", () => {
      for (const decimals of [-1, 1.5, 16, NaN]) expect(() => ratedWrites({ gameId, elapsed: 1, unit: 1, decimals, resources: [{ ...one, entityId: treasury }] })).toThrow(/decimals/);
    });
    it("a value or rate that is not finite", () => {
      expect(() => ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: treasury, value: NaN, rate: 1 }] })).toThrow(/value/);
      expect(() => ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: treasury, value: 1, rate: Infinity }] })).toThrow(/rate/);
    });
    it("one resource named twice", () => {
      expect(() =>
        ratedWrites({ gameId, elapsed: 1, unit: 1, decimals: 0, resources: [{ entityId: treasury, value: 1, rate: 1 }, { entityId: treasury, value: 1, rate: 2 }] })
      ).toThrow(treasury);
    });
  });

  it("the declared bounds are read when called, not remembered: a re-bounded resource clamps to the new bound", () => {
    updateResource(treasury, { maxValue: 60 });
    const [w] = ratedWrites({ gameId, elapsed: 100, unit: 1, decimals: 0, resources: [{ entityId: treasury, value: 50, rate: 1 }] });
    expect(w.value).toBe(60);
  });

  it("is a helper for adjudicate: its writes go through the resolver and land as the stored values", () => {
    const TICK: Mechanic = {
      name: "TICK",
      adjudicate: ({ gameId: g, parameters }) => ({
        changes: ratedWrites({
          gameId: g,
          elapsed: parameters.elapsed as number,
          unit: 60,
          decimals: 2,
          resources: [
            { entityId: grain, value: 812.37, rate: -41.6, reason: "drawn down" },
            { entityId: treasury, value: 50, rate: 0 },
          ],
        }),
      }),
    };
    const outcome = createResolver({ mechanics: [TICK] }).resolve({ gameId, mechanic: "TICK", parameters: { elapsed: 7 } });
    expect(outcome.transitions).toHaveLength(1);
    expect(getResource(grain)?.value).toBe(literal(812.37, -41.6, 7, 60, 2, 0, 1000));
    expect(getResource(treasury)?.value).toBe(50);
  });
});
