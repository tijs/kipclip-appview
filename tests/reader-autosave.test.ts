/**
 * Tests for the auto-save gate, shadow decisions and precision.
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { assertEquals } from "@std/assert";
import { applyAutoSaveGate, gatePrecision } from "../lib/reader/autosave.ts";
import { recordSignal } from "../lib/reader/store.ts";

const DID = "did:plc:readerautosave000000001";
const calibration = [
  { score: 0, probability: 0 },
  { score: 100, probability: 1 },
];

async function clear(): Promise<void> {
  for (const table of ["reader_gate_decisions", "reader_signals"]) {
    await db.execute({
      sql: `DELETE FROM ${table} WHERE did = ?`,
      args: [DID],
    });
  }
}

const candidates = [
  { url: "https://a.test/high", title: "High", rawScore: 90 },
  { url: "https://b.test/mid", title: "Mid", rawScore: 45 },
  { url: "https://c.test/low", title: "Low", rawScore: 10 },
];

Deno.test("shadow mode logs would-saves without writing", async () => {
  await clear();
  let saves = 0;
  const result = await applyAutoSaveGate(db, DID, candidates, {
    calibration,
    cutoff: 0.5,
    share: 0.5,
    band: 0.2,
    shadow: true,
    modelId: "m1",
    save: () => {
      saves++;
      return Promise.resolve();
    },
    now: () => "2026-01-01T00:00:00Z",
    random: () => 0.5,
  });
  assertEquals(saves, 0);
  assertEquals(result.shadow, true);
  assertEquals(result.saved, 1);
  assertEquals(result.explored, 1);
  assertEquals(result.failed, 0);
  assertEquals(
    result.decisions.map((decision) => decision.decision).sort(),
    ["explored", "saved"],
  );
});

Deno.test("live mode saves through the verified path", async () => {
  await clear();
  const saved: string[] = [];
  const result = await applyAutoSaveGate(db, DID, candidates, {
    calibration,
    cutoff: 0.5,
    share: 0,
    shadow: false,
    modelId: "m1",
    save: (candidate) => {
      saved.push(candidate.url);
      return Promise.resolve();
    },
    now: () => "2026-01-01T00:00:00Z",
  });
  assertEquals(saved, ["https://a.test/high"]);
  assertEquals(result.saved, 1);
  assertEquals(result.failed, 0);
});

Deno.test("a failed save is recorded and never reported as saved", async () => {
  await clear();
  const result = await applyAutoSaveGate(db, DID, candidates, {
    calibration,
    cutoff: 0.5,
    share: 0,
    shadow: false,
    modelId: "m1",
    save: () =>
      Promise.reject(Object.assign(new Error("no"), {
        code: "unavailable",
      })),
    now: () => "2026-01-01T00:00:00Z",
  });
  assertEquals(result.saved, 0);
  assertEquals(result.failed, 1);
  assertEquals(result.decisions[0].status, "failed");
  assertEquals(result.decisions[0].error, "unavailable");
});

Deno.test("shadow precision is measured against strong labels", async () => {
  await clear();
  await applyAutoSaveGate(db, DID, [
    { url: "https://read.test/", title: "Read", rawScore: 90 },
    { url: "https://less.test/", title: "Less", rawScore: 90 },
    { url: "https://unknown.test/", title: "Unknown", rawScore: 90 },
  ], {
    calibration,
    cutoff: 0.5,
    share: 0,
    shadow: true,
    modelId: "m1",
    now: () => "2026-01-01T00:00:00Z",
  });
  await recordSignal(db, DID, {
    modelVersion: "m1",
    url: "https://read.test/",
    action: "read",
    rating: "up",
    at: "2026-01-02T00:00:00Z",
  });
  await recordSignal(db, DID, {
    modelVersion: "m1",
    url: "https://less.test/",
    action: "less",
    at: "2026-01-02T00:00:00Z",
  });
  const precision = await gatePrecision(db, DID, { modelId: "m1" });
  assertEquals(precision.decided, 3);
  assertEquals(precision.positive, 1);
  assertEquals(precision.negative, 1);
  assertEquals(precision.unknown, 1);
  assertEquals(precision.precision, 0.5);
  assertEquals(precision.targetMet, false);
});

Deno.test("precision is null before any feedback", async () => {
  await clear();
  await applyAutoSaveGate(db, DID, candidates.slice(0, 1), {
    calibration,
    cutoff: 0.5,
    share: 0,
    shadow: true,
    modelId: "m1",
  });
  const precision = await gatePrecision(db, DID, { modelId: "m1" });
  assertEquals(precision.precision, null);
  assertEquals(precision.targetMet, null);
});
