import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { clearMirrorTables, db } from "./mirror-test-setup.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { saveSuggestion } from "../lib/reader/manual-save.ts";
import { READER_MODEL, readerProgress } from "../lib/reader/progress.ts";
import { saveRanking } from "../lib/reader/rankings.ts";
import { recordSignal } from "../lib/reader/store.ts";
import {
  deleteAllLearningData,
  exportLearningData,
} from "../lib/reader/learning.ts";
import { upsertBookmark, upsertPreferences } from "../mirror/upserts.ts";

const did = "did:plc:savereader001";
const url = "https://news.test/post";
const rankedAt = "2026-01-01T00:00:00.000Z";
async function fixture() {
  await clearMirrorTables();
  await deleteAllLearningData(db, did);
  await upsertPreferences({ did, cid: "preferences", readingListTag: "Later" });
  await saveRanking(db, did, {
    url,
    title: "Private headline",
    rawScore: 90,
    modelId: READER_MODEL,
    promptKey: "key",
    at: rankedAt,
  });
  const [row] = (await db.execute({
    sql:
      "INSERT INTO reader_suggestions(did,article_url,ranking_id) SELECT did,article_url,id FROM reader_rankings WHERE did=? RETURNING ranking_id",
    args: [did],
  })).rows;
  return { id: Number(row[0]), rankedAt, url, tag: "Later" };
}

Deno.test("manual save binds consent, recovers a lost response and never rates or publishes newsletter text", async () => {
  const input = await fixture();
  let creates = 0;
  let record: Record<string, unknown> | null = null;
  const session = {
    did,
    pdsUrl: "https://pds.example",
    makeRequest(method: string, _path: string, init?: RequestInit) {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body));
        creates++;
        record = body.record;
        assertEquals(Object.keys(body.record).sort(), [
          "createdAt",
          "subject",
          "tags",
        ]);
        assertEquals(body.record.tags, ["Later"]);
        return Promise.reject(Error("lost"));
      }
      return Promise.resolve(
        record
          ? Response.json({ cid: "stored", value: record })
          : Response.json({ error: "RecordNotFound" }, { status: 400 }),
      );
    },
  };
  await assertRejects(() =>
    saveSuggestion(session, { ...input, tag: "wrong" })
  );
  await assertRejects(() =>
    saveSuggestion({ ...session, did: "did:plc:other" }, input)
  );
  assertEquals(creates, 0);
  await assertRejects(() => saveSuggestion(session, input));
  assertEquals((await readerProgress(db, did)).pending, 1);
  const result = await saveSuggestion(session, input);
  assertEquals(result?.subject, url);
  assertEquals(result?.tags, ["Later"]);
  await assertRejects(() => saveSuggestion(session, input));
  assertEquals(creates, 1);
  const stats = await readerProgress(db, did);
  assertEquals([
    stats.saved,
    stats.discovered,
    stats.pending,
    stats.up,
    stats.down,
  ], [1, 1, 0, 0, 0]);
  const data = await exportLearningData(db, did);
  assertEquals(data.discoveries.length, 1);
  assertEquals(data.signals, []);
  await deleteAllLearningData(db, did);
  assertEquals((await readerProgress(db, did)).saved, 0);
});

Deno.test("manual save reuses a matching bookmark with other tags", async () => {
  const input = await fixture();
  const uri = "at://" + did + "/community.lexicon.bookmarks.bookmark/original";
  await upsertBookmark({
    uri,
    did,
    cid: "old",
    rkey: "original",
    subject: url,
    createdAt: rankedAt,
    tags: ["Keep"],
    enrichedTitle: "Public title",
  });
  let value = { subject: url, createdAt: rankedAt, tags: ["Keep"] };
  const session = {
    did,
    pdsUrl: "https://pds.example",
    makeRequest(method: string, path: string, init?: RequestInit) {
      if (method === "POST") {
        assertEquals(path.endsWith("putRecord"), true);
        const body = JSON.parse(String(init?.body));
        assertEquals(body.swapRecord, "old");
        value = body.record;
      }
      return Promise.resolve(
        Response.json({ cid: value.tags.length === 1 ? "old" : "new", value }),
      );
    },
  };
  const saved = await saveSuggestion(session, input);
  assertEquals([saved?.uri, saved?.tags, saved?.title], [
    uri,
    ["Keep", "Later"],
    "Public title",
  ]);
});

Deno.test("paired quality compares first votes only, excludes old reads, neutral actions, other models and accounts", async () => {
  await deleteAllLearningData(db, did);
  const sample = {
    action: "read" as const,
    modelVersion: READER_MODEL,
    score: 90,
    baselineScore: 0.1,
  };
  await recordSignal(db, did, { url, ...sample });
  await recordSignal(db, did, { url, ...sample, rating: "up" });
  assertEquals((await readerProgress(db, did)).model, null);
  await recordSignal(db, did, { url, ...sample, rating: "down" });
  await recordSignal(db, did, {
    url: url + "2",
    ...sample,
    rating: "down",
    score: 20,
    baselineScore: 0.8,
  });
  await recordSignal(db, did, {
    url: url + "3",
    ...sample,
    modelVersion: "old",
    rating: "up",
  });
  await recordSignal(db, did, {
    url: url + "4",
    ...sample,
    baselineScore: null,
    rating: "down",
  });
  await recordSignal(db, "did:plc:other", { url, ...sample, rating: "up" });
  const stats = await readerProgress(db, did);
  assertEquals([
    stats.up,
    stats.down,
    stats.paired,
    stats.model,
    stats.baseline,
  ], [2, 2, 2, 1, 0]);
});
