/**
 * Bulk operations API route.
 * Handles batch delete, add-tags, and remove-tags operations for bookmarks.
 */

import type { App } from "../../lib/http-app.ts";
import { extractRkey, mapBookmarkRecord } from "../../lib/annotations.ts";
import {
  ANNOTATION_COLLECTION,
  BOOKMARK_COLLECTION,
  createAuthErrorResponse,
  createNewTagRecords,
  fetchOwnerAnnotationRecord,
  fetchOwnerBookmarkRecord,
  getSessionFromRequest,
  isInvalidSwap,
  setSessionCookie,
} from "../../lib/route-utils.ts";
import type {
  AnnotationRecord,
  BulkOperationRequest,
  BulkOperationResponse,
  EnrichedBookmark,
} from "../../shared/types.ts";
import { tagIncludes } from "../../shared/tag-utils.ts";
import { deleteBookmark, upsertBookmark } from "../../mirror/upserts.ts";
import { captureMessage } from "../../lib/sentry.ts";

const MAX_WRITES = 10;

export function registerBulkRoutes(app: App<any>): App<any> {
  app = app.post("/api/bookmarks/bulk", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const body: BulkOperationRequest = await ctx.req.json();

      if (!body.action || !Array.isArray(body.uris) || body.uris.length === 0) {
        return Response.json(
          { error: "action and uris[] are required" },
          { status: 400 },
        );
      }

      if (
        (body.action === "add-tags" || body.action === "remove-tags") &&
        (!Array.isArray(body.tags) || body.tags.length === 0)
      ) {
        return Response.json(
          { error: "tags[] is required for tag operations" },
          { status: 400 },
        );
      }

      const prefix = `at://${oauthSession.did}/${BOOKMARK_COLLECTION}/`;
      if (
        body.uris.some((uri) =>
          typeof uri !== "string" || !uri.startsWith(prefix) ||
          !/^[a-zA-Z0-9._~:-]{1,512}$/.test(uri.slice(prefix.length)) ||
          [".", ".."].includes(uri.slice(prefix.length))
        )
      ) {
        return Response.json({
          error: "Select public bookmarks from your own account.",
        }, { status: 400 });
      }

      let result: BulkOperationResponse;

      switch (body.action) {
        case "delete":
          result = await bulkDelete(oauthSession, body.uris);
          break;
        case "add-tags":
          result = await bulkUpdateTags(
            oauthSession,
            body.uris,
            body.tags!,
            "add",
          );
          break;
        case "remove-tags":
          result = await bulkUpdateTags(
            oauthSession,
            body.uris,
            body.tags!,
            "remove",
          );
          break;
        default:
          return Response.json(
            { error: "Invalid action" },
            { status: 400 },
          );
      }

      return setSessionCookie(Response.json(result), setCookieHeader);
    } catch (error: any) {
      console.error("Bulk operation error:", error);
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  return app;
}

/**
 * Bulk delete bookmarks via applyWrites batches.
 * Annotation sidecar deletes are fire-and-forget.
 */
async function bulkDelete(
  oauthSession: any,
  uris: string[],
): Promise<BulkOperationResponse> {
  const did = oauthSession.did;
  const rkeys = uris.map((uri) => extractRkey(uri)).filter(Boolean) as string[];

  // Build delete operations for bookmarks, keeping URI association
  const deleteOps = rkeys.map((rkey, i) => ({
    $type: "com.atproto.repo.applyWrites#delete",
    collection: BOOKMARK_COLLECTION,
    rkey,
    _uri: uris[i], // track which URI this op belongs to
  }));

  // Batch into groups of MAX_WRITES
  let succeeded = 0;
  let failed = 0;
  const errors: string[] = [];
  const deletedUris: string[] = [];

  for (let i = 0; i < deleteOps.length; i += MAX_WRITES) {
    const batch = deleteOps.slice(i, i + MAX_WRITES);
    // Strip internal _uri before sending to PDS
    const writes = batch.map(({ _uri: _, ...op }) => op);
    try {
      const res = await oauthSession.makeRequest(
        "POST",
        `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.applyWrites`,
        {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repo: did, writes }),
        },
      );

      if (res.ok) {
        for (const op of batch) {
          await deleteBookmark(
            `at://${did}/${BOOKMARK_COLLECTION}/${op.rkey}`,
            did,
          ).catch((error) =>
            captureMessage("bookmark mirror-write failed", "warning", {
              op: "bulk delete",
              did,
              error: String(error),
            })
          );
        }
        succeeded += batch.length;
        for (const op of batch) deletedUris.push(op._uri);
      } else {
        const errorText = await res.text();
        console.error("Bulk delete batch failed:", errorText);
        failed += batch.length;
        errors.push(`Batch failed: ${errorText}`);
      }
    } catch (err: any) {
      console.error("Bulk delete batch error:", err);
      failed += batch.length;
      errors.push(`Batch error: ${err.message}`);
    }
  }

  // Fire-and-forget: delete annotation sidecars
  const annotationOps = deletedUris.map((uri) => ({
    $type: "com.atproto.repo.applyWrites#delete",
    collection: ANNOTATION_COLLECTION,
    rkey: extractRkey(uri),
  }));

  for (let i = 0; i < annotationOps.length; i += MAX_WRITES) {
    const batch = annotationOps.slice(i, i + MAX_WRITES);
    oauthSession.makeRequest(
      "POST",
      `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.applyWrites`,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: did, writes: batch }),
      },
    ).catch(() => {});
  }

  return {
    success: failed === 0,
    succeeded,
    failed,
    errors: errors.length > 0 ? errors : undefined,
    deletedUris,
  };
}

/**
 * Bulk update tags on bookmarks.
 * Fetches each bookmark, modifies tags, writes back via putRecord.
 * Returns updated EnrichedBookmark[] for frontend state sync.
 */
async function bulkUpdateTags(
  oauthSession: any,
  uris: string[],
  tags: string[],
  mode: "add" | "remove",
): Promise<BulkOperationResponse> {
  let succeeded = 0;
  let failed = 0;
  const errors: string[] = [];
  const updatedBookmarks: EnrichedBookmark[] = [];

  // Process bookmarks with concurrency limit
  const CONCURRENCY = 5;
  for (let i = 0; i < uris.length; i += CONCURRENCY) {
    const batch = uris.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((uri) => updateBookmarkTags(oauthSession, uri, tags, mode)),
    );

    for (const result of results) {
      if (result.status === "fulfilled" && result.value) {
        succeeded++;
        updatedBookmarks.push(result.value);
      } else {
        failed++;
        const reason = result.status === "rejected"
          ? result.reason?.message
          : "Unknown error";
        errors.push(reason);
      }
    }
  }

  // Create new tag records if adding tags
  if (mode === "add" && succeeded > 0) {
    await createNewTagRecords(oauthSession, tags).catch((err) =>
      console.error("Failed to create tag records:", err)
    );
  }

  return {
    success: failed === 0,
    succeeded,
    failed,
    errors: errors.length > 0 ? errors : undefined,
    bookmarks: updatedBookmarks,
  };
}

/**
 * Update tags on a single bookmark record.
 * Fetches the current record, modifies tags, writes back.
 */
async function updateBookmarkTags(
  oauthSession: any,
  uri: string,
  tags: string[],
  mode: "add" | "remove",
): Promise<EnrichedBookmark | null> {
  const rkey = extractRkey(uri);
  if (!rkey) throw new Error(`Invalid URI: ${uri}`);

  // Fetch current bookmark and annotation in parallel — mirror-aware,
  // PDS fallback on miss/error.
  const [currentRecord, currentAnnotation] = await Promise.all([
    fetchOwnerBookmarkRecord(oauthSession, rkey),
    fetchOwnerAnnotationRecord(oauthSession, rkey).catch(() => null),
  ]);

  if (!currentRecord) {
    throw new Error(`Failed to get bookmark: ${rkey} not found`);
  }

  const currentTags: string[] = currentRecord.value.tags || [];

  // Compute new tags (case-insensitive)
  let newTags: string[];
  if (mode === "add") {
    const result = [...currentTags];
    for (const tag of tags) {
      if (!tagIncludes(result, tag)) {
        result.push(tag);
      }
    }
    newTags = result;
  } else {
    newTags = currentTags.filter((t) => !tagIncludes(tags, t));
  }

  // Write updated bookmark record
  const record = {
    subject: currentRecord.value.subject,
    createdAt: currentRecord.value.createdAt,
    tags: newTags,
  };

  const putResult = await oauthSession.makeRequest(
    "POST",
    `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.putRecord`,
    {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: oauthSession.did,
        collection: BOOKMARK_COLLECTION,
        rkey,
        record,
        // CAS — see lib/route-utils.ts isInvalidSwap. Bulk shows the
        // hazard most: 100 items × N % stale-mirror window = a real
        // chance one item lost a concurrent edit pre-CAS.
        swapRecord: currentRecord.cid,
      }),
    },
  );

  if (!putResult.ok) {
    const errorText = await putResult.text();
    if (isInvalidSwap(putResult.status, errorText)) {
      throw new Error(
        `Concurrent edit on ${rkey}: bookmark was modified by another tab/device`,
      );
    }
    throw new Error(`Failed to update bookmark: ${errorText}`);
  }

  const putData = await putResult.json();

  // Build enriched bookmark from annotation data
  const annotation: AnnotationRecord | undefined = currentAnnotation
    ? (currentAnnotation.value as AnnotationRecord)
    : undefined;

  // The same record boundary schedules actions and supersedes removed tags
  // immediately, including before TAP has echoed this bulk edit.
  await upsertBookmark({
    uri: putData.uri ?? currentRecord.uri,
    did: oauthSession.did,
    rkey,
    cid: putData.cid,
    subject: record.subject,
    createdAt: record.createdAt,
    tags: record.tags,
    enrichedTitle: annotation?.title ?? null,
    enrichedDescription: annotation?.description ?? null,
    enrichedFavicon: annotation?.favicon ?? null,
    enrichedImage: annotation?.image ?? null,
  }).catch((error) =>
    captureMessage("bookmark mirror-write failed", "warning", {
      op: "bulk tag update",
      did: oauthSession.did,
      error: String(error),
    })
  );

  return mapBookmarkRecord({ ...putData, value: record }, annotation);
}
