/**
 * Tests for the reader learning-data store.
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { deleteAllLearningData } from "../lib/reader/learning.ts";
import { assertEquals, assertRejects } from "@std/assert";
import {
  getReaderPreferences,
  latestLabels,
  listSignals,
  recordSignal,
  setReaderPreferences,
} from "../lib/reader/store.ts";

const DID = "did:plc:readerstore000000000001";
const URL_A = "https://a.test/article";
const URL_B = "https://b.test/article";

async function clear(): Promise<void> {
  await db.execute({
    sql: "DELETE FROM reader_signals WHERE did = ?",
    args: [DID],
  });
  await db.execute({
    sql: "DELETE FROM reader_preferences WHERE did = ?",
    args: [DID],
  });
}

Deno.test("signals are stored normalized and listed newest first", async () => {
  await clear();
  await recordSignal(db, DID, {
    url: `${URL_A}?utm_source=newsletter`,
    title: "t".repeat(600),
    action: "read",
    score: 0.8,
    modelVersion: "m1",
    at: "2026-01-01T10:00:00Z",
  });
  await recordSignal(db, DID, {
    url: URL_B,
    action: "open",
    at: "2026-01-02T10:00:00Z",
  });
  const signals = await listSignals(db, DID);
  assertEquals(signals.map((signal) => signal.url), [URL_B, URL_A]);
  assertEquals(signals[1].label, "positive");
  assertEquals(signals[1].title.length, 500);
  assertEquals(signals[1].score, 0.8);
  assertEquals(signals[0].label, "impression");
});

Deno.test("invalid signals are rejected before any write", async () => {
  await clear();
  for (
    const [did, input] of [
      ["not-a-did", { url: URL_A, action: "read" }],
      [DID, { url: "not a url", action: "read" }],
      [DID, { url: URL_A, action: "love" }],
      [DID, { url: URL_A, action: "read", score: Number.NaN }],
      [DID, { url: URL_A, action: "read", at: "yesterday" }],
    ] as const
  ) {
    await assertRejects(
      () => recordSignal(db, did, input as Parameters<typeof recordSignal>[2]),
      TypeError,
    );
  }
  assertEquals(await listSignals(db, DID), []);
});

Deno.test("latest labels keep the newest non-impression signal per URL", async () => {
  await clear();
  await recordSignal(db, DID, {
    url: URL_A,
    action: "read",
    at: "2026-01-01T10:00:00Z",
  });
  await recordSignal(db, DID, {
    url: URL_A,
    action: "less",
    at: "2026-01-02T10:00:00Z",
  });
  await recordSignal(db, DID, {
    url: URL_A,
    action: "open",
    at: "2026-01-03T10:00:00Z",
  });
  await recordSignal(db, DID, {
    url: URL_B,
    action: "skip",
    at: "2026-01-01T10:00:00Z",
  });
  const labels = await latestLabels(db, DID);
  assertEquals(labels.get(URL_A), "negative");
  assertEquals(labels.get(URL_B), "neutral");
});

Deno.test("preferences merge patches and round-trip", async () => {
  await clear();
  assertEquals(await getReaderPreferences(db, DID), null);
  await setReaderPreferences(db, DID, {
    summary: "likes essays",
    enabled: true,
  });
  await setReaderPreferences(db, DID, { spaceSkey: "primary" });
  const preferences = await getReaderPreferences(db, DID);
  assertEquals(preferences?.summary, "likes essays");
  assertEquals(preferences?.enabled, true);
  assertEquals(preferences?.spaceSkey, "primary");
  assertEquals(preferences?.spaceType, null);
});

Deno.test("learning data can be deleted", async () => {
  await clear();
  await recordSignal(db, DID, { url: URL_A, action: "read" });
  await recordSignal(db, DID, { url: URL_B, action: "less" });
  await setReaderPreferences(db, DID, { enabled: true });
  assertEquals(await deleteAllLearningData(db, DID), 2);
  assertEquals(await listSignals(db, DID), []);
  assertEquals((await getReaderPreferences(db, DID))?.enabled, true);
});

Deno.test("the list limit is clamped", async () => {
  await clear();
  await recordSignal(db, DID, { url: URL_A, action: "read" });
  await recordSignal(db, DID, { url: URL_B, action: "read" });
  assertEquals((await listSignals(db, DID, { limit: 0 })).length, 1);
  assertEquals((await listSignals(db, DID, { limit: -5 })).length, 1);
});
