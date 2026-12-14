/**
 * Tests for the durable reader action queue.
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { assertEquals, assertRejects } from "@std/assert";
import {
  claimReaderJob,
  completeReaderJob,
  enqueueReaderAction,
  failReaderJob,
  getReaderJob,
  MAX_ATTEMPTS,
  recoverStaleReaderJobs,
} from "../lib/reader/jobs.ts";

const DID = "did:plc:readerjobs0000000000001";
const COLLECTION = "community.lexicon.bookmarks.bookmark";

async function clear(): Promise<void> {
  await db.execute({
    sql: "DELETE FROM reader_action_jobs WHERE did = ?",
    args: [DID],
  });
}

const snapshot = {
  cid: "rev",
  url: "https://a.test/",
  tags: ["toread"],
  tag: "toread",
  title: "A",
  score: null,
  modelVersion: null,
  rankedAt: null,
};
const T0 = "2026-01-01T00:00:00.000Z";

Deno.test("enqueue deduplicates active jobs", async () => {
  await clear();
  const input = {
    snapshot,
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "read" as const,
  };
  const first = await enqueueReaderAction(db, input, { now: T0 });
  assertEquals(await enqueueReaderAction(db, input, { now: T0 }), first);
  const running = await claimReaderJob(db, { now: T0 });
  assertEquals(running?.id, first);
  // Still active while running.
  assertEquals(await enqueueReaderAction(db, input, { now: T0 }), first);
  await assertRejects(() =>
    enqueueReaderAction(db, { ...input, action: "less" }, { now: T0 })
  );
  await assertRejects(() =>
    enqueueReaderAction(db, {
      ...input,
      snapshot: { ...snapshot, cid: "different" },
    }, { now: T0 })
  );
});

Deno.test("invalid jobs are rejected", async () => {
  for (
    const input of [
      { did: "not-a-did", rkey: "a", collection: COLLECTION, action: "read" },
      { did: DID, rkey: "bad key", collection: COLLECTION, action: "read" },
      { did: DID, rkey: "a", collection: "--flag", action: "read" },
      { did: DID, rkey: "a", collection: COLLECTION, action: "open" },
    ] as const
  ) {
    await assertRejects(
      () =>
        enqueueReaderAction(
          db,
          { ...input, snapshot } as Parameters<typeof enqueueReaderAction>[1],
        ),
      TypeError,
    );
  }
});

Deno.test("jobs are claimed oldest first and only when available", async () => {
  await clear();
  const a = await enqueueReaderAction(db, {
    snapshot,
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  const b = await enqueueReaderAction(db, {
    snapshot,
    did: DID,
    rkey: "b",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  const first = await claimReaderJob(db, { now: T0 });
  assertEquals(first?.id, a);
  assertEquals(first?.attempts, 1);
  const second = await claimReaderJob(db, { now: T0 });
  assertEquals(second?.id, b);
  assertEquals(await claimReaderJob(db, { now: T0 }), null);
});

Deno.test("completed jobs are not claimed again", async () => {
  await clear();
  const id = await enqueueReaderAction(db, {
    snapshot,
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "skip",
  }, { now: T0 });
  const job = await claimReaderJob(db, { now: T0 });
  assertEquals(job?.id, id);
  await completeReaderJob(db, job!, {
    version: 2,
    success: true,
    action: "skip",
    bookmark: "deleted",
    signalRecorded: true,
  }, { now: T0 });
  assertEquals(await claimReaderJob(db, { now: T0 }), null);
});

Deno.test("failed jobs back off and eventually stay failed", async () => {
  await clear();
  const id = await enqueueReaderAction(db, {
    snapshot,
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "less",
  }, { now: T0 });
  const initial = await claimReaderJob(db, { now: T0 });
  assertEquals(
    await failReaderJob(db, initial!, "unavailable", { now: T0 }),
    "pending",
  );
  // Not available yet.
  assertEquals(await claimReaderJob(db, { now: T0 }), null);

  let now = Date.parse(T0);
  let status = "pending";
  while (status === "pending") {
    now += 10 * 60_000;
    const at = new Date(now).toISOString();
    const job = await claimReaderJob(db, { now: at });
    if (!job) continue;
    status = await failReaderJob(db, job, "unavailable", { now: at });
  }
  assertEquals(status, "failed");
  const attempts = await db.execute({
    sql: "SELECT attempts FROM reader_action_jobs WHERE id = ?",
    args: [id],
  });
  assertEquals(Number(attempts.rows[0][0]), MAX_ATTEMPTS);
});

Deno.test("stale running jobs are recovered", async () => {
  await clear();
  await enqueueReaderAction(db, {
    snapshot,
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  await claimReaderJob(db, { now: T0 });
  const later = new Date(Date.parse(T0) + 10 * 60_000).toISOString();
  assertEquals(await recoverStaleReaderJobs(db, { now: later }), 1);
  const recovered = await claimReaderJob(db, { now: later });
  assertEquals(recovered?.attempts, 2);
});

Deno.test("late owner cannot fail or settle a reclaimed job", async () => {
  await clear();
  const id = await enqueueReaderAction(db, {
    snapshot,
    did: DID,
    collection: COLLECTION,
    rkey: "a",
    action: "skip",
  }, { now: T0 });
  const job = (await claimReaderJob(db, { now: T0 }))!;
  const now = "2026-01-02T00:00:00.000Z";
  await recoverStaleReaderJobs(db, { now });
  const next = await claimReaderJob(db, { now });
  await failReaderJob(db, job, "conflict", { now });
  await assertRejects(() =>
    completeReaderJob(db, job, {
      version: 2,
      action: "skip",
      bookmark: "deleted",
      success: true,
      signalRecorded: true,
    }, { now })
  );
  assertEquals(await getReaderJob(db, id), next);
});
