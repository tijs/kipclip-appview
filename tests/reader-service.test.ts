/**
 * Tests for the reader action service (PDS write -> mirror -> signal).
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { clearMirrorTables, db } from "./mirror-test-setup.ts";

import { assertEquals, assertRejects } from "@std/assert";
import {
  dispatchReaderJob,
  readerDispatchTick,
  readerJobResponse,
  submitReaderAction,
} from "../lib/reader/dispatcher.ts";
import { getReaderJob, MAX_ATTEMPTS } from "../lib/reader/jobs.ts";
import { upsertBookmark, upsertPreferences } from "../mirror/upserts.ts";
import { getBookmark } from "../mirror/queries.ts";
import { saveRanking } from "../lib/reader/rankings.ts";
import { deleteAllLearningData } from "../lib/reader/learning.ts";
import {
  ReaderActionError,
  type ReaderSession,
} from "../lib/reader/actions.ts";
import { listSignals } from "../lib/reader/store.ts";

const DID = "did:plc:readerservice000000001";
const COLLECTION = "community.lexicon.bookmarks.bookmark";
const RKEY = "3kabc";

class FakePds implements ReaderSession {
  did = DID;
  pdsUrl = "https://pds.example.com";
  records = new Map<string, { cid: string; value: Record<string, unknown> }>();
  ignoreDeletes = false;
  deletes = 0;
  onDelete?: () => void;
  private revision = 0;

  seed(value: Record<string, unknown>) {
    this.revision++;
    this.records.set(RKEY, { cid: `cid-${this.revision}`, value });
  }

  makeRequest(
    _method: string,
    url: string,
    init?: RequestInit,
  ): Promise<Response> {
    const parsed = new URL(url);
    const path = parsed.pathname.split(".").pop()!;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    const rkey = parsed.searchParams.get("rkey") ?? body?.rkey ?? RKEY;
    const record = this.records.get(rkey);
    if (path === "getRecord") {
      return Promise.resolve(
        record
          ? Response.json({ cid: record.cid, value: record.value })
          : Response.json({ error: "RecordNotFound" }, { status: 400 }),
      );
    }
    if (path === "putRecord") {
      this.revision++;
      this.records.set(rkey, {
        cid: `cid-${this.revision}`,
        value: body.record,
      });
      return Promise.resolve(
        Response.json({ uri: "at://x", cid: `cid-${this.revision}` }),
      );
    }
    if (path === "deleteRecord") {
      this.deletes++;
      this.onDelete?.();
      if (body.swapRecord !== this.records.get(rkey)?.cid) {
        return Promise.resolve(
          Response.json({ error: "InvalidSwap" }, { status: 400 }),
        );
      }
      if (!this.ignoreDeletes) this.records.delete(rkey);
      return Promise.resolve(Response.json({}));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }
}

const uri = `at://${DID}/${COLLECTION}/${RKEY}`;
const rankedAt = "2026-01-01T00:00:00.000Z";
const request = { rkey: RKEY, cid: "cid-1", rankedAt, action: "read" as const };
const later = "2099-01-01T00:00:00.000Z";
async function fixture(tags = ["LaTer"]) {
  await clearMirrorTables();
  await deleteAllLearningData(db, DID);
  const pds = new FakePds();
  const value = { subject: "https://a.test/", tags, createdAt: rankedAt };
  pds.seed(value);
  await upsertBookmark({
    uri,
    did: DID,
    rkey: RKEY,
    cid: request.cid,
    ...value,
    enrichedTitle: "Enriched",
  });
  await upsertPreferences({
    did: DID,
    cid: "settings",
    readingListTag: "later",
  });
  await saveRanking(db, DID, {
    url: value.subject,
    rawScore: 85,
    modelId: "small",
    promptKey: "p",
    at: rankedAt,
  });
  return {
    pds,
    options: { enabled: () => true, sessionFor: () => Promise.resolve(pds) },
  };
}

Deno.test("open snapshots an impression without PDS writes or a job", async () => {
  const { pds } = await fixture();
  assertEquals(await submitReaderAction(DID, { ...request, action: "open" }), {
    version: 3,
    action: "open",
    success: true,
    bookmark: "kept",
    signalRecorded: true,
  });
  assertEquals(pds.deletes, 0);
  assertEquals((await listSignals(db, DID))[0].label, "impression");
});

Deno.test("concurrent read uses the served score and title, preserving other tags", async () => {
  const { options, pds } = await fixture(["LaTer", "swift"]);
  const [a, b] = await Promise.all([
    submitReaderAction(DID, request),
    submitReaderAction(DID, request),
  ]);
  assertEquals(a, b);
  const id = Number(a);
  assertEquals((await readerJobResponse("did:plc:other", id)).status, 404);
  assertEquals((await readerJobResponse(DID, id)).status, 202);
  await saveRanking(db, DID, {
    url: "https://a.test/",
    rawScore: 15,
    modelId: "small",
    promptKey: "p",
  });
  const claimed = await Promise.all([
    dispatchReaderJob(options),
    dispatchReaderJob(options),
  ]);
  assertEquals(claimed.filter(Boolean).length, 1);
  assertEquals((await readerJobResponse(DID, id)).status, 200);
  assertEquals((await getReaderJob(db, id))?.result?.bookmark, "updated");
  assertEquals(pds.records.get(RKEY)?.value.tags, ["swift"]);
  assertEquals((await getBookmark(uri))?.tags, ["swift"]);
  assertEquals((await getBookmark(uri))?.title, "Enriched");
  const signals = await listSignals(db, DID);
  assertEquals(signals.length, 1);
  assertEquals([
    signals[0].score,
    signals[0].title,
    signals[0].modelVersion,
    signals[0].label,
  ], [85, "Enriched", "small", "neutral"]);
});

Deno.test("read of the only tag, less and skip delete with distinct feedback", async () => {
  for (
    const [action, label] of [["read", "neutral"], ["less", "negative"], [
      "skip",
      "neutral",
    ]] as const
  ) {
    const { options, pds } = await fixture();
    const id = Number(await submitReaderAction(DID, { ...request, action }));
    await dispatchReaderJob(options);
    assertEquals((await getReaderJob(db, id))?.result?.bookmark, "deleted");
    assertEquals(pds.records.size, 0);
    assertEquals(await getBookmark(uri), null);
    assertEquals((await listSignals(db, DID))[0].label, label);
  }
});

Deno.test("read rating survives retries once, conflicts with changed votes and preserves other tags", async () => {
  const { options, pds } = await fixture(["later", "keep"]);
  const rated = { ...request, rating: "down" as const };
  const id = await submitReaderAction(DID, rated);
  assertEquals(await submitReaderAction(DID, rated), id);
  await assertRejects(
    () => submitReaderAction(DID, { ...rated, rating: "up" }),
    ReaderActionError,
  );
  await dispatchReaderJob(options);
  assertEquals((await listSignals(db, DID)).map((s) => [s.action, s.label]), [[
    "read",
    "negative",
  ]]);
  assertEquals(pds.records.get(RKEY)?.value.tags, ["keep"]);
  const skipped = await fixture(["later", "keep"]);
  await submitReaderAction(DID, { ...request, action: "skip" });
  await dispatchReaderJob(skipped.options);
  assertEquals(skipped.pds.records.get(RKEY)?.value.tags, ["keep"]);
});

Deno.test("unknown, stale or concurrently edited records never get deleted or labelled", async () => {
  const { pds, options } = await fixture();
  await assertRejects(
    () => submitReaderAction(DID, { ...request, cid: "other" }),
    ReaderActionError,
  );
  await assertRejects(
    () => submitReaderAction(DID, { ...request, rankedAt: later }),
    ReaderActionError,
  );
  const id = Number(await submitReaderAction(DID, request));
  pds.onDelete = () =>
    pds.seed({ subject: "https://a.test/", tags: ["LaTer", "keep"] });
  await dispatchReaderJob(options);
  assertEquals((await readerJobResponse(DID, id)).status, 409);
  assertEquals(pds.records.get(RKEY)?.value.tags, ["LaTer", "keep"]);
  assertEquals(await listSignals(db, DID), []);
  pds.records.clear();
  const second = Number(await submitReaderAction(DID, request));
  await dispatchReaderJob(options);
  assertEquals((await readerJobResponse(DID, second)).status, 409);
  assertEquals(await listSignals(db, DID), []);
});

Deno.test("post-delete mirror failure rolls back and idle retry repairs exactly once", async () => {
  const { options, pds } = await fixture();
  const id = Number(
    await submitReaderAction(DID, { ...request, action: "less" }),
  );
  await db.execute({
    sql:
      "CREATE TRIGGER reject_delete BEFORE DELETE ON bookmarks BEGIN SELECT RAISE(ABORT,'fault'); END",
    args: [],
  });
  try {
    await dispatchReaderJob(options);
  } finally {
    await db.execute({ sql: "DROP TRIGGER reject_delete", args: [] });
  }
  assertEquals(pds.records.size, 0);
  assertEquals((await readerJobResponse(DID, id)).status, 202);
  assertEquals((await getBookmark(uri))?.cid, "cid-1");
  assertEquals(await listSignals(db, DID), []);
  await readerDispatchTick({ ...options, now: later });
  await readerDispatchTick({ ...options, now: later });
  assertEquals((await readerJobResponse(DID, id)).status, 200);
  assertEquals(await getBookmark(uri), null);
  assertEquals((await listSignals(db, DID)).map((s) => s.label), ["negative"]);
  assertEquals(pds.deletes, 1);
});

Deno.test("interrupted final attempt permits reconciliation but no further writes", async () => {
  for (const applied of [true, false]) {
    const { options, pds } = await fixture();
    const id = Number(await submitReaderAction(DID, request));
    await db.execute({
      sql:
        "UPDATE reader_action_jobs SET status='running',attempts=?,write_started=1 WHERE id=?",
      args: [MAX_ATTEMPTS, id],
    });
    if (applied) pds.records.clear();
    await readerDispatchTick({ ...options, now: later });
    assertEquals(
      (await getReaderJob(db, id))?.status,
      applied ? "done" : "failed",
    );
    assertEquals(pds.deletes, 0);
  }
});

Deno.test("flag revocation blocks queued writes, erasure fences late completion", async () => {
  const { options, pds } = await fixture();
  const id = Number(await submitReaderAction(DID, request));
  await dispatchReaderJob({ ...options, enabled: () => false });
  assertEquals((await readerJobResponse(DID, id)).status, 502);
  assertEquals(pds.deletes, 0);
  const next = Number(await submitReaderAction(DID, request));
  let erased: Promise<number>;
  pds.onDelete = () => {
    erased = deleteAllLearningData(db, DID);
  };
  await dispatchReaderJob(options);
  await erased!;
  assertEquals(await getReaderJob(db, next), null);
  assertEquals(await listSignals(db, DID), []);
});

Deno.test("reader action HTTP contract gates submission, polling and terminal results", async () => {
  const { pds, options } = await fixture();
  const { App } = await import("../lib/http-app.ts");
  const { registerReaderRoutes } = await import("../routes/api/reader.ts");
  const { setTestSessionProvider } = await import("../lib/session.ts");
  const handler = registerReaderRoutes(new App()).handler();
  const post = (body: unknown) =>
    handler(
      new Request("https://kipclip.test/api/reader/actions", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );
  const poll = (id: number) =>
    handler(new Request("https://kipclip.test/api/reader/jobs/" + id));
  const env = ["COMAIL_SPACE_TYPE", "COMAIL_READER_DIDS"].map((k) =>
    [k, Deno.env.get(k)] as const
  );
  try {
    Deno.env.set("COMAIL_SPACE_TYPE", "at.comail.mail");
    Deno.env.delete("COMAIL_READER_DIDS");
    setTestSessionProvider(() => Promise.resolve({ session: pds as any }));
    assertEquals((await post(request)).status, 404);
    Deno.env.set("COMAIL_READER_DIDS", DID);
    assertEquals((await post({ ...request, cid: null })).status, 400);
    assertEquals((await post({ ...request, cid: "other" })).status, 409);
    pds.ignoreDeletes = true;
    const response = await post(request);
    assertEquals(response.status, 202);
    const body = await response.json();
    assertEquals(body.queued, true);
    assertEquals((await poll(body.jobId)).status, 202);
    Deno.env.delete("COMAIL_READER_DIDS");
    assertEquals((await poll(body.jobId)).status, 404);
    Deno.env.set("COMAIL_READER_DIDS", DID);
    pds.ignoreDeletes = false;
    await readerDispatchTick({ ...options, now: later });
    const done = await poll(body.jobId);
    assertEquals(done.status, 200);
    assertEquals((await done.json()).bookmark, "deleted");
  } finally {
    setTestSessionProvider(null);
    for (const [key, value] of env) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});

Deno.test("twenty real-shaped reader actions calibrate the served model", async () => {
  const { fitIsotonic, predictCalibrated } = await import(
    "../lib/reader/calibration.ts"
  );
  const { pds, options } = await fixture();
  for (let i = 0; i < 20; i++) {
    const subject = `https://a.test/article-${i}`;
    const value = { subject, createdAt: rankedAt, tags: ["Later"] };
    const rkey = "article" + i;
    const cid = "version" + i;
    pds.records.set(rkey, { cid, value });
    await upsertBookmark({
      did: DID,
      uri: `at://${DID}/${COLLECTION}/${rkey}`,
      rkey,
      cid,
      ...value,
      enrichedTitle: "Article " + i,
    });
    await saveRanking(db, DID, {
      url: subject,
      modelId: "small",
      promptKey: rkey,
      rawScore: i < 10 ? 10 : 90,
      at: rankedAt,
    });
    await submitReaderAction(DID, {
      cid,
      rkey,
      rankedAt,
      action: "read",
      rating: i < 10 ? "down" : "up",
    });
    await dispatchReaderJob(options);
  }
  const signals = await listSignals(db, DID);
  const samples = signals.filter((s) =>
    s.score !== null && s.modelVersion === "small" &&
    s.title.startsWith("Article ")
  ).map((s) => ({ score: s.score!, outcome: s.label === "positive" ? 1 : 0 }));
  assertEquals(samples.length, 20);
  const calibration = fitIsotonic(samples);
  assertEquals(predictCalibrated(calibration, 10), 0);
  assertEquals(predictCalibrated(calibration, 90), 1);
});
