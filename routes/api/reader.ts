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
  READER_API_VERSION,
  readerError,
  validateReaderActionRequest,
} from "../../shared/reader-contract.ts";
import { performReaderAction } from "../../lib/reader/service.ts";

export function registerReaderRoutes(app: App<any>): App<any> {
  app = app.post("/api/reader/actions", async (ctx) => {
    try {
      const { session, setCookieHeader, error } = await getSessionFromRequest(
        ctx.req,
      );
      if (!session) return createAuthErrorResponse(error);
      if (!comailReaderEnabledFor(session.did)) {
        return Response.json(readerError("Not found"), { status: 404 });
      }
      const request = validateReaderActionRequest(
        await ctx.req.json().catch(() => null),
      );
      if (!request) {
        return Response.json(
          readerError("Invalid request", "invalid_request"),
          {
            status: 400,
          },
        );
      }
      const { rkey, action } = request;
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
      }, { rkey, action });
      return setSessionCookie(
        Response.json({
          version: READER_API_VERSION,
          success: true,
          ...result,
        }),
        setCookieHeader,
      );
    } catch (error) {
      if (error instanceof ReaderActionError) {
        const status = error.code === "unauthorized"
          ? 403
          : error.code === "invalid"
          ? 400
          : 502;
        return Response.json(readerError(error.message, error.code), {
          status,
        });
      }
      console.error("Error in reader action:", error);
      return Response.json(readerError("Reader action failed"), {
        status: 500,
      });
    }
  });
  return app;
}
