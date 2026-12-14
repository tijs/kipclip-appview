/**
 * Tests for the learning-data export and delete surface.
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { assertEquals } from "@std/assert";
import {
  deleteAllLearningData,
  exportLearningData,
} from "../lib/reader/learning.ts";
import { saveRanking } from "../lib/reader/rankings.ts";
import { applyAutoSaveGate } from "../lib/reader/autosave.ts";
import { recordSignal, setReaderPreferences } from "../lib/reader/store.ts";

const DID = "did:plc:readerlearning00000001";
const URL_A = "https://a.test/article";

async function clear(): Promise<void> {
  for (
    const table of [
      "reader_signals",
      "reader_preferences",
      "reader_rankings",
      "reader_gate_decisions",
    ]
  ) {
    await db.execute({
      sql: `DELETE FROM ${table} WHERE did = ?`,
      args: [DID],
    });
  }
}

Deno.test("learning data exports every reader table and deletes together", async () => {
  await clear();
  await setReaderPreferences(db, DID, {
    summary: "likes essays",
    spaceType: "email.atmos.mailbox",
  });
  await recordSignal(db, DID, {
    url: URL_A,
    title: "A",
    action: "read",
    at: "2026-01-01T00:00:00Z",
  });
  await saveRanking(db, DID, {
    url: URL_A,
    modelId: "m1",
    promptKey: "k1",
    rawScore: 80,
    calibrated: 0.8,
  });
  await applyAutoSaveGate(db, DID, [
    { url: URL_A, title: "A", rawScore: 80 },
  ], {
    calibration: [{ score: 0, probability: 0 }, {
      score: 100,
      probability: 1,
    }],
    cutoff: 0.5,
    shadow: true,
    modelId: "m1",
  });

  const exported = await exportLearningData(db, DID, {
    now: "2026-02-01T00:00:00Z",
  });
  assertEquals(exported.version, 1);
  assertEquals(exported.did, DID);
  assertEquals(exported.preferences?.summary, "likes essays");
  assertEquals(exported.signals.length, 1);
  assertEquals(exported.rankings.length, 1);
  assertEquals(exported.gateDecisions.length, 1);

  assertEquals(await deleteAllLearningData(db, DID), 4);
  const after = await exportLearningData(db, DID);
  assertEquals(after.preferences?.summary, "");
  assertEquals(after.preferences?.spaceType, "email.atmos.mailbox");
  assertEquals(after.signals, []);
  assertEquals(after.rankings, []);
  assertEquals(after.gateDecisions, []);
});
