/**
 * Tests for the exploration share.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  type ScoredCandidate,
  selectWithExploration,
} from "../lib/reader/exploration.ts";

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

const candidates: ScoredCandidate[] = Array.from(
  { length: 10 },
  (_, index) => ({
    id: `c${index}`,
    calibrated: index / 10,
  }),
);

Deno.test("saved items are exactly those at or above the cutoff", () => {
  const result = selectWithExploration(candidates, { cutoff: 0.5, share: 0 });
  assertEquals(result.saved.map((item) => item.id), [
    "c9",
    "c8",
    "c7",
    "c6",
    "c5",
  ]);
  assertEquals(result.exploration, []);
});

Deno.test("exploration comes from the borderline band below the cutoff", () => {
  const result = selectWithExploration(candidates, {
    cutoff: 0.5,
    share: 0.1,
    band: 0.15,
    random: seeded(1),
  });
  assertEquals(result.exploration.length, 1);
  for (const item of result.exploration) {
    assert(item.calibrated < 0.5 && item.calibrated >= 0.35);
  }
  // Nothing is both saved and explored, and every candidate is accounted for.
  const ids = [
    ...result.saved.map((item) => item.id),
    ...result.exploration.map((item) => item.id),
    ...result.dropped.map((item) => item.id),
  ].sort();
  assertEquals(ids, candidates.map((item) => item.id).sort());
});

Deno.test("selection is deterministic for a seeded source", () => {
  const options = { cutoff: 0.5, share: 0.2, band: 0.4, random: seeded(42) };
  const first = selectWithExploration(candidates, options);
  const second = selectWithExploration(candidates, {
    ...options,
    random: seeded(42),
  });
  assertEquals(first, second);
});

Deno.test("duplicates keep the highest score", () => {
  const result = selectWithExploration(
    [
      { id: "a", calibrated: 0.1 },
      { id: "a", calibrated: 0.9 },
    ],
    { cutoff: 0.5, share: 0 },
  );
  assertEquals(result.saved, [{ id: "a", calibrated: 0.9 }]);
});

Deno.test("an invalid cutoff is rejected", () => {
  assertThrows(
    () => selectWithExploration(candidates, { cutoff: 1.5 }),
    RangeError,
  );
  assertThrows(
    () => selectWithExploration(candidates, { cutoff: Number.NaN }),
    RangeError,
  );
});
