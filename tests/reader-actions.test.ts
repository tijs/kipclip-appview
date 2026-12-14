/**
 * Tests for verified reader write-back against a fake PDS.
 */
import { assertEquals, assertRejects } from "@std/assert";
import {
  addBookmarkTag,
  type BookmarkRef,
  deleteBookmark,
  ReaderActionError,
  type ReaderSession,
  removeBookmarkTag,
  saveBookmark,
} from "../lib/reader/actions.ts";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const COLLECTION = "community.lexicon.bookmarks.bookmark";
const REF: BookmarkRef = { rkey: "3kabc", collection: COLLECTION };

class FakePds implements ReaderSession {
  did = DID;
  pdsUrl = "https://pds.example.com";
  calls: { method: string; path: string; body?: unknown }[] = [];
  records = new Map<string, { cid: string; value: Record<string, unknown> }>();
  ignoreDeletes = false;
  failWith: Response | null = null;
  private revision = 0;

  seed(rkey: string, value: Record<string, unknown>) {
    this.revision++;
    this.records.set(rkey, { cid: `cid-${this.revision}`, value });
  }

  makeRequest(
    method: string,
    url: string,
    init?: RequestInit,
  ): Promise<Response> {
    const parsed = new URL(url);
    const path = parsed.pathname.split(".").pop()!;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    const rkey = parsed.searchParams.get("rkey") ?? body?.rkey ?? "";
    this.calls.push({ method, path, body });
    if (this.failWith) return Promise.resolve(this.failWith);
    const record = this.records.get(rkey);
    if (path === "getRecord") {
      return Promise.resolve(
        record
          ? Response.json({ cid: record.cid, value: record.value })
          : Response.json({ error: "RecordNotFound" }, { status: 400 }),
      );
    }
    if (path === "createRecord") {
      this.revision++;
      const newRkey = body.rkey ?? "3knew";
      this.records.set(newRkey, {
        cid: `cid-${this.revision}`,
        value: body.record,
      });
      return Promise.resolve(
        Response.json({
          uri: `at://${DID}/${body.collection}/${newRkey}`,
          cid: `cid-${this.revision}`,
        }),
      );
    }
    if (path === "putRecord") {
      if (!record || record.cid !== body.swapRecord) {
        return Promise.resolve(new Response(null, { status: 400 }));
      }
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

Deno.test("removing one of several tags updates and verifies the record", async () => {
  const pds = new FakePds();
  pds.seed(REF.rkey, {
    subject: "https://a.test/",
    tags: ["toread", "swift"],
    createdAt: "x",
  });
  const result = await removeBookmarkTag(pds, REF);
  assertEquals(result, {
    status: "updated",
    record: pds.records.get(REF.rkey)!,
  });
  assertEquals(pds.records.get(REF.rkey)?.value.tags, ["swift"]);
  assertEquals(pds.calls.map((call) => call.path), [
    "getRecord",
    "putRecord",
    "getRecord",
  ]);
});

Deno.test("removing the only tag deletes the bookmark", async () => {
  const pds = new FakePds();
  pds.seed(REF.rkey, { subject: "https://a.test/", tags: ["toread"] });
  assertEquals(await removeBookmarkTag(pds, REF), { status: "deleted" });
  assertEquals(pds.records.has(REF.rkey), false);
});

Deno.test("a missing or already-untagged bookmark is not written", async () => {
  const pds = new FakePds();
  assertEquals(await removeBookmarkTag(pds, REF), { status: "missing" });
  pds.seed(REF.rkey, { tags: ["swift"] });
  assertEquals(await removeBookmarkTag(pds, REF), { status: "unchanged" });
  assertEquals(pds.calls.filter((call) => call.path !== "getRecord").length, 0);
});

Deno.test("deleting a bookmark is verified", async () => {
  const pds = new FakePds();
  pds.seed(REF.rkey, { tags: ["toread"] });
  assertEquals(await deleteBookmark(pds, REF), { status: "deleted" });
  assertEquals(await deleteBookmark(pds, REF), { status: "missing" });
});

Deno.test("an unverified write is an error, never a success", async () => {
  const pds = new FakePds();
  pds.ignoreDeletes = true;
  pds.seed(REF.rkey, { tags: ["toread"] });
  const error = await assertRejects(
    () => deleteBookmark(pds, REF),
    ReaderActionError,
  );
  assertEquals(error.code, "unavailable");
});

Deno.test("a tag that survives the write is reported as unverified", async () => {
  const pds = new FakePds();
  pds.seed(REF.rkey, { tags: ["toread", "swift"] });
  const original = pds.records.get(REF.rkey)!;
  // Simulate a PDS that accepts the write but keeps the old value.
  pds.makeRequest = (method, url, _init) => {
    const path = new URL(url).pathname.split(".").pop()!;
    pds.calls.push({ method, path });
    if (path === "getRecord") {
      return Promise.resolve(
        Response.json({ cid: original.cid, value: original.value }),
      );
    }
    return Promise.resolve(Response.json({}));
  };
  const error = await assertRejects(
    () => removeBookmarkTag(pds, REF),
    ReaderActionError,
  );
  assertEquals(error.code, "unavailable");
});

Deno.test("unauthorized writes keep their own code", async () => {
  const pds = new FakePds();
  pds.seed(REF.rkey, { tags: ["toread"] });
  pds.failWith = new Response("private server text", { status: 403 });
  const error = await assertRejects(
    () => removeBookmarkTag(pds, REF),
    ReaderActionError,
  );
  assertEquals(error.code, "unauthorized");
  assertEquals(error.message.includes("private"), false);
});

Deno.test("invalid identifiers are rejected before any request", async () => {
  const pds = new FakePds();
  await assertRejects(
    () => removeBookmarkTag(pds, { rkey: "bad key", collection: COLLECTION }),
    ReaderActionError,
  );
  await assertRejects(
    () => removeBookmarkTag(pds, { rkey: "3kabc", collection: "--flag" }),
    ReaderActionError,
  );
  assertEquals(pds.calls.length, 0);
});

Deno.test("saving a bookmark is verified by reading it back", async () => {
  const pds = new FakePds();
  const saved = await saveBookmark(pds, COLLECTION, {
    subject: "https://a.test/article",
    tags: ["toread", "toread", " "],
    createdAt: "2026-01-01T00:00:00Z",
  });
  assertEquals(saved.status, "created");
  assertEquals(saved.rkey, "3knew");
  assertEquals(pds.records.get("3knew")?.value.tags, ["toread"]);
  assertEquals(pds.calls.map((call) => call.path), [
    "createRecord",
    "getRecord",
  ]);
});

Deno.test("a save that cannot be read back is an error", async () => {
  const pds = new FakePds();
  const original = pds.makeRequest.bind(pds);
  pds.makeRequest = (method, url, _init) => {
    const path = new URL(url).pathname.split(".").pop()!;
    if (path === "getRecord") {
      return Promise.resolve(new Response(null, { status: 400 }));
    }
    return original(method, url, _init);
  };
  const error = await assertRejects(
    () =>
      saveBookmark(pds, COLLECTION, {
        subject: "https://a.test/article",
        tags: ["toread"],
      }),
    ReaderActionError,
  );
  assertEquals(error.code, "unavailable");
});

Deno.test("adding a tag to an existing bookmark updates and verifies it", async () => {
  const pds = new FakePds();
  pds.seed(REF.rkey, { subject: "https://a.test/", tags: ["swift"] });
  assertEquals(await addBookmarkTag(pds, REF, "toread"), { status: "updated" });
  assertEquals(pds.records.get(REF.rkey)?.value.tags, ["swift", "toread"]);
  assertEquals(await addBookmarkTag(pds, REF, "toread"), {
    status: "unchanged",
  });
});

Deno.test("unknown 400 and 404 failures never prove absence", async () => {
  const pds = new FakePds();
  for (const status of [400, 404]) {
    pds.failWith = Response.json({ error: "InvalidRequest" }, { status });
    await assertRejects(() => deleteBookmark(pds, REF), ReaderActionError);
    pds.failWith = Response.json({ error: "RecordNotFound" }, { status });
    assertEquals(await deleteBookmark(pds, REF), { status: "missing" });
  }
});

Deno.test("save uses the supplied durable record key", async () => {
  const pds = new FakePds();
  const saved = await saveBookmark(pds, COLLECTION, {
    subject: "https://a.test/",
    tags: ["Later"],
    rkey: "stable",
  });
  assertEquals(saved.rkey, "stable");
});
