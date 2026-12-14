/**
 * Tests for the ranking worker.
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { assertEquals } from "@std/assert";
import {
  rankReaderCandidates,
  signalsToExampleRows,
} from "../lib/reader/worker.ts";
import { recordSignal } from "../lib/reader/store.ts";
import { listLatestRankings } from "../lib/reader/rankings.ts";
import type { RankResponse } from "../lib/reader/ranking.ts";

const DID = "did:plc:readerworker0000000001";
const calibration = [
  { score: 0, probability: 0 },
  { score: 100, probability: 1 },
];

const embedder = (text: string) => [
  /swift/i.test(text) ? 1 : 0,
  /stock/i.test(text) ? 1 : 0,
];

async function clear(): Promise<void> {
  for (const table of ["reader_signals", "reader_rankings"]) {
    await db.execute({
      sql: `DELETE FROM ${table} WHERE did = ?`,
      args: [DID],
    });
  }
}

Deno.test("strong signals become examples and neutral ones do not", () => {
  const rows = signalsToExampleRows([
    {
      url: "https://a.test/",
      title: "A",
      action: "read",
      label: "positive",
      rating: "up",
      score: null,
      modelVersion: null,
      at: "2026-01-01T00:00:00Z",
    },
    {
      url: "https://b.test/",
      title: "B",
      action: "less",
      label: "negative",
      rating: "down",
      score: null,
      modelVersion: null,
      at: "2026-01-02T00:00:00Z",
    },
    {
      url: "https://c.test/",
      title: "C",
      action: "skip",
      label: "neutral",
      score: null,
      modelVersion: null,
      at: "2026-01-03T00:00:00Z",
    },
  ]);
  assertEquals(rows.map((row) => row.label), ["up", "down"]);
});

Deno.test("candidates are scored, calibrated and cached by prompt", async () => {
  await clear();
  await recordSignal(db, DID, {
    url: "https://liked.test/",
    title: "swift concurrency",
    action: "read",
    rating: "up",
    at: "2026-01-01T00:00:00Z",
  });
  await recordSignal(db, DID, {
    url: "https://disliked.test/",
    title: "stock market",
    action: "read",
    rating: "down",
    at: "2026-01-02T00:00:00Z",
  });

  let calls = 0;
  const scorer = {
    modelId: "fake-model",
    score: (prompt: string): Promise<RankResponse> => {
      calls++;
      const score = /Title: Swift/i.test(prompt) ? 90 : 20;
      return Promise.resolve({ score, tags: [], reason: `score ${score}` });
    },
  };
  const candidates = [
    { id: "a", url: "https://a.test/swift", title: "Swift actors" },
    { id: "b", url: "https://b.test/stocks", title: "Stock picks" },
  ];
  const first = await rankReaderCandidates(db, DID, candidates, {
    scorer,
    embedder,
    calibration,
    now: () => "2026-02-01T00:00:00Z",
  });
  assertEquals(calls, 2);
  assertEquals(first.map((entry) => entry.rawScore), [90, 20]);
  assertEquals(first.map((entry) => entry.calibrated), [0.9, 0.2]);
  const stored = await listLatestRankings(db, DID);
  assertEquals(stored.size, 2);
  assertEquals((stored.get(candidates[0].url)?.baselineScore ?? 0) > 0, true);
  assertEquals((stored.get(candidates[1].url)?.baselineScore ?? 0) < 0, true);
  assertEquals(stored.get("https://a.test/swift")?.calibrated, 0.9);

  const second = await rankReaderCandidates(db, DID, candidates, {
    scorer,
    embedder,
    calibration,
  });
  assertEquals(calls, 2);
  assertEquals(second.every((entry) => entry.cached), true);
  assertEquals(second.map((entry) => entry.rawScore), [90, 20]);
});

Deno.test("one failed candidate never fails the batch", async () => {
  await clear();
  const scorer = {
    modelId: "fake-model",
    score: (prompt: string): Promise<RankResponse> => {
      if (prompt.includes("bad")) throw new Error("private detail");
      return Promise.resolve({ score: 50, tags: [], reason: "" });
    },
  };
  const result = await rankReaderCandidates(db, DID, [
    { id: "a", url: "https://a.test/ok", title: "ok" },
    { id: "b", url: "https://b.test/bad", title: "bad" },
  ], { scorer, embedder, calibration });
  assertEquals(result.map((entry) => entry.error), [null, "unavailable"]);
  assertEquals((await listLatestRankings(db, DID)).size, 1);
});
