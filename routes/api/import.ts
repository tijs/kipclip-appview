/**
 * Import API routes.
 * POST /api/import — prepare: parse file, dedup, store chunked work in SQLite.
 * POST /api/import/:jobId/process — process one chunk via applyWrites.
 * GET /api/import/:jobId — get current job status.
 */

import { bookmarkDefault } from "../../lib/private-bookmarks/defaults.ts";
import { getBaseUrl } from "../../lib/oauth-config.ts";
import { privateAccess } from "../../lib/private-bookmarks/auth.ts";
import {
  checkPrivateImport,
  PrivateError,
} from "../../lib/private-bookmarks/store.ts";
import { withPrivateWriter } from "./private-bookmarks.ts";
import type { App, Middleware } from "../../lib/http-app.ts";
import { parseBookmarkFile } from "../../lib/import-parsers.ts";
import {
  ANNOTATION_COLLECTION,
  BOOKMARK_COLLECTION,
  createAuthErrorResponse,
  createNewTagRecords,
  fetchOwnerBookmarkRecords,
  fetchOwnerTagRecords,
  getSessionFromRequest,
  setSessionCookie,
} from "../../lib/route-utils.ts";
import {
  ATPROTOFANS_SUPPORT_URL,
  isUserSupporter,
} from "../../lib/atprotofans.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import {
  isKnownDefaultYouTubeDescription,
  isKnownDefaultYouTubeTitle,
  parseYouTubeVideoUrl,
} from "../../lib/youtube-metadata.ts";
import {
  deduplicateTagsCaseInsensitive,
  resolveTagCasing,
} from "../../shared/tag-utils.ts";
import type {
  ImportPrepareResponse,
  ImportProcessResponse,
} from "../../shared/types.ts";
import {
  checkpointImportChunk,
  cleanupOldJobs,
  completeChunk,
  createImportJob,
  deferImportChunk,
  getImportJob,
  getNextPendingChunk,
  markJobCompleted,
  renewImportChunk,
} from "../../lib/import-jobs.ts";

function privateFailure(err: unknown) {
  return Response.json({
    success: false,
    error: err instanceof PrivateError
      ? err.message
      : "Private import interrupted. Retry the file to skip links already saved.",
  }, { status: err instanceof PrivateError ? err.status : 503 });
}

// The route and server-generated job ID decide where records go. Headers
// bind a pilot choice to the account and cannot redirect a prepared job.
async function checkDestination(req: Request, did: string, personal: boolean) {
  const choice = req.headers.get("X-Kipclip-Visibility");
  if (personal || choice !== null) {
    if (
      req.headers.get("origin") !== new URL(getBaseUrl()).origin ||
      req.headers.get("X-Kipclip-Did") !== did ||
      choice !== (personal ? "private" : "public") ||
      (personal && privateAccess(did) !== "write")
    ) {
      return Response.json({
        success: false,
        error: "Import unavailable. Check your account and visibility.",
      }, { status: 403 });
    }
  } else if (await bookmarkDefault(did) === "private") {
    return Response.json({
      success: false,
      error: "Reload Kipclip to choose where to import bookmarks.",
    }, { status: 409 });
  }
}

/** 403 response for endpoints that require supporter status. */
function supporterRequiredResponse(): Response {
  return Response.json(
    {
      success: false,
      error: "supporter_required",
      message: "Import is a supporter-only feature. Support kipclip to unlock.",
      upgradeUrl: ATPROTOFANS_SUPPORT_URL,
      statusUrl: "/api/user/supporter-status",
    },
    { status: 403 },
  );
}

export function registerImportRoutes(app: App<any>): App<any> {
  // Prepare: parse, dedup, store chunks
  const prepare = (personal: boolean): Middleware<any> => async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }
      const denied = await checkDestination(
        ctx.req,
        oauthSession.did,
        personal,
      );
      if (denied) return denied;

      if (!(await isUserSupporter(oauthSession))) {
        return supporterRequiredResponse();
      }

      // Parse multipart form data
      let fileContent: string;
      try {
        const formData = await ctx.req.formData();
        const file = formData.get("file");
        if (!file || !(file instanceof File)) {
          return Response.json(
            {
              success: false,
              error: "No file provided",
            } as ImportPrepareResponse,
            { status: 400 },
          );
        }
        fileContent = await file.text();
      } catch {
        return Response.json(
          {
            success: false,
            error: "Invalid form data",
          } as ImportPrepareResponse,
          { status: 400 },
        );
      }

      if (!fileContent.trim()) {
        return Response.json(
          { success: false, error: "File is empty" } as ImportPrepareResponse,
          { status: 400 },
        );
      }

      // Parse the file
      let format: string;
      let bookmarks;
      try {
        const result = parseBookmarkFile(fileContent);
        format = result.format;
        bookmarks = result.bookmarks;
      } catch (err: any) {
        return Response.json(
          { success: false, error: err.message } as ImportPrepareResponse,
          { status: 400 },
        );
      }

      const total = bookmarks.length;
      if (total === 0) {
        const resp: ImportPrepareResponse = {
          success: true,
          result: { imported: 0, skipped: 0, failed: 0, total: 0, format },
        };
        return setSessionCookie(Response.json(resp), setCookieHeader);
      }

      // Fetch existing bookmarks for dedup. Mirror-aware: tracked DIDs avoid
      // paginating PDS, which previously walked the entire bookmark collection
      // and was the worst rate-limit offender during large Instapaper imports.
      const existingUrls = new Set<string>();
      const existingTagValues: string[] = [];
      const usedKeys = new Set<string>();
      if (personal) {
        await withPrivateWriter(oauthSession.did, async (library) => {
          for (const row of await library.list()) {
            const base = normalizeUrlForMatching(row.subject);
            if (base) existingUrls.add(base);
            existingTagValues.push(...row.tags);
            usedKeys.add(row.uri.split("/").pop()!);
          }
        });
      } else {
        const existingBookmarkRecords = await fetchOwnerBookmarkRecords(
          oauthSession,
        );
        for (const rec of existingBookmarkRecords) {
          const base = normalizeUrlForMatching(rec.value.subject);
          if (base) existingUrls.add(base);
        }
      }
      // Filter out duplicates
      const newBookmarks = bookmarks.filter((b) => {
        const base = normalizeUrlForMatching(b.url);
        if (!base || existingUrls.has(base)) return false;
        if (personal) existingUrls.add(base);
        return true;
      });

      const skipped = total - newBookmarks.length;

      // If nothing to import after dedup, return immediately
      if (newBookmarks.length === 0) {
        const resp: ImportPrepareResponse = {
          success: true,
          result: { imported: 0, skipped, failed: 0, total, format },
        };
        return setSessionCookie(Response.json(resp), setCookieHeader);
      }

      let allTags: string[] = [];
      if (personal) {
        const casing = new Map(
          existingTagValues.map((t) => [t.toLowerCase(), t]),
        );
        for (const row of newBookmarks) {
          row.tags = deduplicateTagsCaseInsensitive(row.tags).map((tag) => {
            const key = tag.toLowerCase();
            if (!casing.has(key)) casing.set(key, tag);
            return casing.get(key)!;
          });
          checkPrivateImport(row);
          if (row.createdAt) {
            row.createdAt = new Date(row.createdAt).toISOString();
          }
        }
      } else {
        const records = await fetchOwnerTagRecords(oauthSession);
        for (const record of records) {
          if (record.value?.value) existingTagValues.push(record.value.value);
        }
        for (const row of newBookmarks) {
          row.tags = resolveTagCasing(row.tags, existingTagValues);
        }
        allTags = deduplicateTagsCaseInsensitive(
          newBookmarks.flatMap((row) => row.tags),
        );
      }

      // Probabilistically clean up old jobs (~10% of requests)
      if (Math.random() < 0.1) {
        await cleanupOldJobs().catch((err) =>
          console.error("Failed to cleanup old import jobs:", err)
        );
      }
      // Create the import job with chunked bookmarks
      const job = await createImportJob(
        oauthSession.did,
        format,
        total,
        skipped,
        newBookmarks,
        allTags,
        personal ? { privateKeys: usedKeys } : undefined,
      );

      const resp: ImportPrepareResponse = {
        success: true,
        jobId: job.id,
        total,
        skipped,
        toImport: newBookmarks.length,
        totalChunks: job.totalChunks,
        format,
      };
      return setSessionCookie(Response.json(resp), setCookieHeader);
    } catch (error: any) {
      if (personal) return privateFailure(error);
      console.error("Import prepare error:", error);
      return Response.json(
        { success: false, error: error.message } as ImportPrepareResponse,
        { status: 500 },
      );
    }
  };
  app = app.post("/api/import", prepare(false));
  app = app.post("/api/private-import", prepare(true));

  // Process one chunk
  app = app.post("/api/import/:jobId/process", async (ctx) => {
    const { jobId } = ctx.params;
    const personal = jobId.startsWith("private-");
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }
      const denied = await checkDestination(
        ctx.req,
        oauthSession.did,
        personal,
      );
      if (denied) return denied;

      const job = await getImportJob(jobId);

      if (!job) {
        return Response.json(
          {
            success: false,
            error: "Import job not found",
          } as ImportProcessResponse,
          { status: 404 },
        );
      }

      // Security: verify the job belongs to this user
      if (job.did !== oauthSession.did) {
        return Response.json(
          { success: false, error: "Forbidden" } as ImportProcessResponse,
          { status: 403 },
        );
      }

      // Supporter status is verified once at prepare-time and stamped on the
      // job. Trust the stamp here so mid-import PDS flakes or cache expiry
      // can't 403 an in-progress job.
      if (!job.supporterVerifiedAt) {
        return supporterRequiredResponse();
      }

      // If job already completed, return final result
      if (job.status === "completed") {
        const resp: ImportProcessResponse = {
          success: true,
          done: true,
          totalImported: job.imported,
          totalFailed: job.failed,
          remaining: 0,
          result: {
            imported: job.imported,
            skipped: job.skipped,
            failed: job.failed,
            total: job.total,
            format: job.format,
          },
        };
        return setSessionCookie(Response.json(resp), setCookieHeader);
      }

      // Get next pending chunk
      const chunk = await getNextPendingChunk(jobId);

      if (!chunk) {
        // No pending chunks left — mark job completed and create tags
        const finished = await markJobCompleted(jobId);
        if (!finished) {
          return setSessionCookie(
            Response.json({
              success: true,
              done: false,
              retryAfterMs: 1000,
              totalImported: job.imported,
              totalFailed: job.failed,
              remaining: job.totalChunks - job.processedChunks,
            }),
            setCookieHeader,
          );
        }
        const finalJob = await getImportJob(jobId);

        if (!personal && finalJob && finalJob.tags.length > 0) {
          await createNewTagRecords(oauthSession, finalJob.tags).catch((err) =>
            console.error("Failed to create tag records during import:", err)
          );
        }

        const resp: ImportProcessResponse = {
          success: true,
          done: true,
          totalImported: finalJob?.imported ?? job.imported,
          totalFailed: finalJob?.failed ?? job.failed,
          remaining: 0,
          result: {
            imported: finalJob?.imported ?? job.imported,
            skipped: finalJob?.skipped ?? job.skipped,
            failed: finalJob?.failed ?? job.failed,
            total: finalJob?.total ?? job.total,
            format: finalJob?.format ?? job.format,
          },
        };
        return setSessionCookie(Response.json(resp), setCookieHeader);
      }

      let chunkImported = chunk.imported;
      let chunkFailed = chunk.failed;
      if (personal) {
        try {
          await withPrivateWriter(oauthSession.did, async (library) => {
            const start = chunk.processedBookmarks;
            await library.importChunk(
              chunk.bookmarks.slice(start),
              chunk.reclaimed,
              async () => {
                if (!await renewImportChunk(chunk)) {
                  throw Error("Lease expired");
                }
              },
              async (count) => {
                const processed = start + count;
                if (
                  !await checkpointImportChunk(chunk, processed, processed, 0)
                ) {
                  throw Error("Import ownership changed");
                }
              },
            );
          });
          chunkImported = chunk.bookmarks.length;
        } catch (error) {
          await deferImportChunk(chunk);
          throw error;
        }
      } else {
        // Build write operations grouped per bookmark, then batch into
        // sub-batches of max 10 operations (AT Protocol applyWrites limit).
        const did = oauthSession.did;
        const MAX_WRITES = 10;

        // Group writes per bookmark so we can track imported/failed per bookmark
        const bookmarkWrites: {
          bookmark: typeof chunk.bookmarks[0];
          ops: any[];
        }[] = chunk.bookmarks.slice(chunk.processedBookmarks).map((b) => {
          const createdAt = b.createdAt || new Date().toISOString();
          const rkey = b.rkey;
          const bookmarkUri = `at://${did}/${BOOKMARK_COLLECTION}/${rkey}`;

          const ops: any[] = [
            {
              $type: "com.atproto.repo.applyWrites#create",
              collection: BOOKMARK_COLLECTION,
              rkey,
              value: { subject: b.url, createdAt, tags: b.tags },
            },
          ];

          // Strip known exporter/YouTube defaults ("- YouTube", "YouTube" and
          // the standard generic descriptions) only for recognized YouTube video
          // bookmarks, so they never become durable annotation metadata. A
          // placeholder-only entry writes no annotation at all and stays
          // eligible for the records-first preview queue, which fetches real
          // metadata later. Non-YouTube importer titles and descriptions are
          // preserved byte-for-byte even when they happen to equal a default
          // string (e.g. a Wikipedia article titled "YouTube"), and the bookmark
          // subject is always the original URL, byte-for-byte.
          const isYouTubeBookmark = parseYouTubeVideoUrl(b.url) !== null;
          const title = isYouTubeBookmark && isKnownDefaultYouTubeTitle(b.title)
            ? undefined
            : b.title;
          const description = isYouTubeBookmark &&
              isKnownDefaultYouTubeDescription(b.description)
            ? undefined
            : b.description;
          if (title || description) {
            ops.push({
              $type: "com.atproto.repo.applyWrites#create",
              collection: ANNOTATION_COLLECTION,
              rkey,
              value: {
                subject: bookmarkUri,
                title,
                description,
                createdAt,
              },
            });
          }

          return { bookmark: b, ops };
        });

        // Pack bookmarks into sub-batches that fit within MAX_WRITES
        const subBatches: typeof bookmarkWrites[] = [];
        let currentBatch: typeof bookmarkWrites = [];
        let currentOps = 0;

        for (const bw of bookmarkWrites) {
          if (
            currentOps + bw.ops.length > MAX_WRITES && currentBatch.length > 0
          ) {
            subBatches.push(currentBatch);
            currentBatch = [];
            currentOps = 0;
          }
          currentBatch.push(bw);
          currentOps += bw.ops.length;
        }
        if (currentBatch.length > 0) subBatches.push(currentBatch);

        let processed = chunk.processedBookmarks;

        for (const batch of subBatches) {
          if (!await renewImportChunk(chunk)) {
            throw new Error("Import ownership changed; retry to resume");
          }
          const writes = batch.flatMap((bw) => bw.ops);
          // A killed request may have committed externally before its checkpoint.
          // Recover only identical records at the persisted identities; never overwrite edits.
          if (chunk.reclaimed) {
            for (let i = writes.length - 1; i >= 0; i--) {
              const op = writes[i];
              const query = new URLSearchParams({
                repo: did,
                collection: op.collection,
                rkey: op.rkey,
              });
              const res = await oauthSession.makeRequest(
                "GET",
                `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.getRecord?${query}`,
              );
              if (res.ok) {
                const record = (await res.json()).value;
                if (
                  !Object.entries(op.value).filter(([, value]) =>
                    value !== undefined
                  ).every(([key, value]) =>
                    JSON.stringify(record?.[key]) === JSON.stringify(value)
                  )
                ) {
                  throw new Error(
                    "Imported record changed during recovery; refusing to overwrite it",
                  );
                }
                writes.splice(i, 1);
              } else {
                const error = await res.json().catch(() => ({}));
                if (
                  res.status !== 404 &&
                  !(res.status === 400 && error.error === "RecordNotFound")
                ) {
                  throw new Error(
                    "Could not verify import recovery; retry later",
                  );
                }
              }
            }
          }
          if (!await renewImportChunk(chunk)) {
            throw new Error("Import ownership changed; retry to resume");
          }
          try {
            const res = writes.length === 0
              ? new Response(null, { status: 200 })
              : await oauthSession.makeRequest(
                "POST",
                `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.applyWrites`,
                {
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ repo: did, writes }),
                },
              );

            if (res.ok) {
              chunkImported += batch.length;
            } else {
              if (
                res.status >= 500 || res.status === 429 || res.status === 408
              ) {
                throw new Error(
                  `Import write outcome unconfirmed (HTTP ${res.status})`,
                );
              }
              const errorText = await res.text();
              console.error(`Import applyWrites failed: ${errorText}`);
              chunkFailed += batch.length;
            }
          } catch (err) {
            console.warn("Import applyWrites outcome unconfirmed:", err);
            await deferImportChunk(chunk);
            const current = await getImportJob(jobId);
            return setSessionCookie(
              Response.json({
                success: true,
                done: false,
                retryAfterMs: 1000,
                totalImported: current?.imported ?? chunkImported,
                totalFailed: current?.failed ?? chunkFailed,
                remaining: current
                  ? current.totalChunks - current.processedChunks
                  : 0,
              }),
              setCookieHeader,
            );
          }
          processed += batch.length;
          if (
            !await checkpointImportChunk(
              chunk,
              processed,
              chunkImported,
              chunkFailed,
            )
          ) {
            throw new Error("Import ownership changed; retry to resume");
          }
        }
      }
      // Update chunk and job counters exactly once for this owner.
      if (!await completeChunk(chunk, chunkImported, chunkFailed)) {
        throw new Error("Import ownership changed");
      }

      // Reload job for updated counters
      const updatedJob = await getImportJob(jobId);
      const allDone = updatedJob &&
        updatedJob.processedChunks >= updatedJob.totalChunks;

      if (allDone && updatedJob) {
        await markJobCompleted(jobId);

        if (!personal && updatedJob.tags.length > 0) {
          await createNewTagRecords(oauthSession, updatedJob.tags).catch(
            (err) =>
              console.error(
                "Failed to create tag records during import:",
                err,
              ),
          );
        }
      }

      const remaining = updatedJob
        ? updatedJob.totalChunks - updatedJob.processedChunks
        : 0;

      const resp: ImportProcessResponse = {
        success: true,
        imported: chunkImported,
        failed: chunkFailed,
        totalImported: updatedJob?.imported ?? chunkImported,
        totalFailed: updatedJob?.failed ?? chunkFailed,
        remaining,
        done: !!allDone,
        result: allDone && updatedJob
          ? {
            imported: updatedJob.imported,
            skipped: updatedJob.skipped,
            failed: updatedJob.failed,
            total: updatedJob.total,
            format: updatedJob.format,
          }
          : undefined,
      };
      return setSessionCookie(Response.json(resp), setCookieHeader);
    } catch (error: any) {
      if (personal) return privateFailure(error);
      console.error("Import process error:", error);
      return Response.json(
        { success: false, error: error.message } as ImportProcessResponse,
        { status: 500 },
      );
    }
  });

  // Status endpoint
  app = app.get("/api/import/:jobId", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const { jobId } = ctx.params;
      const job = await getImportJob(jobId);

      if (!job) {
        return Response.json({ error: "Import job not found" }, {
          status: 404,
        });
      }

      if (job.did !== oauthSession.did) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }

      const resp = {
        jobId: job.id,
        status: job.status,
        total: job.total,
        skipped: job.skipped,
        imported: job.imported,
        failed: job.failed,
        totalChunks: job.totalChunks,
        processedChunks: job.processedChunks,
        format: job.format,
      };
      return setSessionCookie(Response.json(resp), setCookieHeader);
    } catch (error: any) {
      console.error("Import status error:", error);
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  return app;
}
