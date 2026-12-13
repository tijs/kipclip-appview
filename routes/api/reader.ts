/**
 * News reader API: reader actions backed by verified PDS writes.
 *
 * Read/skip/less are written to the durable job queue first and then drained
 * inline for a fast response. If the write cannot finish, the job stays
 * queued for retry instead of being lost.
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
  type ReaderListResponse,
  validateReaderActionRequest,
} from "../../shared/reader-contract.ts";
import { buildReaderList, parseReaderCursor } from "../../lib/reader/list.ts";
import { listLatestRankings } from "../../lib/reader/rankings.ts";
import { latestLabels } from "../../lib/reader/store.ts";
import {
  deleteAllLearningData,
  exportLearningData,
} from "../../lib/reader/learning.ts";
import {
  getMirrorPreferences,
  listAllBookmarks,
} from "../../mirror/queries.ts";
import {
  performReaderAction,
  type ReaderActionResult,
} from "../../lib/reader/service.ts";
import {
  enqueueReaderAction,
  getReaderJob,
  processReaderJobs,
} from "../../lib/reader/jobs.ts";

export function registerReaderRoutes(app: App<any>): App<any> {
  app = app.get("/api/reader", async (ctx) => {
    try {
      const { session, setCookieHeader, error } = await getSessionFromRequest(
        ctx.req,
      );
      if (!session) return createAuthErrorResponse(error);
      const url = new URL(ctx.req.url);
      const sort = url.searchParams.get("sort") === "new" ? "new" : "rank";
      const offset = parseReaderCursor(url.searchParams.get("cursor"));
      const limit = Number(url.searchParams.get("limit") ?? "");
      const [bookmarks, rankings, labels, preferences] = await Promise.all([
        listAllBookmarks(session.did),
        listLatestRankings(db, session.did),
        latestLabels(db, session.did),
        getMirrorPreferences(session.did),
      ]);
      const page = buildReaderList({
        bookmarks,
        rankings,
        labels,
        readingListTag: preferences?.readingListTag ?? "toread",
        sort,
        offset,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      const body: ReaderListResponse = {
        version: READER_API_VERSION,
        items: page.items,
        cursor: page.nextOffset === null ? null : String(page.nextOffset),
      };
      return setSessionCookie(Response.json(body), setCookieHeader);
    } catch (err) {
      console.error("Error in reader list:", err);
      return Response.json(readerError("Reader list failed"), {
        status: 500,
      });
    }
  });
  app = app.get("/api/learning/export", async (ctx) => {
    try {
      const { session, setCookieHeader, error } = await getSessionFromRequest(
        ctx.req,
      );
      if (!session) return createAuthErrorResponse(error);
      const data = await exportLearningData(db, session.did);
      return setSessionCookie(
        Response.json(data, {
          headers: {
            "Content-Disposition":
              'attachment; filename="kipclip-learning-export.json"',
          },
        }),
        setCookieHeader,
      );
    } catch (err) {
      console.error("Error exporting learning data:", err);
      return Response.json(readerError("Learning data export failed"), {
        status: 500,
      });
    }
  });

  app = app.delete("/api/learning", async (ctx) => {
    try {
      const { session, setCookieHeader, error } = await getSessionFromRequest(
        ctx.req,
      );
      if (!session) return createAuthErrorResponse(error);
      const deleted = await deleteAllLearningData(db, session.did);
      return setSessionCookie(
        Response.json({ version: READER_API_VERSION, success: true, deleted }),
        setCookieHeader,
      );
    } catch (err) {
      console.error("Error deleting learning data:", err);
      return Response.json(readerError("Learning data delete failed"), {
        status: 500,
      });
    }
  });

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
          { status: 400 },
        );
      }
      const { rkey, action } = request;
      const apply = (jobRkey: string, jobAction: typeof action) =>
        performReaderAction({
          db,
          session,
          did: session.did,
          collection: BOOKMARK_COLLECTION,
          syncMirror: async (change) => {
            const uri = `at://${session.did}/${BOOKMARK_COLLECTION}/${jobRkey}`;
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
        }, { rkey: jobRkey, action: jobAction });

      if (action === "open") {
        const result = await apply(rkey, action);
        return setSessionCookie(
          Response.json({
            version: READER_API_VERSION,
            success: true,
            ...result,
          }),
          setCookieHeader,
        );
      }

      const jobId = await enqueueReaderAction(db, {
        did: session.did,
        rkey,
        collection: BOOKMARK_COLLECTION,
        action,
      });
      const results = new Map<number, ReaderActionResult>();
      await processReaderJobs(db, {
        did: session.did,
        limit: 5,
        run: async (job) => {
          results.set(
            job.id,
            await apply(job.rkey, job.action as typeof action),
          );
        },
      });
      const job = await getReaderJob(db, jobId);
      const result = results.get(jobId);
      if (result) {
        return setSessionCookie(
          Response.json({
            version: READER_API_VERSION,
            success: true,
            ...result,
          }),
          setCookieHeader,
        );
      }
      if (job?.status === "pending" || job?.status === "running") {
        return setSessionCookie(
          Response.json({
            version: READER_API_VERSION,
            success: true,
            action,
            queued: true,
          }),
          setCookieHeader,
        );
      }
      return Response.json(readerError("Reader action failed"), {
        status: 502,
      });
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
