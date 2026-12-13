/**
 * Tests for the cached reader rankings.
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { assertEquals, assertRejects } from "@std/assert";
import {
  deleteRankings,
  listLatestRankings,
  loadRankingCache,
  saveRanking,
} from "../lib/reader/rankings.ts";

const DID = "did:plc:readerrankings00000001";
const URL_A = "https://a.test/article";
const URL_B = "https://b.test/article";

async function clear(): Promise<void> {
  await db.execute({
    sql: "DELETE FROM reader_rankings WHERE did = ?",
    args: [DID],
  });
}

Deno.test("rankings are stored normalized and the latest decision wins", async () => {
  await clear();
  await saveRanking(db, DID, {
    url: `${URL_A}?utm_source=mail`,
    title: "First",
    modelId: "m1",
    promptKey: "k1",
    rawScore: 40,
    calibrated: 0.4,
    at: "2026-01-01T10:00:00Z",
  });
  await saveRanking(db, DID, {
    url: URL_A,
    title: "Second",
    modelId: "m1",
    promptKey: "k2",
    rawScore: 80,
    calibrated: 0.8,
    at: "2026-01-02T10:00:00Z",
  });
  const rankings = await listLatestRankings(db, DID);
  assertEquals(rankings.size, 1);
  assertEquals(rankings.get(URL_A)?.rawScore, 80);
  assertEquals(rankings.get(URL_A)?.calibrated, 0.8);
  assertEquals(rankings.get(URL_A)?.title, "Second");
});

Deno.test("the prompt cache keeps the newest response per key", async () => {
  await clear();
  await saveRanking(db, DID, {
    url: URL_A,
    modelId: "m1",
    promptKey: "same",
    rawScore: 10,
    at: "2026-01-01T10:00:00Z",
  });
  await saveRanking(db, DID, {
    url: URL_B,
    modelId: "m1",
    promptKey: "same",
    rawScore: 90,
    at: "2026-01-02T10:00:00Z",
  });
  await saveRanking(db, DID, {
    url: URL_B,
    modelId: "m2",
    promptKey: "other",
    rawScore: 50,
  });
  const cache = await loadRankingCache(db, DID, "m1");
  assertEquals(cache.size, 1);
  assertEquals(cache.get("same")?.score, 90);
});

Deno.test("invalid rankings are rejected before any write", async () => {
  await clear();
  for (
    const [did, input] of [
      ["not-a-did", { url: URL_A, modelId: "m", promptKey: "k", rawScore: 1 }],
      [DID, { url: "not a url", modelId: "m", promptKey: "k", rawScore: 1 }],
      [DID, { url: URL_A, modelId: "", promptKey: "k", rawScore: 1 }],
      [DID, { url: URL_A, modelId: "m", promptKey: "k", rawScore: Number.NaN }],
      [DID, {
        url: URL_A,
        modelId: "m",
        promptKey: "k",
        rawScore: 1,
        calibrated: 2,
      }],
    ] as const
  ) {
    await assertRejects(
      () => saveRanking(db, did, input as Parameters<typeof saveRanking>[2]),
      TypeError,
    );
  }
  assertEquals((await listLatestRankings(db, DID)).size, 0);
});

Deno.test("rankings can be deleted per user", async () => {
  await clear();
  await saveRanking(db, DID, {
    url: URL_A,
    modelId: "m",
    promptKey: "k",
    rawScore: 1,
  });
  assertEquals(await deleteRankings(db, DID), 1);
  assertEquals((await listLatestRankings(db, DID)).size, 0);
});
