/**
 * Tests for isotonic calibration.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  defaultCalibration,
  fitIsotonic,
  parseCalibration,
  predictCalibrated,
} from "../lib/reader/calibration.ts";

function samples(count: number, outcome: (score: number) => number) {
  return Array.from({ length: count }, (_, index) => {
    const score = index / count;
    return { score, outcome: outcome(score) };
  });
}

Deno.test("too few samples returns the neutral calibration", () => {
  assertEquals(
    fitIsotonic(samples(10, (score) => (score > 0.5 ? 1 : 0))),
    defaultCalibration(),
  );
  assertEquals(defaultCalibration(), [
    { score: 0, probability: 0.5 },
    { score: 1, probability: 0.5 },
  ]);
});

Deno.test("fitted probabilities are monotonic", () => {
  // Alternating outcomes force pooling.
  const points = fitIsotonic(
    samples(100, (score) => (Math.round(score * 10) % 2)),
  );
  assert(points.length > 1);
  for (let i = 1; i < points.length; i++) {
    assert(points[i].score > points[i - 1].score);
    assert(points[i].probability >= points[i - 1].probability);
  }
});

Deno.test("a clean signal separates low and high scores", () => {
  const points = fitIsotonic(samples(100, (score) => (score > 0.5 ? 1 : 0)));
  assert(predictCalibrated(points, 0.1) < 0.2);
  assert(predictCalibrated(points, 0.9) > 0.8);
});

Deno.test("prediction clamps and interpolates", () => {
  const points = [
    { score: 10, probability: 0.2 },
    { score: 20, probability: 0.6 },
  ];
  assertEquals(predictCalibrated(points, 0), 0.2);
  assertEquals(predictCalibrated(points, 100), 0.6);
  assertEquals(predictCalibrated(points, 15), 0.4);
  assertEquals(predictCalibrated([], 15), 0.5);
});

Deno.test("stored calibration is validated", () => {
  const good = [
    { score: 0, probability: 0.1 },
    { score: 1, probability: 0.9 },
  ];
  assertEquals(parseCalibration(good), good);
  for (
    const bad of [
      [],
      [{ score: 0, probability: 0.5 }, { score: 0, probability: 0.6 }],
      [{ score: 1, probability: 0.1 }, { score: 0, probability: 0.9 }],
      [{ score: 0, probability: 0.9 }, { score: 1, probability: 0.1 }],
      [{ score: 0, probability: 1.5 }],
      [{ score: Number.NaN, probability: 0.5 }],
      "not an array",
    ]
  ) {
    assertThrows(() => parseCalibration(bad), TypeError);
  }
});
