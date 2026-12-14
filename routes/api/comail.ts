/**
 * Comail mail reader status and the per-account reader lab.
 *
 * The feature flag is the DID allowlist in COMAIL_READER_DIDS. Inside that
 * flag the user has a reader on/off switch and an inbox connection check; no
 * mail content is returned here.
 */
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
  setReaderPreferences,
} from "../../lib/reader/store.ts";
import { parseSpaceUri } from "../../lib/space-reader.ts";

const CONNECTION_TIMEOUT_MS = 5_000;

export function registerComailRoutes(app: App<any>): App<any> {
  app = app.get("/api/comail/status", async (ctx) => {
    const { session, setCookieHeader, error } = await getSessionFromRequest(
      ctx.req,
    );
    if (!session) return createAuthErrorResponse(error);
    const status = comailStatus(session.did);
    const preferences = await getReaderPreferences(db, session.did);
    return setSessionCookie(
      Response.json({
        ...status,
        readerOn: comailReaderOn(status.enabled, preferences?.enabled ?? null),
      }),
      setCookieHeader,
    );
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
      const url = new URL("/xrpc/com.atproto.space.listSpaces", session.pdsUrl);
      url.searchParams.set("spaceType", spaceType);
      url.searchParams.set("spaceDid", session.did);
      const response = await session.makeRequest("GET", url.toString(), {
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
          .filter(Boolean)
        : [];
      const connection = comailConnectionFrom(response.status, spaces.length);
      if (connection === "connected") {
        const parsed = parseSpaceUri(spaces[0]);
        if (parsed) {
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
  return app;
}
