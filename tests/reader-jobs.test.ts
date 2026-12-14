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
  MAX_ATTEMPTS,
  processReaderJobs,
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

const T0 = "2026-01-01T00:00:00.000Z";

Deno.test("enqueue deduplicates active jobs", async () => {
  await clear();
  const input = {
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
  const other = await enqueueReaderAction(db, { ...input, action: "less" }, {
    now: T0,
  });
  assertEquals(other === first, false);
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
          input as Parameters<typeof enqueueReaderAction>[1],
        ),
      TypeError,
    );
  }
});

Deno.test("jobs are claimed oldest first and only when available", async () => {
  await clear();
  const a = await enqueueReaderAction(db, {
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  const b = await enqueueReaderAction(db, {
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
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "skip",
  }, { now: T0 });
  await claimReaderJob(db, { now: T0 });
  await completeReaderJob(db, id, { now: T0 });
  assertEquals(await claimReaderJob(db, { now: T0 }), null);
});

Deno.test("failed jobs back off and eventually stay failed", async () => {
  await clear();
  const id = await enqueueReaderAction(db, {
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "less",
  }, { now: T0 });
  await claimReaderJob(db, { now: T0 });
  assertEquals(
    await failReaderJob(db, id, "unavailable", { now: T0 }),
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
    status = await failReaderJob(db, job.id, "unavailable", { now: at });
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

Deno.test("processing drains the queue and isolates failures", async () => {
  await clear();
  await enqueueReaderAction(db, {
    did: DID,
    rkey: "a",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  await enqueueReaderAction(db, {
    did: DID,
    rkey: "b",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  await enqueueReaderAction(db, {
    did: DID,
    rkey: "c",
    collection: COLLECTION,
    action: "read",
  }, { now: T0 });
  const seen: string[] = [];
  const result = await processReaderJobs(db, {
    now: () => T0,
    limit: 5,
    run: (job) => {
      if (job.rkey === "b") {
        return Promise.reject(
          Object.assign(new Error("private"), { code: "unavailable" }),
        );
      }
      seen.push(job.rkey);
      return Promise.resolve();
    },
  });
  assertEquals(seen, ["a", "c"]);
  assertEquals(result, { done: 2, failed: 0 });
  const pending = await db.execute({
    sql: "SELECT status FROM reader_action_jobs WHERE did = ? ORDER BY rkey",
    args: [DID],
  });
  assertEquals(pending.rows.map((row) => row[0]), ["done", "pending", "done"]);
});
