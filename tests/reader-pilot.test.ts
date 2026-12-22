import "../runtime/deno/install.ts";
import "./test-setup.ts";
import { db } from "./mirror-test-setup.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { OAuthClient } from "@tijs/oauth-client-deno";
import { App } from "../lib/http-app.ts";
import { registerOAuthRoutes } from "../routes/oauth.ts";
import { registerComailRoutes } from "../routes/api/comail.ts";
import { registerReaderRoutes } from "../routes/api/reader.ts";
import { getBaseUrl, initOAuth } from "../lib/oauth-config.ts";
import { BASE_OAUTH_SCOPES } from "../lib/oauth-scopes.ts";
import { setTestSessionProvider } from "../lib/session.ts";
import { createMockSession } from "./test-helpers.ts";
import {
  bookmarkBatch,
  claimPilot,
  configurePilot,
  pilot,
  requireLease,
  verifiedArticle,
} from "../lib/reader/pilot.ts";
import {
  getReaderPreferences,
  latestLabels,
  recordSignal,
  setReaderPreferences,
} from "../lib/reader/store.ts";
import {
  deleteAllLearningData,
  exportLearningData,
} from "../lib/reader/learning.ts";
import { publishArticle } from "../lib/reader/publication.ts";
import { saveRanking } from "../lib/reader/rankings.ts";
import { fitIsotonic, predictCalibrated } from "../lib/reader/calibration.ts";
import { extractCandidates } from "../lib/comail/candidates.ts";
import { type EvalRow, evaluateRanker } from "../lib/reader/evaluation.ts";
import { buildReaderList } from "../lib/reader/list.ts";
import { applyAutoSaveGate, gatePrecision } from "../lib/reader/autosave.ts";

const did = "did:plc:readerpilot00000000001";
const url = "https://news.test/new-post";
const session = {
  ...createMockSession({
    did,
    handle: "reader.example",
    pdsUrl: "https://pds.example",
  }),
  toJSON: () => ({ did }),
};
Deno.test("only explicit Lab connect requests mail, verifies the same account, returns to Lab and disconnects", async () => {
  const proto = OAuthClient.prototype;
  const orig = {
    authorize: proto.authorize,
    callback: proto.callback,
    restore: proto.restore,
  };
  const env = ["COMAIL_SPACE_TYPE", "COMAIL_READER_DIDS"].map(
    (k) => [k, Deno.env.get(k)],
  );
  try {
    Deno.env.set("COMAIL_SPACE_TYPE", "email.atmos.mailbox");
    Deno.env.set("COMAIL_READER_DIDS", did);
    initOAuth(new URL("https://kipclip.test"));
    const base = getBaseUrl();
    const handler = registerReaderRoutes(
      registerComailRoutes(registerOAuthRoutes(new App())),
    ).handler();
    const call = (path: string, data?: unknown) =>
      handler(
        new Request(
          base + path,
          data
            ? {
              method: "POST",
              headers: {
                origin: new URL(base).origin,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(data),
            }
            : {},
        ),
      );
    setTestSessionProvider(() => Promise.resolve({ session: session as any }));
    const scopes: string[] = [];
    let state = "";
    proto.authorize = (_handle, options) => {
      scopes.push(options!.scope!);
      state = options!.state!;
      return Promise.resolve(new URL("https://issuer.example/authorize"));
    };
    let identity = "did:plc:other";
    proto.callback = () =>
      Promise.resolve({ session: { ...session, did: identity } as any, state });
    let spaceDid = "did:plc:other";
    proto.restore = async () => {
      const saved = await db.execute({
        sql: "SELECT 1 FROM reader_oauth WHERE key=?",
        args: ["session:" + did],
      });
      return saved.rows.length
        ? {
          ...session,
          makeRequest: () =>
            Promise.resolve(
              Response.json({
                spaces: [{
                  space: "at:space/" + spaceDid +
                    "/email.atmos.mailbox/primary",
                }],
              }),
            ),
        } as any
        : null;
    };
    assertEquals(
      (await (await call("/oauth-client-metadata.json")).json()).scope,
      BASE_OAUTH_SCOPES,
    );
    assertEquals((await call("/login?handle=reader.example")).status, 302);
    assertEquals((await call("/connect/comail")).status, 405);
    assertEquals((await call("/connect/comail", {})).status, 403);
    assertEquals(scopes, [BASE_OAUTH_SCOPES]);
    const connect = () => call("/connect/comail", { from: "test-lab" });
    assertEquals((await connect()).status, 200);
    assertEquals(
      scopes[1],
      "atproto space:email.atmos.mailbox?authority=*&action=read",
    );
    const callback = () => call("/oauth/callback?code=test&state=" + state);
    assertEquals((await callback()).status, 403);
    identity = did;
    await connect();
    assertEquals((await callback()).headers.get("location"), "/settings#lab");
    assertEquals((await callback()).status, 403);
    const check = async () =>
      (await (await call("/api/comail/connection")).json()).connection;
    assertEquals(await check(), "not_connected");
    spaceDid = did;
    assertEquals(await check(), "connected");
    assertEquals((await getReaderPreferences(db, did))?.enabled, true);
    await Promise.all([
      check(),
      setReaderPreferences(db, did, { enabled: false }),
    ]);
    assertEquals((await getReaderPreferences(db, did))?.enabled, false);
    await call("/api/comail/disconnect", {});
    assertEquals(await check(), "unauthorized");
    await db.execute({
      sql:
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
 INSERT INTO bookmarks(uri,did,rkey,cid,subject,tags,created_at,updated_at) SELECT 'at://pilot/'||i,?,i,'cid','https://list.test/'||i,'["toread"]','2026',1 FROM n`,
      args: [did],
    });
    assertEquals((await (await call("/api/reader")).json()).items.length, 50);
    assertEquals(
      (await (await call("/api/reader?limit=500&cursor=500")).json()).items
        .length,
      1,
    );
    await saveRanking(db, did, {
      url,
      title: "New",
      rawScore: 91,
      baselineScore: 0.3,
      modelId: "m",
      promptKey: "p",
    });
    await db.execute({
      sql:
        "INSERT INTO reader_suggestions(did,article_url,ranking_id) SELECT did,article_url,id FROM reader_rankings WHERE did=?",
      args: [did],
    });
    await db.execute({
      sql:
        "UPDATE reader_suggestions SET preview_title=?,description=?,image=? WHERE did=?",
      args: ["Short title", "Preview text", "https://cdn.test/photo.jpg", did],
    });
    const [item] = (await (await call("/api/reader/suggestions")).json()).items;
    assertEquals([item.title, item.description, item.image], [
      "Short title",
      "Preview text",
      "https://cdn.test/photo.jpg",
    ]);
    assertEquals(
      (await call("/api/reader/suggestions/save", { ...item, tag: "toread" }))
        .status,
      400,
    );
    assertEquals(
      (await call("/api/reader/suggestions/save", {
        ...item,
        tag: "toread",
        url: "https://other.test/",
        confirmPublic: true,
      })).status,
      409,
    );
    const post = (action: string, rating?: string) =>
      call("/api/reader/suggestions", { ...item, action, rating });
    assertEquals((await post("open", "up")).status, 400);
    assertEquals((await post("open")).status, 200);
    assertEquals((await post("read", "up")).status, 200);
    assertEquals((await post("read", "up")).status, 409);
    const signals = (await exportLearningData(db, did)).signals;
    assertEquals(signals.map((s) => s.score), [91, 91]);
    assertEquals(signals.find((s) => s.rating === "up")?.baselineScore, 0.3);
    const progress = await (await call("/api/reader/progress")).json();
    assertEquals(
      [progress.up, progress.down, progress.saved, progress.pending],
      [1, 0, 0, 0],
    );
    assertEquals(signals.map((s) => s.label).sort(), [
      "impression",
      "positive",
    ]);
    Deno.env.delete("COMAIL_READER_DIDS");
    assertEquals((await call("/api/reader")).status, 404);
    assertEquals((await call("/api/reader/progress")).status, 404);
    assertEquals((await connect()).status, 404);
    assertEquals((await call("/api/learning/export")).status, 200);
  } finally {
    Object.assign(proto, orig);
    setTestSessionProvider(null);
    for (const [k, v] of env) {
      if (v === undefined) Deno.env.delete(k!);
      else Deno.env.set(k!, v);
    }
    await deleteAllLearningData(db, did);
  }
});

Deno.test("erasure is atomic, stops late writes and preserves switch, history exceeds 5000", async () => {
  await setReaderPreferences(db, did, { enabled: false });
  await configurePilot(db, did, ["source@test.org"], false);
  const first = await claimPilot(db, did, 0);
  assert(first);
  assertEquals(await claimPilot(db, did, 10), null);
  const next = await claimPilot(db, did, 2000000);
  assert(next);
  await assertRejects(() => requireLease(db, did, first, 2000001));
  await db.execute({
    sql: "UPDATE reader_runs SET cursor='backlog' WHERE did=?",
    args: [did],
  });
  assertEquals((await pilot(db, did))!.cursor, "backlog");
  await recordSignal(db, did, {
    url,
    action: "skip",
    at: "2020-01-01T00:00:00Z",
  });
  await db.execute({
    sql:
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
 INSERT INTO reader_signals(did,article_url,action,label,created_at) SELECT ?,?,'open','impression','2026-01-01T00:00:00Z' FROM n`,
    args: [did, url],
  });
  assertEquals((await exportLearningData(db, did)).signals.length, 5001);
  assertEquals((await latestLabels(db, did)).get(url), "neutral");
  await db.execute({
    sql:
      "CREATE TRIGGER stop_delete BEFORE DELETE ON reader_signals BEGIN SELECT RAISE(ABORT,'rollback'); END",
    args: [],
  });
  try {
    await assertRejects(() => deleteAllLearningData(db, did));
  } finally {
    await db.execute({ sql: "DROP TRIGGER stop_delete", args: [] });
  }
  await requireLease(db, did, next, 2000001);
  await deleteAllLearningData(db, did);
  await assertRejects(() => requireLease(db, did, next, 2000001));
  assertEquals((await getReaderPreferences(db, did))?.enabled, false);
});

Deno.test("public saves require exact safe URLs and reconcile a lost response by stable key", async () => {
  for (
    const bad of [
      "https://news.test/sign-in/unique",
      "https://news.test/receipt?token=PRIVATE",
      "https://news.test/article?token=abc",
    ]
  ) {
    assertEquals(extractCandidates({ text: bad }), []);
    assert(!verifiedArticle(bad, new Set([bad])));
  }
  assert(!verifiedArticle(url, new Set()));
  let key = "", creates = 0;
  const pds = {
    did,
    pdsUrl: "https://example.test",
    makeRequest: (method: string, path: string, init?: RequestInit) => {
      if (method === "POST") {
        key = JSON.parse(String(init?.body)).rkey;
        creates++;
        return Promise.reject(new Error("lost"));
      }
      return Promise.resolve(
        key && new URL(path).searchParams.get("rkey") === key
          ? Response.json({
            cid: "cid",
            value: {
              subject: url,
              tags: ["Later"],
              createdAt: new Date().toISOString(),
            },
          })
          : Response.json({ error: "RecordNotFound" }, { status: 400 }),
      );
    },
  };
  const publish = () =>
    publishArticle(
      db,
      pds,
      "community.lexicon.bookmarks.bookmark",
      url,
      "Later",
      new Set([url]),
      () => Promise.resolve(),
    );
  await assertRejects(publish);
  await publish();
  await publish();
  assertEquals(creates, 1);
});

Deno.test("cold start uses raw scores, pooling preserves plateaus and evaluation omits labels", () => {
  const fit = fitIsotonic([
    ...Array(10).fill({ score: 10, outcome: 0 }),
    ...Array(9).fill({ score: 80, outcome: 1 }),
    { score: 100, outcome: 0 },
  ]);
  assertEquals(predictCalibrated(fit, 80), 0.9);
  const bookmarks = [1, 2].map((n) => ({
    cid: "cid",
    uri: "at://x/" + n,
    subject: url + n,
    createdAt: String(n),
    tags: ["toread"],
  }));
  const rankings = new Map(
    bookmarks.map((
      b,
      i,
    ) => [b.subject, {
      url: b.subject,
      calibrated: .5,
      rawScore: i ? 1 : 99,
      title: "",
      modelId: "m",
      reason: "",
      promptKey: "p",
      updatedAt: "",
    }]),
  );
  assertEquals(
    buildReaderList({ bookmarks, rankings }).items.map((i) => i.id),
    ["1", "2"],
  );
  const rows: EvalRow[] = Array.from(
    { length: 50 },
    (_, i) => ({
      id: String(i),
      url: url + i,
      at: i < 40 ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
      title: "",
      text: "",
      label: i % 2 ? "read" : "down",
    }),
  );
  let count = 0;
  evaluateRanker(rows, () => (item) => {
    assert(!("label" in item));
    count++;
    return 1;
  });
  assertEquals(count, 10);
});

Deno.test("precision requires model-matched subsequent feedback, coverage and a full shadow week", async () => {
  const items = Array.from(
    { length: 20 },
    (_, i) => ({ url: url + i, title: "", rawScore: 90 }),
  );
  await applyAutoSaveGate(db, did, items, {
    shadow: true,
    modelId: "m",
    calibration: [{ score: 90, probability: .9 }],
    cutoff: .8,
    now: () => "2026-01-03T00:00:00Z",
  });
  const metric = (day = 11) =>
    gatePrecision(db, did, { modelId: "m", now: Date.UTC(2026, 0, day) });
  for (
    const [modelVersion, at] of [["m", "2026-01-01T00:00:00Z"], [
      "other",
      "2026-01-05T00:00:00Z",
    ]]
  ) {
    await recordSignal(db, did, {
      url: items[0].url,
      action: "read",
      rating: "up",
      modelVersion,
      at,
    });
  }
  assertEquals((await metric()).precision, null);
  for (const item of items) {
    await recordSignal(db, did, {
      url: item.url,
      action: "read",
      rating: "up",
      modelVersion: "m",
      at: "2026-01-05T00:00:00Z",
    });
  }
  assertEquals((await metric(6)).targetMet, false);
  assertEquals((await metric()).targetMet, true);
});

Deno.test("scheduled shadow worker resumes a mailbox page, filters senders, never reads a processed blob twice and stops after erasure", async () => {
  const { runScheduledBatch } = await import("../scripts/reader-worker.ts");
  const { SpaceReader } = await import("@atproto/lex-space");
  const { list, getBlob } = SpaceReader.prototype;
  const restore = OAuthClient.prototype.restore;
  const originalFetch = globalThis.fetch;
  const env = ["COMAIL_SPACE_TYPE", "COMAIL_READER_DIDS"].map(
    (k) => [k, Deno.env.get(k)],
  );
  const account = "did:plc:abcdefghijklmnopqrstuvwx";
  try {
    initOAuth(new URL("https://kipclip.test"));
    Deno.env.set("COMAIL_SPACE_TYPE", "email.atmos.mailbox");
    Deno.env.set("COMAIL_READER_DIDS", account);
    await setReaderPreferences(db, account, {
      spaceType: "email.atmos.mailbox",
      spaceAuthority: account,
      spaceSkey: "primary",
    });
    await configurePilot(db, account, ["news@example.org"], false);
    OAuthClient.prototype.restore = () =>
      Promise.resolve({ ...session, did: account } as any);
    let blobs = 0, calls = 0;
    const cursors: string[] = [];
    SpaceReader.prototype.list = (_name, options) => {
      cursors.push(options.cursor ?? "start");
      const ids = options.cursor
        ? ["second"]
        : ["malformed", "first", "unapproved", "personal"];
      return Promise.resolve(
        {
          records: ids.map((rkey) => ({
            rkey,
            valid: true,
            value: { size: 200, raw: { ref: rkey } },
          })),
          cursor: options.cursor ? undefined : "next",
        } as any,
      );
    };
    SpaceReader.prototype.getBlob = ({ cid }) => {
      if (cid === "malformed") {
        return Promise.resolve(
          { body: new Uint8Array([0xff, 0xfe, 0]) } as any,
        );
      }
      blobs++;
      const msg = [
        "From: " + (cid === "unapproved" ? "random" : "news") + "@example.org",
        "Subject: New article " + cid,
        cid === "personal" ? "X-Other: personal" : "List-Id: news.example.org",
        "",
        "https://news.test/" + cid,
      ].join("\r\n");
      return Promise.resolve({ body: new TextEncoder().encode(msg) } as any);
    };
    globalThis.fetch = ((input: string) => {
      if (input.endsWith("/health")) {
        return Promise.resolve(Response.json({ status: "ok" }));
      }
      assertEquals(input, "http://127.0.0.1:8093/v1/chat/completions");
      calls++;
      return Promise.resolve(
        Response.json({ choices: [{ message: { content: '{"score":90}' } }] }),
      );
    }) as typeof fetch;
    assert(await runScheduledBatch());
    assertEquals((await pilot(db, account))?.cursor, "next");
    assert(await runScheduledBatch());
    assert(await runScheduledBatch());
    assertEquals(cursors, ["start", "next", "start"]);
    assertEquals(
      (await db.execute({
        sql:
          "SELECT 1 FROM reader_processed WHERE did=? AND message_key='malformed'",
        args: [account],
      })).rows.length,
      0,
    );
    assertEquals(blobs, 4);
    assertEquals(calls, 2);
    const data = await exportLearningData(db, account);
    assertEquals(data.suggestions.length, 2);
    assertEquals(data.publications.length, 0);
    await db.execute({
      sql: "UPDATE reader_rankings SET updated_at=? WHERE did=?",
      args: ["2025-01-01T00:00:00.000Z", account],
    });
    await recordSignal(db, account, {
      url: "https://other.test/",
      title: "Example",
      action: "read",
      at: "2025-02-01T00:00:00.000Z",
    });
    assert(await runScheduledBatch());
    assertEquals(calls, 2);
    await recordSignal(db, account, {
      url: "https://other.test/",
      title: "Example",
      action: "read",
      rating: "up",
      at: "2025-03-01T00:00:00.000Z",
    });
    assert(await runScheduledBatch());
    assertEquals(calls, 4);
    const updated = await exportLearningData(db, account);
    assertEquals(updated.suggestions.length, 2);
    assert(
      updated.suggestions.every((s) =>
        !data.suggestions.some((old) => old[1] === s[1])
      ),
    );
    assert(await runScheduledBatch());
    assertEquals(calls, 4);
    assertEquals(blobs, 4);
    await deleteAllLearningData(db, account);
    assert(await runScheduledBatch());
    assertEquals(blobs, 4);
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(SpaceReader.prototype, { list, getBlob });
    OAuthClient.prototype.restore = restore;
    for (const [k, v] of env) {
      if (v === undefined) Deno.env.delete(k!);
      else Deno.env.set(k!, v);
    }
  }
});

Deno.test("bookmark rotation catches items shifted behind the cursor and stays bounded", () => {
  const items = Array.from(
    { length: 25 },
    (_, i) => ({ url: "https://example.test/" + i }),
  );
  const prior = new Map(items.map((item) => [item.url, true]));
  prior.delete(items[2].url);
  prior.delete(items[15].url);
  const batch = bookmarkBatch(items, prior, 12);
  assertEquals(batch.slice(0, 2), [items[2], items[15]]);
  assertEquals(new Set(batch).size, 12);
  assertEquals(bookmarkBatch(items, new Map(), 0), items.slice(0, 12));
});
