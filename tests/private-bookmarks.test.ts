import "./test-setup.ts";
import { getHost } from "../runtime/host.ts";
import { publicAddress } from "../runtime/page-head.mjs";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { l } from "@atproto/lex";
import { App } from "../lib/http-app.ts";
import { getBaseUrl, initOAuth } from "../lib/oauth-config.ts";
import { privateClient, privateScope } from "../lib/private-bookmarks/auth.ts";
import {
  PersonalLibrary,
  PrivateError,
} from "../lib/private-bookmarks/store.ts";
import { setTestSessionProvider } from "../lib/session.ts";
import { registerPrivateBookmarks } from "../routes/api/private-bookmarks.ts";
import { registerOAuthRoutes } from "../routes/oauth.ts";
import { BASE_OAUTH_SCOPES } from "../lib/oauth-scopes.ts";
import { db, initializeTables } from "../lib/db.ts";
import {
  allowPublicSave,
  bookmarkDefault,
} from "../lib/private-bookmarks/defaults.ts";
import { registerBookmarkRoutes } from "../routes/api/bookmarks.ts";
import { registerImportRoutes } from "../routes/api/import.ts";

const did = "did:plc:privatepilot";
const space = "at:space/" + did + "/com.kipclip.bookmarks/personal";
const fields = {
  subject: "https://private.invalid/secret",
  tags: ["旅", "art"],
  title: "Chosen title",
  note: "Only me",
};

function fixture(pageSize = 1) {
  let records: any[] = [];
  const rows = new Map<string, any>();
  let version = 0;
  let policy = "";
  const calls: string[] = [];
  return {
    did,
    pdsUrl: "https://pds.invalid",
    calls,
    rows,
    setPolicy(value: string) {
      policy = value;
    },
    makeRequest(method: string, address: string, init?: RequestInit) {
      const url = new URL(address);
      assertEquals(url.origin, "https://pds.invalid");
      assert(url.pathname.startsWith("/xrpc/com.atproto.space."));
      const name = url.pathname.split(".").pop()!;
      calls.push(name);
      const data = method === "GET"
        ? Object.fromEntries(url.searchParams)
        : JSON.parse(String(init.body));
      const answer = (result: unknown, status = 200) =>
        Promise.resolve(Response.json(result, { status }));
      if (name === "createSpace") {
        assertEquals(data, {
          spaceType: "com.kipclip.bookmarks",
          skey: "personal",
          policy: { $type: "com.atproto.personalspace.policy" },
        });
        policy = data.policy.$type;
        return answer({ space });
      }
      assertEquals(data.space, space);
      if (name === "getSpace") {
        return policy
          ? answer({ space, policy: { $type: policy } })
          : answer({ error: "SpaceNotFound" }, 400);
      }
      assertEquals(data.repo, did);
      if (name === "listRecords") {
        const page = Number(data.cursor ?? 0);
        if (!page) records = [...rows.values()].reverse();
        return answer({
          records: records.slice(page, page + pageSize),
          cursor: page + pageSize < records.length
            ? String(page + pageSize)
            : undefined,
        });
      }
      if (name === "getRecord") {
        const key = data.collection + "/" + data.rkey;
        const row = rows.get(key);
        return row
          ? answer({ ...row, uri: space + "/" + did + "/" + key })
          : answer({ error: "RecordNotFound" }, 400);
      }
      assertEquals(name, "applyWrites");
      for (const op of data.writes) {
        const { collection, rkey, value } = op;
        const key = collection + "/" + rkey;
        if (op.$type.endsWith("#delete")) rows.delete(key);
        else {
          assertEquals(
            op.$type,
            "com.atproto.space.applyWrites#" +
              (rows.has(key) ? "update" : "create"),
          );
          rows.set(key, { collection, rkey, value, cid: String(++version) });
        }
      }
      return answer({});
    },
  };
}

Deno.test("Test Lab routes isolate consent, owner reads, atomic writes and read-only recovery", async () => {
  initOAuth(new URL("https://kipclip.test"));
  const origin = getBaseUrl();
  await initializeTables();
  const handler = registerPrivateBookmarks(registerOAuthRoutes(new App()))
    .handler();
  const call = (action: string, item?: unknown, user = did, from = origin) =>
    handler(
      new Request(origin + "/api/private-bookmarks", {
        method: "POST",
        headers: { origin: from, "content-type": "application/json" },
        body: JSON.stringify({ did: user, action, item }),
      }),
    );
  const client = privateClient();
  const original = {
    authorize: client.authorize,
    callback: client.callback,
    restore: client.restore,
    signOut: client.signOut,
  };
  const owner = fixture();
  const previous = ["PRIVATE_BOOKMARK_DIDS", "PRIVATE_BOOKMARK_READ_ONLY"].map(
    (key) => [key, Deno.env.get(key)],
  );
  const fetch = globalThis.fetch;
  let unexpected = 0;
  try {
    globalThis.fetch = () => {
      unexpected++;
      throw new Error("Unexpected request");
    };
    Deno.env.delete("PRIVATE_BOOKMARK_DIDS");
    Deno.env.delete("PRIVATE_BOOKMARK_READ_ONLY");
    setTestSessionProvider(() => Promise.resolve({ session: null }));
    assertEquals((await call("list")).status, 401);
    setTestSessionProvider(() =>
      Promise.resolve({ session: { did, handle: "demo.test" } as any })
    );
    assertEquals((await call("list")).status, 404);
    assertEquals((await call("bulk", {})).status, 404);
    assertEquals((await call("setDefault", "private")).status, 404);
    Deno.env.set("PRIVATE_BOOKMARK_DIDS", did);
    assertEquals((await call("list", null, "did:plc:other")).status, 404);
    assertEquals(
      (await call("create", fields, did, "https://other.invalid")).status,
      403,
    );
    const expectDisconnected = async () => {
      const response = await call("list");
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        connected: false,
        readOnly: false,
      });
      assertEquals((await call("create", fields)).status, 403);
    };
    await expectDisconnected();
    const metadata = async (path: string) =>
      (await handler(new Request(origin + path))).json();
    assertEquals(
      (await metadata("/oauth-client-metadata.json")).scope,
      BASE_OAUTH_SCOPES,
    );
    assertEquals(
      (await metadata("/private-bookmarks-client-metadata.json")).scope,
      privateScope,
    );
    let state = "";
    client.authorize = (_handle, options) => {
      state = options!.state!;
      assertEquals(options!.scope, privateScope);
      return Promise.resolve(new URL("https://auth.invalid"));
    };
    let identity = "did:plc:wrong";
    client.callback = () =>
      Promise.resolve({
        state,
        session: {
          did: identity,
          toJSON: () => ({ did, accessToken: "fixture-secret" }),
        } as any,
      });
    const callback = () =>
      handler(
        new Request(
          origin + "/oauth/callback?iss=https%3A%2F%2Fauth.invalid&state=" +
            state,
        ),
      );
    await call("connect");
    assertEquals((await callback()).status, 403);
    identity = did;
    await call("connect");
    assertEquals((await callback()).status, 302);
    assertEquals((await callback()).status, 403);
    const stored = await db.execute({
      sql: "SELECT value FROM private_bookmark_oauth WHERE key=?",
      args: ["session:" + did],
    });
    assertEquals(stored.rows.length, 1);
    assert(!String(stored.rows[0][0]).includes("fixture-secret"));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    client.restore = async () => {
      started.resolve();
      await release.promise;
      return owner as any;
    };
    const first = call("list");
    await started.promise;
    const second = call("list");
    try {
      assertEquals((await call("create", fields)).status, 409);
    } finally {
      release.resolve();
    }
    for (const response of await Promise.all([first, second])) {
      assertEquals(response.status, 200);
      assertEquals((await response.json()).bookmarks, []);
    }
    assertEquals(owner.calls, ["getSpace"]);
    client.restore = () => Promise.resolve(owner as any);
    assertEquals(await bookmarkDefault(did), "public");
    assertEquals((await call("setDefault", "invalid")).status, 400);
    assertEquals(
      (await call("setDefault", "private", "did:plc:other")).status,
      404,
    );
    assertEquals((await call("setDefault", "private")).status, 200);
    assertEquals(await bookmarkDefault(did), "private");
    assertEquals(await bookmarkDefault("did:plc:other"), "public");
    assertEquals(
      await allowPublicSave(did, { visibility: "public", did }),
      true,
    );
    assertEquals(
      await allowPublicSave(did, {
        visibility: "public",
        did: "did:plc:other",
      }),
      false,
    );
    assertEquals(
      await allowPublicSave(did, { visibility: "private", did }),
      false,
    );
    const legacy = registerBookmarkRoutes(registerImportRoutes(new App()))
      .handler();
    for (
      const path of [
        "/api/bookmarks",
        "/api/import",
        "/api/import/example/process",
      ]
    ) {
      const response = await legacy(
        new Request(origin + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ url: fields.subject }),
        }),
      );
      assertEquals(response.status, 409);
    }
    assertEquals((await (await call("list")).json()).bookmarks, []);
    const created = await (await call("create", fields)).json();
    assertEquals(owner.rows.size, 2);
    const list = async () => {
      const res = await call("list");
      assertEquals(res.headers.get("cache-control"), "private, no-store");
      return (await res.json()).bookmarks;
    };
    const [item] = await list();
    assertEquals(created.bookmark, item);
    assert(l.string({ format: "at-uri" }).safeParse(item.uri).success);
    assertEquals(item.tags, fields.tags);
    assertEquals(item.note, fields.note);
    assertEquals(item.title, fields.title);
    const edited = await (await call("edit", { ...item, note: "updated" }))
      .json();
    assertEquals((await call("delete", item)).status, 409);
    const [updated] = await list();
    assertEquals(updated.note, "updated");
    assertEquals(edited.bookmark, updated);
    assertEquals(
      (await call("delete", {
        ...updated,
        uri: updated.uri.replace(did, "did:plc:other"),
      })).status,
      400,
    );
    Deno.env.set("PRIVATE_BOOKMARK_READ_ONLY", "1");
    assertEquals((await call("delete", updated)).status, 403);
    const bulk = {
      items: [updated],
      change: { action: "add-tags", tags: ["new"] },
    };
    assertEquals((await call("bulk", bulk)).status, 403);
    assertEquals((await call("bulk", bulk, "did:plc:other")).status, 404);
    assertEquals((await list()).length, 1);
    Deno.env.delete("PRIVATE_BOOKMARK_READ_ONLY");
    assertEquals(
      (await (await call("delete", updated)).json()).removed,
      updated.uri,
    );
    assertEquals(owner.rows.size, 0);
    client.signOut = () => Promise.resolve();
    assertEquals((await call("disconnect")).status, 200);
    client.restore = original.restore;
    await expectDisconnected();
    assertEquals(await bookmarkDefault(did), "private");
    assertEquals((await call("setDefault", "private")).status, 403);
    assertEquals((await call("setDefault", "public")).status, 200);
    assertEquals(await allowPublicSave(did, {}), true);
    assertEquals(
      (await db.execute({
        sql: "SELECT 1 FROM private_bookmark_oauth WHERE key=?",
        args: ["session:" + did],
      })).rows.length,
      0,
    );
    assertEquals(unexpected, 0);
  } finally {
    Object.assign(client, original);
    globalThis.fetch = fetch;
    setTestSessionProvider(null);
    for (const [key, value] of previous) {
      value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  }
});

Deno.test("private writes fail closed for shared policy, revocation and invalid URLs", async () => {
  const owner = fixture();
  owner.setPolicy("com.atproto.memberspace.policy");
  const library = new PersonalLibrary(owner);
  await assertRejects(() => library.list(), PrivateError);
  await assertRejects(
    () => library.mutate("create", fields as any),
    PrivateError,
  );
  await assertRejects(
    () =>
      library.mutate(
        "create",
        { ...fields, subject: "javascript:void(0)" } as any,
      ),
    PrivateError,
  );
  assertEquals(owner.calls, ["getSpace", "getSpace"]);
  owner.makeRequest = () =>
    Promise.resolve(new Response(null, { status: 403 }));
  await assertRejects(() => library.list(), PrivateError, "Reconnect");
});

Deno.test("private saves fetch text into the Space only, preserve edits and tolerate missing metadata", async () => {
  const owner = fixture();
  const lib = new PersonalLibrary(owner);
  const host = getHost();
  const original = host.pageHead;
  const requests: string[] = [];
  try {
    host.pageHead = (url) => {
      requests.push(url.href);
      if (url.pathname === "/missing") throw Error("offline");
      return Promise.resolve(
        '<title>Title &amp; more</title><meta property="og:description" content="About this page"><meta property="og:image" content="https://images.invalid/pixel">',
      );
    };
    await lib.mutate("create", { ...fields, title: "", note: "" } as any);
    const [first] = await lib.list();
    assertEquals(first.title, "Title & more");
    assertEquals(first.description, "About this page");
    assertEquals(owner.rows.size, 2);
    assert(!JSON.stringify([...owner.rows.values()]).includes("pixel"));
    await lib.mutate("edit", {
      ...first,
      title: "Updated",
      description: "My description",
    });
    const [edited] = await lib.list();
    assertEquals(edited.description, "My description");
    assertEquals(edited.title, "Updated");
    await lib.mutate("delete", edited);
    assertEquals(requests, [fields.subject]);
    await lib.mutate("create", fields as any);
    const [manual] = await lib.list();
    assertEquals(manual.title, fields.title);
    assertEquals(manual.description, "About this page");
    assertEquals(manual.note, fields.note);
    await lib.mutate("edit", {
      ...manual,
      subject: "https://private.invalid/missing",
      title: "",
    });
    const [missing] = await lib.list();
    assertEquals(missing.title, "");
    assertEquals(missing.description, undefined);
    assertEquals(missing.note, fields.note);
    assertEquals(requests, [fields.subject, fields.subject, missing.subject]);
  } finally {
    host.pageHead = original;
  }
});

Deno.test("private metadata requests skip local destinations and credentials", async () => {
  for (
    const address of [
      "127.0.0.1",
      "10.1.1.1",
      "169.254.169.254",
      "100.64.1.1",
      "172.16.0.2",
      "192.168.1.1",
      "::1",
      "0.0.0.0",
    ]
  ) {
    assertEquals(publicAddress(address), false);
  }
  assertEquals(publicAddress("93.184.216.34"), true);
  for (
    const url of [
      "https://user:pass@example.org",
      "http://[::1]/",
      "http://localhost/",
      "https://example.org:8080/",
    ]
  ) {
    assertEquals(
      await getHost().pageHead(new URL(url), new AbortController().signal),
      undefined,
    );
  }
});

Deno.test("reader saves privately with both flags, recovers lost writes and preserves existing private annotations", async () => {
  const { registerComailRoutes } = await import("../routes/api/comail.ts");
  const { saveRanking } = await import("../lib/reader/rankings.ts");
  const { readerProgress } = await import("../lib/reader/progress.ts");
  await initializeTables();
  initOAuth(new URL("https://kipclip.test"));
  const origin = getBaseUrl();
  const handler = registerComailRoutes(new App()).handler();
  const owner = fixture();
  const client = privateClient();
  const restore = client.restore;
  const env = [
    "PRIVATE_BOOKMARK_DIDS",
    "PRIVATE_BOOKMARK_READ_ONLY",
    "COMAIL_READER_DIDS",
    "COMAIL_SPACE_TYPE",
  ].map((k) => [k, Deno.env.get(k)] as const);
  const rankedAt = "2026-12-30T12:00:00.000Z";
  const tag = "toread";
  const seed = async (url: string) => {
    await saveRanking(db, did, {
      url,
      title: "Newsletter-only title",
      modelId: "m",
      rawScore: 90,
      promptKey: "key",
      at: rankedAt,
    });
    const [row] = (await db.execute({
      sql:
        "INSERT INTO reader_suggestions(did,article_url,ranking_id) SELECT did,article_url,id FROM reader_rankings WHERE did=? AND article_url=? RETURNING ranking_id",
      args: [did, url],
    })).rows;
    return {
      did,
      id: Number(row[0]),
      rankedAt,
      url,
      tag,
      visibility: "private",
      confirmPublic: false,
    };
  };
  const save = (body: unknown) =>
    handler(
      new Request(origin + "/api/reader/suggestions/save", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  try {
    Deno.env.set("COMAIL_SPACE_TYPE", "email.atmos.mailbox");
    Deno.env.set("COMAIL_READER_DIDS", did);
    Deno.env.delete("PRIVATE_BOOKMARK_DIDS");
    Deno.env.delete("PRIVATE_BOOKMARK_READ_ONLY");
    setTestSessionProvider(() =>
      Promise.resolve({ session: { did, handle: "demo.test" } as any })
    );
    const first = await seed("https://news.test/new");
    assertEquals((await save(first)).status, 403);
    Deno.env.set("PRIVATE_BOOKMARK_DIDS", did);
    Deno.env.set("PRIVATE_BOOKMARK_READ_ONLY", "1");
    assertEquals((await save(first)).status, 403);
    Deno.env.delete("PRIVATE_BOOKMARK_READ_ONLY");
    assertEquals((await save({ ...first, confirmPublic: true })).status, 400);
    assertEquals((await save({ ...first, did: "did:plc:other" })).status, 400);
    client.restore = () => Promise.resolve(owner as any);
    assertEquals((await save({ ...first, tag: "wrong" })).status, 409);
    assertEquals((await save({ ...first, rankedAt: "changed" })).status, 409);
    assertEquals(owner.calls, []);
    const original = owner.makeRequest;
    owner.makeRequest = (...args) => {
      const response = original(...args);
      if (args[1].includes("applyWrites")) throw Error("lost response");
      return response;
    };
    assertEquals((await save(first)).status, 503);
    assertEquals((await readerProgress(db, did)).pending, 1);
    owner.makeRequest = original;
    const retry = await save(first);
    assertEquals(await retry.json(), { saved: true, visibility: "private" });
    assertEquals((await save(first)).status, 409);
    const library = new PersonalLibrary(owner);
    const rows = await library.list();
    assertEquals(rows.length, 1);
    assertEquals(rows[0].tags, [tag]);
    assertEquals(rows[0].title, "");
    const { publishArticle } = await import("../lib/reader/publication.ts");
    await publishArticle(
      db,
      {
        did,
        pdsUrl: owner.pdsUrl,
        makeRequest() {
          throw Error("unexpected public request");
        },
      },
      "community.lexicon.bookmarks.bookmark",
      first.url,
      tag,
      new Set([first.url]),
      () => Promise.resolve(),
    );
    const second = await seed(fields.subject);
    await library.mutate("create", fields);
    assertEquals((await save(second)).status, 200);
    const all = await library.list();
    assertEquals(all.length, 2);
    const existing = all.find((r) => r.subject === fields.subject)!;
    assertEquals(existing.tags, [...fields.tags, tag]);
    assertEquals(existing.title, fields.title);
    assertEquals(existing.note, fields.note);
    const progress = await readerProgress(db, did);
    assertEquals(
      [progress.saved, progress.pending, progress.up, progress.down],
      [2, 0, 0, 0],
    );
    assertEquals(
      (await db.execute({
        sql: "SELECT uri FROM bookmarks WHERE did=?",
        args: [did],
      })).rows,
      [],
    );
  } finally {
    client.restore = restore;
    setTestSessionProvider(null);
    for (const [key, value] of env) {
      value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  }
});

Deno.test("private import binds destination, encrypts chunks, resumes after a lost response and skips duplicates", async () => {
  const { _addTestAutoSupporter } = await import("../lib/atprotofans.ts");
  _addTestAutoSupporter(did);
  await initializeTables();
  initOAuth(new URL("https://kipclip.test"));
  const origin = getBaseUrl();
  const handler = registerImportRoutes(new App()).handler();
  const owner = fixture(100);
  const client = privateClient();
  const original = client.restore;
  const env = ["PRIVATE_BOOKMARK_DIDS", "PRIVATE_BOOKMARK_READ_ONLY"].map((k) =>
    [k, Deno.env.get(k)] as const
  );
  let publicCalls = 0;
  const session = {
    did,
    handle: "demo.test",
    makeRequest() {
      publicCalls++;
      throw Error("unexpected public call");
    },
  };
  const headers = {
    origin,
    "X-Kipclip-Visibility": "private",
    "X-Kipclip-Did": did,
  };
  const time = "2024-01-01T12:00:00.000Z";
  const links = Array.from(
    { length: 5000 },
    (_, i) => ({
      href: "https://news.test/story/" + i,
      description: "Private title " + i,
      extended: "Private description",
      tags: "art ART Secret",
      time,
    }),
  );
  const prepare = (extra = {}) => {
    const data = new FormData();
    data.append(
      "file",
      new File([
        JSON.stringify([...links, {
          href: links[0].href + "?utm_source=reader",
        }, { href: fields.subject }]),
      ], "pinboard.json"),
    );
    return handler(
      new Request(origin + "/api/private-import", {
        method: "POST",
        headers: { ...headers, ...extra },
        body: data,
      }),
    );
  };
  try {
    Deno.env.delete("PRIVATE_BOOKMARK_READ_ONLY");
    Deno.env.delete("PRIVATE_BOOKMARK_DIDS");
    setTestSessionProvider(() => Promise.resolve({ session: session as any }));
    assertEquals((await prepare()).status, 403);
    Deno.env.set("PRIVATE_BOOKMARK_DIDS", did);
    client.restore = () => Promise.resolve(owner as any);
    const library = new PersonalLibrary(owner);
    await library.mutate("create", fields);
    assertEquals(
      (await prepare({ "X-Kipclip-Did": "did:plc:other" })).status,
      403,
    );
    assertEquals(
      (await prepare({ origin: "https://other.invalid" })).status,
      403,
    );
    links[5].time = "not a date";
    assertEquals((await prepare()).status, 400);
    assertEquals((await library.list()).length, 1);
    links[5].time = time;
    for (const entry of links.slice(1, 5)) entry.extended = "旅".repeat(10000);
    const job = await (await prepare()).json();
    assertEquals([job.total, job.toImport, job.skipped, job.totalChunks], [
      5002,
      5000,
      2,
      100,
    ]);
    const stored = async () =>
      (await db.execute({
        sql:
          "SELECT j.tags,c.bookmarks FROM import_jobs j JOIN import_chunks c ON j.id=c.job_id WHERE j.id=? ORDER BY chunk_index",
        args: [job.jobId],
      })).rows;
    const pending = await stored();
    assertEquals(pending[0][0], "[]");
    assert(!/Private title|news.test|Secret/.test(JSON.stringify(pending)));
    const process = (extra = {}) =>
      handler(
        new Request(origin + "/api/import/" + job.jobId + "/process", {
          method: "POST",
          headers: { ...headers, ...extra },
        }),
      );
    assertEquals(
      (await process({ "X-Kipclip-Visibility": "public" })).status,
      403,
    );
    let writes = 0;
    const send = owner.makeRequest;
    owner.makeRequest = (...args) => {
      const response = send(...args);
      if (args[1].includes("applyWrites") && ++writes === 2) {
        throw Error("lost");
      }
      return response;
    };
    assertEquals((await process()).status, 503);
    owner.makeRequest = send;
    assertEquals((await library.list()).length, 11);
    assertEquals((await stored())[0][1], pending[0][1]);
    assertEquals((await (await process()).json()).totalImported, 50);
    Deno.env.set("PRIVATE_BOOKMARK_READ_ONLY", "1");
    assertEquals((await process()).status, 403);
    Deno.env.delete("PRIVATE_BOOKMARK_READ_ONLY");
    client.restore = () => Promise.resolve(null as any);
    assertEquals((await process()).status, 403);
    client.restore = () => Promise.resolve(owner as any);
    for (let i = 2; i < job.totalChunks; i++) {
      const progress = await (await process()).json();
      assertEquals(progress.totalImported, i * 50);
    }
    const final = await (await process()).json();
    assertEquals(
      owner.calls.filter((name) => name === "applyWrites").length,
      1001,
    );
    // One uncertain batch after the lost response and one after reconnect.
    assertEquals(owner.calls.filter((name) => name === "getRecord").length, 20);
    assertEquals(final.result, {
      total: 5002,
      imported: 5000,
      skipped: 2,
      failed: 0,
      format: "pinboard",
    });
    assertEquals((await stored()).map((r) => r[1]), Array(100).fill("[]"));
    assertEquals((await (await process()).json()).result, final.result);
    const rows = await library.list();
    assertEquals(rows.length, 5001);
    const entry = rows.find((b) => b.subject === links[0].href)!;
    assertEquals(entry.title, links[0].description);
    assertEquals(entry.createdAt, time);
    assertEquals(entry.description, "Private description");
    assertEquals(entry.tags, ["art", "Secret"]);
    assertEquals((await (await prepare()).json()).result.skipped, 5002);
    const exported = await registerBookmarkRoutes(new App()).handler()(
      new Request(origin + "/api/bookmarks/export", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ did, scope: "private", format: "json" }),
      }),
    );
    assertEquals((await exported.json()).length, 5001);
    assertEquals(publicCalls, 0);
  } finally {
    client.restore = original;
    setTestSessionProvider(null);
    for (const [k, v] of env) {
      v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  }
});

Deno.test("private reads reject broken pagination after receiving valid records", async () => {
  const owner = fixture();
  owner.setPolicy("com.atproto.personalspace.policy");
  const send = owner.makeRequest;
  for (
    const badPage of [
      { records: [], cursor: "next" },
      { records: [{ collection: "other" }], cursor: "same" },
      { records: [], cursor: 0 },
    ]
  ) {
    owner.makeRequest = (...args) => {
      if (!args[1].includes("listRecords")) return send(...args);
      return Promise.resolve(
        Response.json(
          new URL(args[1]).searchParams.has("cursor") ? badPage : {
            records: [{
              collection: "community.lexicon.bookmarks.bookmark",
              rkey: "3222222222222",
              cid: "a",
              value: { ...fields, createdAt: "2026-01-01T00:00:00Z" },
            }],
            cursor: "same",
          },
        ),
      );
    };
    await assertRejects(
      () => new PersonalLibrary(owner).list(),
      PrivateError,
      "Incomplete",
    );
  }
});

Deno.test("private bulk updates preserve sidecars, skip stale records and delete pairs atomically", async () => {
  const owner = fixture(100);
  const lib = new PersonalLibrary(owner);
  const host = getHost();
  const original = host.pageHead;
  try {
    host.pageHead = () => Promise.resolve("");
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 2));
      await lib.mutate("create", { ...fields, subject: fields.subject + i });
    }
    const items = await lib.list();
    const bad = { ...items[1], cid: "stale" };
    const start = owner.calls.length;
    await assertRejects(
      () =>
        lib.bulk([items[0], {
          ...items[1],
          uri: items[1].uri.replace(did, "did:plc:other"),
        }], { action: "delete" }),
      PrivateError,
    );
    assertEquals(owner.calls.length, start);
    const result = await lib.bulk([items[0], bad], {
      action: "add-tags",
      tags: ["ART", "New", "new"],
    });
    assertEquals(result.stale, true);
    assertEquals(result.updated.map((row) => row.tags), [["旅", "art", "New"]]);
    const rows = await lib.list();
    assertEquals(
      rows.map((row) => row.annotationCid),
      items.map((row) => row.annotationCid),
    );
    assertEquals(rows.map((row) => row.note), [fields.note, fields.note]);
    const renamed = await lib.bulk(rows, {
      action: "rename",
      from: "Art",
      to: "ART",
    });
    assertEquals(renamed.updated.map((row) => row.tags), [
      ["旅", "ART", "New"],
      ["旅", "ART"],
    ]);
    const removed = await lib.bulk(await lib.list(), {
      action: "remove-tags",
      tags: ["art"],
    });
    assertEquals(removed.updated.map((row) => row.tags), [["旅", "New"], [
      "旅",
    ]]);
    const [a, b] = await lib.list();
    const deleted = await lib.bulk([a, { ...b, annotationCid: "old" }], {
      action: "delete",
    });
    assertEquals(deleted.removed, [a.uri]);
    assertEquals(owner.rows.size, 2);
    assertEquals(await lib.list(), [b]);
  } finally {
    host.pageHead = original;
  }
});

Deno.test("pilot exports keep equal keys and URLs separate, require ownership and fail closed", async () => {
  initOAuth(new URL("https://kipclip.test"));
  const origin = getBaseUrl();
  const handler = registerBookmarkRoutes(new App()).handler();
  const owner = fixture();
  const client = privateClient();
  const restore = client.restore;
  const env = ["PRIVATE_BOOKMARK_DIDS", "PRIVATE_BOOKMARK_READ_ONLY"].map((k) =>
    [k, Deno.env.get(k)] as const
  );
  const collection = "community.lexicon.bookmarks.bookmark";
  const key = "3222222222222";
  const createdAt = "2027-01-01T00:00:00.000Z";
  const uri = `at://${did}/${collection}/${key}`;
  owner.setPolicy("com.atproto.personalspace.policy");
  owner.rows.set("link", {
    collection,
    rkey: key,
    cid: "private",
    value: { subject: fields.subject, createdAt, tags: ["Hidden"] },
  });
  owner.rows.set("note", {
    collection: "com.kipclip.annotation",
    rkey: key,
    cid: "note",
    value: {
      subject: `${space}/${did}/${collection}/${key}`,
      title: "Private <script>",
      note: "Only me",
      description: "Hidden description",
    },
  });
  let publicCalls = 0, fail = false;
  const session = {
    did,
    pdsUrl: "https://pds.invalid",
    makeRequest(_method: string, address: string) {
      publicCalls++;
      const link =
        new URL(address).searchParams.get("collection") === collection;
      if (fail && !link) {
        return Promise.resolve(
          new Response(null, { status: 503 }),
        );
      }
      return Promise.resolve(Response.json({
        records: link
          ? [{
            uri,
            cid: "public",
            value: { subject: fields.subject, createdAt, tags: ["Shared"] },
          }]
          : [{
            uri: `at://${did}/com.kipclip.annotation/${key}`,
            value: { subject: uri, title: "Shared title", note: "Public note" },
          }],
      }));
    },
  };
  const download = (
    scope = "all",
    format = "json",
    account = did,
    from = origin,
  ) =>
    handler(
      new Request(origin + "/api/bookmarks/export", {
        method: "POST",
        headers: { origin: from, "content-type": "application/json" },
        body: JSON.stringify({ did: account, scope, format }),
      }),
    );
  try {
    client.restore = () => Promise.resolve(owner as any);
    setTestSessionProvider(() => Promise.resolve({ session: null }));
    assertEquals((await download()).status, 401);
    setTestSessionProvider(() => Promise.resolve({ session: session as any }));
    Deno.env.delete("PRIVATE_BOOKMARK_DIDS");
    assertEquals((await download()).status, 403);
    Deno.env.set("PRIVATE_BOOKMARK_DIDS", did);
    Deno.env.set("PRIVATE_BOOKMARK_READ_ONLY", "1");
    assertEquals((await download("all", "json", "did:plc:other")).status, 403);
    assertEquals(
      (await download("all", "json", did, "https://other.invalid")).status,
      403,
    );
    assertEquals((await download("typo")).status, 400);
    assertEquals((await download("all", "csv")).status, 400);
    assertEquals(publicCalls, 0);
    const pub = await (await download("public")).json();
    assertEquals(pub.map((r: any) => r.note), ["Public note"]);
    assertEquals(owner.calls, []);
    const before = publicCalls;
    const priv = await (await download("private")).json();
    assertEquals(publicCalls, before);
    assertEquals(
      priv.map((r: any) => [r.visibility, r.note, r.description, r.tags]),
      [["private", "Only me", "Hidden description", ["Hidden"]]],
    );
    const combined = await download();
    assertEquals(combined.headers.get("cache-control"), "private, no-store");
    assertEquals(
      combined.headers.get("content-disposition"),
      'attachment; filename="kipclip-all-bookmarks.json"',
    );
    assertEquals(await combined.json(), [...pub, ...priv]);
    const html = await (await download("all", "html")).text();
    assert(
      html.includes("<H3>Private</H3>") && html.includes("<H3>Public</H3>"),
    );
    assert(!html.includes("<script>") && !html.includes("Only me"));
    assertEquals(html.split('HREF="').length, 3);
    const legacy = await handler(new Request(origin + "/api/bookmarks/export"));
    assert(!(await legacy.text()).includes("Hidden"));
    fail = true;
    const broken = await download();
    assertEquals(broken.status, 502);
    assertEquals(broken.headers.has("content-disposition"), false);
    fail = false;
    const send = owner.makeRequest;
    owner.makeRequest = (...args) =>
      args[1].includes("cursor=")
        ? Promise.resolve(new Response(null, { status: 503 }))
        : send(...args);
    const partial = await download();
    assertEquals(partial.status, 502);
    assertEquals(partial.headers.has("content-disposition"), false);
    assert(!(await partial.text()).includes("Shared title"));
    client.restore = () => Promise.resolve(null as any);
    assertEquals((await download()).status, 403);
    assertEquals((await download("public")).status, 200);
  } finally {
    client.restore = restore;
    setTestSessionProvider(null);
    for (const [k, v] of env) {
      v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  }
});
