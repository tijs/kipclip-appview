/**
 * Tests for the calibrated save gate.
 */
import { assertEquals } from "@std/assert";
import { decideGate } from "../lib/reader/gate.ts";

const calibration = [
  { score: 0, probability: 0.1 },
  { score: 50, probability: 0.5 },
  { score: 100, probability: 0.9 },
];

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

Deno.test("the gate saves items whose calibrated score reaches the cutoff", () => {
  const decision = decideGate(
    [
      { id: "high", raw: 100 },
      { id: "mid", raw: 50 },
      { id: "low", raw: 0 },
    ],
    { calibration, cutoff: 0.5, share: 0 },
  );
  assertEquals(decision.saved.map((item) => item.id), ["high", "mid"]);
  assertEquals(decision.calibrated.get("high"), 0.9);
  assertEquals(decision.calibrated.get("low"), 0.1);
});

Deno.test("calibration moves the cutoff, not the raw score", () => {
  const decision = decideGate([{ id: "a", raw: 49 }, { id: "b", raw: 51 }], {
    calibration,
    cutoff: 0.5,
    share: 0,
  });
  assertEquals(decision.saved.map((item) => item.id), ["b"]);
});

Deno.test("exploration is sampled from the borderline band", () => {
  const decision = decideGate(
    Array.from(
      { length: 10 },
      (_, index) => ({ id: `c${index}`, raw: index * 10 }),
    ),
    { calibration, cutoff: 0.5, share: 0.1, band: 0.15, random: seeded(3) },
  );
  assertEquals(decision.exploration.length, 1);
  const explored = decision.exploration[0];
  const probability = decision.calibrated.get(explored.id)!;
  assertEquals(probability < 0.5 && probability >= 0.35, true);
});

Deno.test("non-finite raw scores are dropped", () => {
  const decision = decideGate(
    [
      { id: "ok", raw: 80 },
      { id: "nan", raw: Number.NaN },
    ],
    { calibration, cutoff: 0.5, share: 0 },
  );
  assertEquals(decision.calibrated.has("nan"), false);
  assertEquals(decision.saved.map((item) => item.id), ["ok"]);
});
