/**
 * News reader API: reader actions backed by verified PDS writes.
 */
import type { App } from "../../lib/http-app.ts";
import {
  BOOKMARK_COLLECTION,
  createAuthErrorResponse,
  getSessionFromRequest,
  setSessionCookie,
} from "../../lib/route-utils.ts";
import { comailReaderEnabledFor } from "../../lib/comail.ts";
import { db } from "../../lib/db.ts";
import {
  deleteBookmark as deleteMirrorBookmark,
  upsertBookmarkRecord,
} from "../../mirror/upserts.ts";
import { ReaderActionError } from "../../lib/reader/actions.ts";
import {
  performReaderAction,
  READER_ACTIONS,
} from "../../lib/reader/service.ts";

export function registerReaderRoutes(app: App<any>): App<any> {
  app = app.post("/api/reader/actions", async (ctx) => {
    try {
      const { session, setCookieHeader, error } = await getSessionFromRequest(
        ctx.req,
      );
      if (!session) return createAuthErrorResponse(error);
      if (!comailReaderEnabledFor(session.did)) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      const body = await ctx.req.json().catch(() => null);
      const rkey = body && typeof body.rkey === "string" ? body.rkey : "";
      const action = body && typeof body.action === "string" ? body.action : "";
      if (!rkey || !(READER_ACTIONS as readonly string[]).includes(action)) {
        return Response.json({ error: "Invalid request" }, { status: 400 });
      }
      const uri = `at://${session.did}/${BOOKMARK_COLLECTION}/${rkey}`;
      const result = await performReaderAction({
        db,
        session,
        did: session.did,
        collection: BOOKMARK_COLLECTION,
        syncMirror: async (change) => {
          if (change.deleted === true) {
            await deleteMirrorBookmark(uri, session.did);
            return;
          }
          await upsertBookmarkRecord(session.did, {
            uri,
            cid: change.cid,
            value: change.value,
          });
        },
      }, { rkey, action: action as (typeof READER_ACTIONS)[number] });
      return setSessionCookie(
        Response.json({ success: true, ...result }),
        setCookieHeader,
      );
    } catch (error) {
      if (error instanceof ReaderActionError) {
        const status = error.code === "unauthorized"
          ? 403
          : error.code === "invalid"
          ? 400
          : 502;
        return Response.json({ error: error.message }, { status });
      }
      console.error("Error in reader action:", error);
      return Response.json({ error: "Reader action failed" }, { status: 500 });
    }
  });
  return app;
}
