/**
 * Comail mail reader status and the per-account reader lab.
 *
 * The feature flag is the DID allowlist in COMAIL_READER_DIDS. Inside that
 * flag the user has a reader on/off switch and an inbox connection check; no
 * mail content is returned here.
 */
import { getBaseUrl } from "../../lib/oauth-config.ts";
import { readerProgress } from "../../lib/reader/progress.ts";
import { withPrivateWriter } from "./private-bookmarks.ts";
import { PrivateError } from "../../lib/private-bookmarks/store.ts";
import {
  savePrivateSuggestion,
  saveSuggestion,
} from "../../lib/reader/manual-save.ts";
import { ReaderActionError } from "../../lib/reader/actions.ts";
import { validRating } from "../../shared/reader-contract.ts";
import { disconnectMail, mailSession } from "../../lib/comail/auth.ts";
import { configurePilot, pilot, sources } from "../../lib/reader/pilot.ts";
import type { App } from "../../lib/http-app.ts";
import {
  createAuthErrorResponse,
  getSessionFromRequest,
  setSessionCookie,
} from "../../lib/route-utils.ts";
import {
  comailConnectionFrom,
  comailReaderEnabledFor,
  comailReaderOn,
  comailSpaceType,
  comailStatus,
} from "../../lib/comail.ts";
import { db } from "../../lib/db.ts";
import {
  getReaderPreferences,
  recordSignal,
  setReaderPreferences,
} from "../../lib/reader/store.ts";
import { mailbox } from "../../lib/comail/schema.ts";
import type { MailReader } from "../../lib/comail/messages.ts";
import { discoverNewsletters } from "../../lib/comail/discovery.ts";
import {
  buildSpaceUri,
  openSpaceReader,
  parseSpaceUri,
} from "../../lib/space-reader.ts";

// Prevent concurrent confirmations of the same suggestion in two audiences.
const savingSuggestions = new Set<string>();
const CONNECTION_TIMEOUT_MS = 5_000;

export function registerComailRoutes(app: App<any>): App<any> {
  app = app.get("/api/comail/status", async (ctx) => {
    const { session, setCookieHeader, error } = await getSessionFromRequest(
      ctx.req,
    );
    if (!session) return createAuthErrorResponse(error);
    const status = comailStatus(session.did);
    const preferences = await getReaderPreferences(db, session.did);
    const run = status.enabled ? await pilot(db, session.did) : null;
    const hasData = !!preferences || !!run || !!(await db.execute({
      sql:
        "SELECT 1 FROM reader_signals WHERE did=? UNION ALL SELECT 1 FROM reader_rankings WHERE did=? UNION ALL SELECT 1 FROM reader_gate_decisions WHERE did=? UNION ALL SELECT 1 FROM reader_runs WHERE did=? LIMIT 1",
      args: [session.did, session.did, session.did, session.did],
    })).rows.length;
    return setSessionCookie(
      Response.json({
        ...status,
        hasData,
        run: run
          ? {
            senders: run.senders,
            publicSave: run.publicSave,
            lastSuccess: run.lastSuccess,
            stats: run.stats,
          }
          : null,
        readerOn: comailReaderOn(status.enabled, preferences?.enabled ?? null),
      }),
      setCookieHeader,
    );
  });

  app = app.get("/api/reader/progress", async (ctx) => {
    const { session, setCookieHeader } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    const run = await pilot(db, session.did);
    return setSessionCookie(
      Response.json({
        ...await readerProgress(db, session.did),
        lastSuccess: run?.lastSuccess ?? null,
        running: !!run,
      }, { headers: { "Cache-Control": "private, no-store" } }),
      setCookieHeader,
    );
  });
  app = app.post("/api/reader/suggestions/save", async (ctx) => {
    const { session, setCookieHeader } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    if (ctx.req.headers.get("origin") !== new URL(getBaseUrl()).origin) {
      return new Response(null, { status: 403 });
    }
    const body = await ctx.req.json().catch(() => null);
    if (
      !Number.isSafeInteger(body?.id) || typeof body.rankedAt !== "string" ||
      typeof body.url !== "string" || typeof body.tag !== "string" ||
      (body.did !== undefined && body.did !== session.did) ||
      !(body.visibility === "private"
        ? body.did === session.did && body.confirmPublic === false
        : (body.visibility === undefined || body.visibility === "public") &&
          body.confirmPublic === true)
    ) return new Response(null, { status: 400 });
    const key = session.did + "/" + body.id;
    if (savingSuggestions.has(key)) return new Response(null, { status: 409 });
    savingSuggestions.add(key);
    try {
      if (body.visibility === "private") {
        await withPrivateWriter(
          session.did,
          (library) => savePrivateSuggestion(session.did, library, body),
        );
        return setSessionCookie(
          Response.json({ saved: true, visibility: "private" }, {
            headers: { "Cache-Control": "private, no-store" },
          }),
          setCookieHeader,
        );
      }
      const bookmark = await saveSuggestion(session, body);
      if (!bookmark) throw Error();
      return setSessionCookie(
        Response.json({ bookmark }, {
          headers: { "Cache-Control": "private, no-store" },
        }),
        setCookieHeader,
      );
    } catch (error) {
      return new Response(null, {
        status: error instanceof PrivateError
          ? error.status
          : error instanceof ReaderActionError && error.code === "conflict"
          ? 409
          : 503,
      });
    } finally {
      savingSuggestions.delete(key);
    }
  });
  app = app.get("/api/comail/connection", async (ctx) => {
    const { session, setCookieHeader, error } = await getSessionFromRequest(
      ctx.req,
    );
    if (!session) return createAuthErrorResponse(error);
    if (!comailReaderEnabledFor(session.did)) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    const spaceType = comailSpaceType();
    if (!spaceType) {
      return Response.json({ error: "Not configured" }, { status: 404 });
    }
    try {
      const mail = await mailSession(session.did).catch(() => null);
      if (!mail) {
        return Response.json({ connection: "unauthorized", spaces: 0 });
      }
      const url = new URL("/xrpc/com.atproto.space.listSpaces", mail.pdsUrl);
      url.searchParams.set("spaceType", spaceType);
      url.searchParams.set("spaceDid", session.did);
      const response = await mail.makeRequest("GET", url.toString(), {
        signal: AbortSignal.timeout(CONNECTION_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null);
      const spaces = Array.isArray(body?.spaces)
        ? body.spaces
          .map((entry: unknown) =>
            entry && typeof (entry as { space?: unknown }).space === "string"
              ? (entry as { space: string }).space
              : ""
          )
          .filter((uri: string) => {
            const parsed = parseSpaceUri(uri);
            return parsed?.spaceType === spaceType &&
              parsed.authority === session.did;
          })
        : [];
      const connection = comailConnectionFrom(response.status, spaces.length);
      if (connection === "connected") {
        const parsed = parseSpaceUri(spaces[0]);
        if (
          parsed?.spaceType === spaceType && parsed.authority === session.did
        ) {
          await setReaderPreferences(db, session.did, {
            spaceType: parsed.spaceType,
            spaceAuthority: parsed.authority,
            spaceSkey: parsed.skey,
          });
        }
      }
      return setSessionCookie(
        Response.json({ connection, spaces: spaces.length }),
        setCookieHeader,
      );
    } catch {
      return setSessionCookie(
        Response.json({ connection: "unavailable", spaces: 0 }),
        setCookieHeader,
      );
    }
  });

  app = app.post("/api/comail/newsletters", async (ctx) => {
    if (ctx.req.headers.get("origin") !== new URL(getBaseUrl()).origin) {
      return new Response(null, { status: 403 });
    }
    const { session, setCookieHeader } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    const did = session.did;
    const prefs = await getReaderPreferences(db, did);
    if (
      prefs?.spaceType !== "email.atmos.mailbox" ||
      prefs.spaceType !== comailSpaceType() || prefs.spaceAuthority !== did ||
      !prefs.spaceSkey
    ) return new Response(null, { status: 403 });
    try {
      const owner = await mailSession(did);
      if (!owner) return new Response(null, { status: 403 });
      const space = buildSpaceUri(did, prefs.spaceType, prefs.spaceSkey);
      const reader = openSpaceReader(
        mailbox,
        space as Parameters<typeof openSpaceReader>[1],
        owner,
      );
      const result = await discoverNewsletters(
        reader as unknown as MailReader,
        did,
        ctx.req.signal,
      );
      return setSessionCookie(
        Response.json(result, {
          headers: { "Cache-Control": "private, no-store" },
        }),
        setCookieHeader,
      );
    } catch {
      return new Response(null, { status: 502 });
    }
  });

  app = app.post("/api/comail/reader", async (ctx) => {
    const { session, setCookieHeader, error } = await getSessionFromRequest(
      ctx.req,
    );
    if (!session) return createAuthErrorResponse(error);
    if (!comailReaderEnabledFor(session.did)) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    const body = await ctx.req.json().catch(() => null);
    if (!body || typeof body.enabled !== "boolean") {
      return Response.json({ error: "Invalid request" }, { status: 400 });
    }
    const preferences = await setReaderPreferences(db, session.did, {
      enabled: body.enabled,
    });
    return setSessionCookie(
      Response.json({ success: true, readerOn: preferences.enabled }),
      setCookieHeader,
    );
  });
  app = app.post("/api/comail/disconnect", async (ctx) => {
    const { session } = await getSessionFromRequest(ctx.req);
    if (!session) return createAuthErrorResponse();
    await disconnectMail(session.did);
    return Response.json({ success: true });
  });
  app = app.post("/api/comail/pilot", async (ctx) => {
    const { session } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    const body = await ctx.req.json().catch(() => null);
    if (body?.enabled === false) {
      await db.execute({
        sql: "DELETE FROM reader_runs WHERE did=?",
        args: [session.did],
      });
      return Response.json({ success: true });
    }
    let senders: string[];
    try {
      senders = sources(body?.senders);
    } catch {
      return Response.json({ error: "Enter valid newsletter addresses" }, {
        status: 400,
      });
    }
    if (
      body?.enabled !== true ||
      (senders.length &&
        (!(await getReaderPreferences(db, session.did))?.spaceSkey ||
          !(await mailSession(session.did).catch(() => null))))
    ) return Response.json({ error: "Connect Comail first" }, { status: 400 });
    await configurePilot(
      db,
      session.did,
      senders,
      senders.length > 0 && body.publicSave === true,
    );
    return Response.json({ success: true });
  });
  app = app.get("/api/reader/suggestions", async (ctx) => {
    const { session } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    const result = await db.execute({
      sql:
        `SELECT r.id,r.article_url,COALESCE(s.preview_title,r.article_title),r.updated_at,s.description,s.image FROM reader_suggestions s
      JOIN reader_rankings r ON s.ranking_id=r.id AND s.did=r.did AND s.article_url=r.article_url WHERE s.did=?
      AND NOT EXISTS (SELECT 1 FROM reader_signals l WHERE l.did=s.did AND l.article_url=s.article_url AND label!='impression')
      ORDER BY r.calibrated DESC,r.raw_score DESC,r.id DESC LIMIT 20`,
      args: [session.did],
    });
    return Response.json({
      items: result.rows.map((
        [id, url, title, rankedAt, description, image],
      ) => ({
        id,
        url,
        title,
        rankedAt,
        description,
        image,
      })),
    }, { headers: { "Cache-Control": "private, no-store" } });
  });
  app = app.post("/api/reader/suggestions", async (ctx) => {
    const { session } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    const body = await ctx.req.json().catch(() => null);
    if (
      !Number.isSafeInteger(body?.id) || typeof body.rankedAt !== "string" ||
      !validRating(body.action, body.rating) ||
      !["read", "less", "skip", "open"].includes(body.action)
    ) return new Response(null, { status: 400 });
    return await db.transaction(async (tx) => {
      const [row] = (await tx.execute({
        sql:
          `SELECT r.article_url,COALESCE(s.preview_title,r.article_title),r.raw_score,r.model_id,r.baseline_score FROM reader_suggestions s
      JOIN reader_rankings r ON s.did=r.did AND s.article_url=r.article_url WHERE s.did=? AND r.id=? AND r.updated_at=?`,
        args: [session.did, body.id, body.rankedAt],
      })).rows;
      if (!row) return new Response(null, { status: 409 });
      await recordSignal(tx, session.did, {
        url: String(row[0]),
        title: String(row[1]),
        score: Number(row[2]),
        baselineScore: typeof row[4] === "number" ? row[4] : null,
        modelVersion: String(row[3]),
        action: body.action,
        rating: body.rating,
      });
      if (body.action !== "open") {
        await tx.execute({
          sql: "DELETE FROM reader_suggestions WHERE did=? AND article_url=?",
          args: [session.did, String(row[0])],
        });
      }
      return Response.json({ success: true });
    });
  });
  return app;
}
