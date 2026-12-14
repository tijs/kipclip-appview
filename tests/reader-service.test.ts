/**
 * Tests for the reader action service (PDS write -> mirror -> signal).
 */
import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";

import { assertEquals, assertRejects } from "@std/assert";
import {
  type MirrorChange,
  performReaderAction,
} from "../lib/reader/service.ts";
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
          : new Response(null, { status: 400 }),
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
      if (!this.ignoreDeletes) this.records.delete(rkey);
      return Promise.resolve(Response.json({}));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }
}

function deps(pds: FakePds, changes: MirrorChange[]) {
  return {
    db,
    session: pds,
    did: DID,
    collection: COLLECTION,
    syncMirror: (change: MirrorChange) => {
      changes.push(change);
      return Promise.resolve();
    },
    now: () => "2026-01-01T00:00:00Z",
  };
}

async function clear(): Promise<void> {
  await db.execute({
    sql: "DELETE FROM reader_signals WHERE did = ?",
    args: [DID],
  });
}

Deno.test("open records an impression without touching the PDS", async () => {
  await clear();
  const pds = new FakePds();
  pds.seed({
    subject: "https://a.test/",
    tags: ["toread"],
    $enriched: { title: "A" },
  });
  const changes: MirrorChange[] = [];
  const result = await performReaderAction(deps(pds, changes), {
    rkey: RKEY,
    action: "open",
  });
  assertEquals(result, {
    action: "open",
    bookmark: "kept",
    signalRecorded: true,
  });
  assertEquals(changes, []);
  const signals = await listSignals(db, DID);
  assertEquals(signals[0].label, "impression");
});

Deno.test("read removes the tag and syncs the mirror", async () => {
  await clear();
  const pds = new FakePds();
  pds.seed({
    subject: "https://a.test/",
    tags: ["toread", "swift"],
    $enriched: { title: "A" },
  });
  const changes: MirrorChange[] = [];
  const result = await performReaderAction(deps(pds, changes), {
    rkey: RKEY,
    action: "read",
  });
  assertEquals(result, {
    action: "read",
    bookmark: "updated",
    signalRecorded: true,
  });
  assertEquals(pds.records.get(RKEY)?.value.tags, ["swift"]);
  assertEquals(changes.length, 1);
  assertEquals(changes[0].deleted, false);
  const signals = await listSignals(db, DID);
  assertEquals(signals[0].label, "positive");
  assertEquals(signals[0].title, "A");
});

Deno.test("read of the only tag deletes the bookmark", async () => {
  await clear();
  const pds = new FakePds();
  pds.seed({ subject: "https://a.test/", tags: ["toread"] });
  const changes: MirrorChange[] = [];
  const result = await performReaderAction(deps(pds, changes), {
    rkey: RKEY,
    action: "read",
  });
  assertEquals(result.bookmark, "deleted");
  assertEquals(changes, [{ deleted: true }]);
});

Deno.test("less and skip delete the bookmark with different signals", async () => {
  await clear();
  for (
    const [action, label] of [["less", "negative"], [
      "skip",
      "neutral",
    ]] as const
  ) {
    const pds = new FakePds();
    pds.seed({ subject: "https://a.test/", tags: ["toread"] });
    const changes: MirrorChange[] = [];
    const result = await performReaderAction(deps(pds, changes), {
      rkey: RKEY,
      action,
    });
    assertEquals(result.bookmark, "deleted");
    assertEquals(changes, [{ deleted: true }]);
    assertEquals((await listSignals(db, DID))[0].label, label);
  }
});

Deno.test("a missing bookmark records nothing", async () => {
  await clear();
  const pds = new FakePds();
  const changes: MirrorChange[] = [];
  const result = await performReaderAction(deps(pds, changes), {
    rkey: RKEY,
    action: "read",
  });
  assertEquals(result, {
    action: "read",
    bookmark: "missing",
    signalRecorded: false,
  });
  assertEquals(changes, []);
  assertEquals(await listSignals(db, DID), []);
});

Deno.test("an unverified delete never syncs the mirror as deleted", async () => {
  await clear();
  const pds = new FakePds();
  pds.ignoreDeletes = true;
  pds.seed({ subject: "https://a.test/", tags: ["toread"] });
  const changes: MirrorChange[] = [];
  await assertRejects(
    () =>
      performReaderAction(deps(pds, changes), { rkey: RKEY, action: "less" }),
    ReaderActionError,
  );
  assertEquals(changes, []);
});
