/**
 * Bookmark API routes.
 * Handles CRUD operations for user bookmarks stored on their PDS.
 * Enrichment metadata and notes are stored in annotation sidecar records.
 */

import { allowPublicSave } from "../../lib/private-bookmarks/defaults.ts";
import { getBaseUrl } from "../../lib/oauth-config.ts";
import { privateAccess } from "../../lib/private-bookmarks/auth.ts";
import { PrivateError } from "../../lib/private-bookmarks/store.ts";
import { readPrivateBookmarks } from "./private-bookmarks.ts";
import { exportBookmarksHtml } from "../../lib/bookmark-export.ts";
import type { SessionInterface } from "@tijs/atproto-oauth";
import type { App } from "../../lib/http-app.ts";
import {
  extractUrlMetadata,
  isNonEmptyUrlMetadata,
} from "../../lib/enrichment.ts";
import {
  extractRkey,
  fetchAnnotationMap,
  mapBookmarkRecord,
  writeAnnotation,
} from "../../lib/annotations.ts";
import {
  ANNOTATION_COLLECTION,
  BOOKMARK_COLLECTION,
  createAuthErrorResponse,
  createNewTagRecords,
  fetchOwnerAnnotationRecord,
  fetchOwnerBookmarkRecord,
  fetchOwnerBookmarkRecords,
  fetchOwnerTagRecords,
  getSessionFromRequest,
  isInvalidSwap,
  listAllRecords,
  setSessionCookie,
} from "../../lib/route-utils.ts";
import {
  deduplicateTagsCaseInsensitive,
  resolveTagCasing,
} from "../../shared/tag-utils.ts";
import { shouldReadFromMirror } from "../../lib/mirror-config.ts";
import { listAllBookmarks } from "../../mirror/queries.ts";
import {
  deleteBookmark,
  upsertAnnotation,
  upsertBookmark,
  upsertTag,
} from "../../mirror/upserts.ts";
import { autoEnrollIfNeeded } from "../../lib/auto-enroll.ts";
import { captureMessage } from "../../lib/sentry.ts";
import { invalidateCachedTags } from "../../lib/tag-cache.ts";
import { BOOKMARK_TITLE_MAX_LENGTH } from "../../shared/types.ts";
import { generateTidForTimestamp } from "../../lib/tid.ts";
import type {
  AddBookmarkRequest,
  AddBookmarkResponse,
  AnnotationRecord,
  CheckDuplicatesRequest,
  CheckDuplicatesResponse,
  EnrichedBookmark,
  ListBookmarksResponse,
  UpdateBookmarkTagsRequest,
  UpdateBookmarkTagsResponse,
} from "../../shared/types.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";

async function loadBookmarksFromPds(
  oauthSession: SessionInterface,
  requireComplete = false,
): Promise<EnrichedBookmark[]> {
  const [bookmarkRecords, annotationResult] = await Promise.all([
    listAllRecords(oauthSession, BOOKMARK_COLLECTION, { requireComplete }),
    fetchAnnotationMap(oauthSession, { requireComplete }),
  ]);

  return bookmarkRecords.map(
    (record: any) => {
      const rkey = extractRkey(record.uri);
      const annotation = rkey ? annotationResult.map.get(rkey) : undefined;
      return mapBookmarkRecord(record, annotation);
    },
  ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function registerBookmarkRoutes(app: App<any>): App<any> {
  // List bookmarks
  app = app.get("/api/bookmarks", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const mirrorDecision = await shouldReadFromMirror(oauthSession.did);
      if (mirrorDecision.fromMirror) {
        try {
          const bookmarks = await listAllBookmarks(oauthSession.did);
          // Safeguard: a backfill-complete mirror with 0 bookmarks is
          // suspicious — either the user genuinely has none (PDS will confirm),
          // or the tracking metadata is wrong. Either way, falling through costs
          // one PDS call; returning [] incorrectly costs the user all their data.
          if (bookmarks.length === 0) {
            captureMessage(
              "mirror empty safeguard: falling through to PDS",
              "debug",
              { did: oauthSession.did, op: "GET /api/bookmarks" },
            );
            throw new Error("mirror_empty_fallthrough");
          }
          const result: ListBookmarksResponse = { bookmarks };
          return setSessionCookie(Response.json(result), setCookieHeader);
        } catch (mirrorErr) {
          if (
            !(mirrorErr instanceof Error &&
              mirrorErr.message === "mirror_empty_fallthrough")
          ) {
            captureMessage(
              "mirror read fallback to PDS",
              "warning",
              {
                did: oauthSession.did,
                op: "GET /api/bookmarks",
                error: String(mirrorErr),
              },
            );
          }
          // Fall through to the PDS path below.
        }
      }

      const bookmarks = await loadBookmarksFromPds(oauthSession);

      const result: ListBookmarksResponse = { bookmarks };
      return setSessionCookie(Response.json(result), setCookieHeader);
    } catch (error: any) {
      console.error("Error listing bookmarks:", error);
      if (error.message?.includes("not found") || error.status === 400) {
        return Response.json({ bookmarks: [] });
      }
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  app = app.get("/api/bookmarks/export", async (ctx) => {
    try {
      const { session, setCookieHeader, error } = await getSessionFromRequest(
        ctx.req,
      );
      if (!session) return createAuthErrorResponse(error);

      const bookmarks = await loadBookmarksFromPds(session, true);
      const response = new Response(exportBookmarksHtml(bookmarks), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition":
            'attachment; filename="kipclip-bookmarks.html"',
          "Cache-Control": "private, no-store",
        },
      });
      return setSessionCookie(response, setCookieHeader);
    } catch (error) {
      console.warn("Bookmark export failed:", error);
      return Response.json({
        error: "Could not read your complete bookmark collection. Try again.",
      }, { status: 502 });
    }
  });

  // The legacy GET is always public HTML. Require an explicit, same-origin
  // choice tied to the active owner for pilot exports.
  app = app.post("/api/bookmarks/export", async (ctx) => {
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    const fail = (status: number, error: string) =>
      Response.json({ error }, { status, headers });
    if (ctx.req.headers.get("origin") !== new URL(getBaseUrl()).origin) {
      return fail(403, "Invalid export origin.");
    }
    const { session, setCookieHeader } = await getSessionFromRequest(ctx.req);
    if (!session) return fail(401, "Sign in to export bookmarks.");
    if (setCookieHeader) headers.set("Set-Cookie", setCookieHeader);
    const body = await ctx.req.json().catch(() => null);
    if (body?.did !== session.did || privateAccess(session.did) === "off") {
      return fail(403, "Reload Kipclip to check your account.");
    }
    const { scope, format } = body;
    if (
      !["public", "private", "all"].includes(scope) ||
      !["html", "json"].includes(format)
    ) {
      return fail(400, "Choose which bookmarks and file format to export.");
    }
    try {
      const publicRows = scope === "private"
        ? []
        : await loadBookmarksFromPds(session, true);
      const privateRows = scope === "public"
        ? []
        : await readPrivateBookmarks(session.did);
      if (!privateRows) {
        return fail(403, "Reconnect private bookmarks before exporting.");
      }
      const content = format === "json"
        ? JSON.stringify([
          ...publicRows.map((row) => ({ ...row, visibility: "public" })),
          ...privateRows.map((row) => ({ ...row, visibility: "private" })),
        ])
        : scope === "all"
        ? exportBookmarksHtml(publicRows, privateRows)
        : exportBookmarksHtml(scope === "private" ? privateRows : publicRows);
      headers.set(
        "Content-Type",
        format === "json"
          ? "application/json; charset=utf-8"
          : "text/html; charset=utf-8",
      );
      headers.set(
        "Content-Disposition",
        `attachment; filename="kipclip-${scope}-bookmarks.${format}"`,
      );
      return new Response(content, { headers });
    } catch (error) {
      if (error instanceof PrivateError) {
        return fail(error.status, error.message);
      }
      return fail(
        502,
        "Could not read all the selected bookmarks. No file was created. Try again.",
      );
    }
  });

  // Check for duplicate bookmarks by base URL
  app = app.post("/api/bookmarks/check-duplicates", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const body: CheckDuplicatesRequest = await ctx.req.json();
      if (!body.url) {
        return Response.json(
          { duplicates: [] } satisfies CheckDuplicatesResponse,
        );
      }

      const inputBase = normalizeUrlForMatching(body.url);
      if (!inputBase) {
        return Response.json(
          { duplicates: [] } satisfies CheckDuplicatesResponse,
        );
      }

      const records = await fetchOwnerBookmarkRecords(oauthSession);

      const duplicates: EnrichedBookmark[] = records
        .filter((record: any) =>
          normalizeUrlForMatching(record.value.subject) === inputBase
        )
        .map((record: any) => mapBookmarkRecord(record));

      const result: CheckDuplicatesResponse = { duplicates };
      return setSessionCookie(Response.json(result), setCookieHeader);
    } catch {
      // Duplicate check is advisory — never block saving
      return Response.json(
        { duplicates: [] } satisfies CheckDuplicatesResponse,
      );
    }
  });

  // Add bookmark
  app = app.post("/api/bookmarks", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const body: AddBookmarkRequest = await ctx.req.json();
      if (!await allowPublicSave(oauthSession.did, body)) {
        return Response.json({
          error:
            "Bookmark not saved. Reload Kipclip to check your default or explicitly choose Public.",
        }, { status: 409 });
      }
      // Auto-enroll on write so users who land via /save (skipping
      // /api/initial-data) still get tracked in TAP + mirrored. Without
      // this, bookmarks created by an untracked DID live on the PDS but
      // never reach the mirror, and disappear from the list on refresh
      // once the mirror gate opens. See: tangled.org/tijs.org/kipclip-appview/issues/1
      autoEnrollIfNeeded(oauthSession.did, oauthSession.pdsUrl ?? "");

      if (!body.url) {
        return Response.json({ error: "URL is required" }, { status: 400 });
      }

      try {
        const url = new URL(body.url);
        if (!url.protocol.startsWith("http")) {
          return Response.json(
            { error: "Only HTTP(S) URLs are supported" },
            { status: 400 },
          );
        }
      } catch {
        return Response.json({ error: "Invalid URL format" }, { status: 400 });
      }

      if (body.title !== undefined && typeof body.title !== "string") {
        return Response.json({ error: "Title must be a string" }, {
          status: 400,
        });
      }
      const customTitle = body.title?.trim();
      if (customTitle && customTitle.length > BOOKMARK_TITLE_MAX_LENGTH) {
        return Response.json({
          error:
            `Title must be at most ${BOOKMARK_TITLE_MAX_LENGTH} characters`,
        }, { status: 400 });
      }

      // Validate optional tags
      let validatedTags: string[] = [];
      let tagRecords: any[] | undefined;
      if (body.tags !== undefined) {
        if (!Array.isArray(body.tags)) {
          return Response.json(
            { error: "Tags must be an array" },
            { status: 400 },
          );
        }
        const cleaned = body.tags
          .filter((t): t is string => typeof t === "string")
          .map((t) => t.trim())
          .filter((t) => t.length > 0 && t.length <= 64);
        // Deduplicate case-insensitively, then resolve against existing tag casing
        const deduped = deduplicateTagsCaseInsensitive(cleaned);
        if (deduped.length > 0) {
          tagRecords = await fetchOwnerTagRecords(oauthSession);
          const existingValues = tagRecords.map((r: any) => r.value?.value)
            .filter(Boolean);
          validatedTags = resolveTagCasing(deduped, existingValues);
        }
      }

      const metadata = await extractUrlMetadata(body.url);
      if (customTitle) metadata.title = customTitle;
      const now = new Date();
      const createdAt = now.toISOString();

      const did = oauthSession.did;
      const record = { subject: body.url, createdAt, tags: validatedTags };
      let data: { uri: string; cid: string };
      let savedAnnotation: { uri: string; cid: string } | undefined;

      if (customTitle) {
        // Save the bookmark and its chosen title in one PDS transaction.
        const rkey = generateTidForTimestamp(now);
        const response = await oauthSession.makeRequest(
          "POST",
          `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.applyWrites`,
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              repo: did,
              writes: [
                {
                  $type: "com.atproto.repo.applyWrites#create",
                  collection: BOOKMARK_COLLECTION,
                  rkey,
                  value: record,
                },
                {
                  $type: "com.atproto.repo.applyWrites#create",
                  collection: ANNOTATION_COLLECTION,
                  rkey,
                  value: {
                    subject: `at://${did}/${BOOKMARK_COLLECTION}/${rkey}`,
                    ...metadata,
                    createdAt,
                  },
                },
              ],
            }),
          },
        );
        if (!response.ok) {
          throw new Error(`Failed to save bookmark: ${await response.text()}`);
        }
        ({ results: [data, savedAnnotation] } = await response.json());
      } else {
        const response = await oauthSession.makeRequest(
          "POST",
          `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.createRecord`,
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              repo: did,
              collection: BOOKMARK_COLLECTION,
              record,
            }),
          },
        );
        if (!response.ok) {
          throw new Error(`Failed to create record: ${await response.text()}`);
        }
        data = await response.json();
      }
      const rkey = extractRkey(data.uri);

      // Mirror-write bookmark immediately so the new row is visible on
      // refresh even if TAP isn't yet tracking this DID (race between
      // auto-enroll and the user's next request). Idempotent — TAP will
      // re-upsert the same row when its webhook fires.
      if (rkey) {
        await upsertBookmark({
          uri: data.uri,
          did: oauthSession.did,
          rkey,
          cid: data.cid,
          subject: body.url,
          createdAt,
          tags: validatedTags,
          enrichedTitle: metadata.title ?? null,
          enrichedDescription: metadata.description ?? null,
          enrichedFavicon: metadata.favicon ?? null,
          enrichedImage: metadata.image ?? null,
        }).catch((err) =>
          captureMessage("bookmark mirror-write failed", "warning", {
            op: "POST /api/bookmarks",
            did: oauthSession.did,
            error: String(err),
          })
        );
      }

      // Write annotation sidecar with same rkey, then mirror-upsert it. When
      // metadata is empty (e.g. a recognized YouTube URL whose oEmbed/page
      // fetch failed), no annotation sidecar or mirror row is written — the
      // records-first preview queue repairs the bookmark later. Persisting a
      // subject+createdAt-only annotation would shadow real metadata on a
      // future re-enrich.
      if (rkey && isNonEmptyUrlMetadata(metadata)) {
        const annotation: AnnotationRecord = {
          subject: data.uri,
          ...metadata,
          createdAt,
        };
        const mirrorAnnotation = (uri: string, cid: string) =>
          upsertAnnotation({
            uri,
            did,
            rkey,
            cid,
            subject: data.uri,
            title: annotation.title ?? null,
            description: annotation.description ?? null,
            favicon: annotation.favicon ?? null,
            image: annotation.image ?? null,
            note: null,
          }).catch((err) =>
            captureMessage("annotation mirror-write failed", "warning", {
              op: "POST /api/bookmarks",
              did,
              error: String(err),
            })
          );
        if (savedAnnotation) {
          await mirrorAnnotation(savedAnnotation.uri, savedAnnotation.cid);
        } else {
          writeAnnotation(oauthSession, rkey, annotation)
            .then((result) => {
              if (result.ok && result.uri && result.cid) {
                return mirrorAnnotation(result.uri, result.cid);
              }
            })
            .catch((err) => console.error("Failed to create annotation:", err));
        }
      }

      const bookmark: EnrichedBookmark = {
        uri: data.uri,
        cid: data.cid,
        subject: body.url,
        createdAt,
        tags: validatedTags,
        title: metadata.title,
        description: metadata.description,
        favicon: metadata.favicon,
        image: metadata.image,
      };

      // Create PDS tag records for new tags, then mirror-write + invalidate cache
      // so GET /api/tags reflects new tags immediately without waiting for TAP.
      if (validatedTags.length > 0) {
        createNewTagRecords(oauthSession, validatedTags, tagRecords).then(
          (created) => {
            invalidateCachedTags(oauthSession.did);
            return Promise.all(
              created.map((tag) =>
                upsertTag({
                  uri: tag.uri,
                  did: oauthSession.did,
                  rkey: tag.uri.split("/").pop() ?? "",
                  cid: tag.cid,
                  value: tag.value,
                  createdAt: tag.createdAt,
                }).catch((err) =>
                  captureMessage("tag mirror-write failed", "warning", {
                    op: "POST /api/bookmarks (inline tag)",
                    did: oauthSession.did,
                    error: String(err),
                  })
                )
              ),
            );
          },
        ).catch((err) => console.error("Failed to create tag records:", err));
      }

      const result: AddBookmarkResponse = { success: true, bookmark };
      return setSessionCookie(Response.json(result), setCookieHeader);
    } catch (error: any) {
      console.error("Error creating bookmark:", error);
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  // Update bookmark
  app = app.patch("/api/bookmarks/:rkey", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const rkey = ctx.params.rkey;
      const body: UpdateBookmarkTagsRequest = await ctx.req.json();

      if (!Array.isArray(body.tags)) {
        return Response.json(
          { error: "Tags must be an array" },
          { status: 400 },
        );
      }

      if (body.url) {
        try {
          const urlObj = new URL(body.url);
          if (!urlObj.protocol.startsWith("http")) {
            return Response.json(
              { error: "Only HTTP(S) URLs are supported" },
              { status: 400 },
            );
          }
        } catch {
          return Response.json(
            { error: "Invalid URL format" },
            { status: 400 },
          );
        }
      }

      // Fetch existing bookmark and annotation in parallel — mirror-aware,
      // PDS fallback on miss/error.
      const [currentRecord, currentAnnotation] = await Promise.all([
        fetchOwnerBookmarkRecord(oauthSession, rkey),
        fetchOwnerAnnotationRecord(oauthSession, rkey).catch(() => null),
      ]);

      if (!currentRecord) {
        throw new Error(`Failed to get record: bookmark ${rkey} not found`);
      }
      const bookmarkUri = currentRecord.uri;
      const subject = body.url || currentRecord.value.subject;

      // Write clean bookmark record (standard fields only)
      const record = {
        subject,
        createdAt: currentRecord.value.createdAt,
        tags: body.tags,
      };

      // Extract existing annotation data to preserve favicon/image
      const existingAnnotation: Partial<AnnotationRecord> =
        currentAnnotation?.value ?? {};

      // Resolve enrichment: prefer body values, then annotation, then $enriched
      const enriched = currentRecord.value.$enriched || {};
      const existing = {
        title: existingAnnotation.title || enriched.title,
        description: existingAnnotation.description || enriched.description,
        favicon: existingAnnotation.favicon || enriched.favicon,
        image: existingAnnotation.image || enriched.image,
        note: existingAnnotation.note,
      };
      const title = body.title !== undefined ? body.title : existing.title;
      const description = body.description !== undefined
        ? body.description
        : existing.description;

      // Write annotation sidecar with enrichment + note
      const annotation: AnnotationRecord = {
        subject: bookmarkUri,
        title,
        description,
        favicon: existing.favicon,
        image: existing.image,
        note: body.note,
        createdAt: currentRecord.value.createdAt,
      };

      // Run bookmark and annotation writes in parallel.
      // swapRecord pins the put to the cid we just read so a concurrent edit
      // (other tab/device that wrote between our read and our put) can't be
      // silently overwritten — PDS rejects with InvalidSwap and the client
      // gets a 409 to retry on fresh state.
      const [putResult, annotationWritten] = await Promise.all([
        oauthSession.makeRequest(
          "POST",
          `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.putRecord`,
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              repo: oauthSession.did,
              collection: BOOKMARK_COLLECTION,
              rkey,
              record,
              swapRecord: currentRecord.cid,
            }),
          },
        ),
        writeAnnotation(oauthSession, rkey, annotation),
      ]);

      if (!putResult.ok) {
        const errorText = await putResult.text();
        if (isInvalidSwap(putResult.status, errorText)) {
          return Response.json(
            {
              error: "concurrent_edit",
              message:
                "This bookmark was modified by another tab or device. Refresh and try again.",
            },
            { status: 409 },
          );
        }
        throw new Error(`Failed to update record: ${errorText}`);
      }

      const data = await putResult.json();

      // Mirror-write bookmark + annotation so the edit is visible
      // immediately on refresh without waiting for the TAP webhook
      // round-trip. Idempotent — TAP will re-upsert the same row.
      await upsertBookmark({
        uri: data.uri,
        did: oauthSession.did,
        rkey,
        cid: data.cid,
        subject,
        createdAt: record.createdAt,
        tags: record.tags,
        enrichedTitle: title ?? null,
        enrichedDescription: description ?? null,
        enrichedFavicon: existing.favicon ?? null,
        enrichedImage: existing.image ?? null,
      }).catch((err) =>
        captureMessage("bookmark mirror-write failed", "warning", {
          op: "PATCH /api/bookmarks/:rkey",
          did: oauthSession.did,
          error: String(err),
        })
      );
      if (
        annotationWritten.ok && annotationWritten.uri && annotationWritten.cid
      ) {
        upsertAnnotation({
          uri: annotationWritten.uri,
          did: oauthSession.did,
          rkey,
          cid: annotationWritten.cid,
          subject: bookmarkUri,
          title: annotation.title ?? null,
          description: annotation.description ?? null,
          favicon: annotation.favicon ?? null,
          image: annotation.image ?? null,
          note: annotation.note ?? null,
        }).catch((err) =>
          captureMessage("annotation mirror-write failed", "warning", {
            op: "PATCH /api/bookmarks/:rkey",
            did: oauthSession.did,
            error: String(err),
          })
        );
      }

      // If annotation write failed (old scope), fall back to $enriched
      if (!annotationWritten.ok) {
        console.warn("Annotation write failed, falling back to $enriched");
        const fallback = {
          ...record,
          $enriched: {
            title,
            description,
            favicon: existing.favicon,
            image: existing.image,
          },
        };
        await oauthSession.makeRequest(
          "POST",
          `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.putRecord`,
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              repo: oauthSession.did,
              collection: BOOKMARK_COLLECTION,
              rkey,
              record: fallback,
            }),
          },
        ).catch(() => {});
      }

      const bookmark: EnrichedBookmark = {
        uri: data.uri,
        cid: data.cid,
        subject,
        createdAt: record.createdAt,
        tags: record.tags,
        title,
        description,
        favicon: existing.favicon,
        image: existing.image,
        note: body.note,
      };

      const result: UpdateBookmarkTagsResponse = { success: true, bookmark };
      return setSessionCookie(Response.json(result), setCookieHeader);
    } catch (error: any) {
      console.error("Error updating bookmark tags:", error);
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  // Re-enrich bookmark (refresh metadata from URL)
  app = app.post("/api/bookmarks/:rkey/enrich", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const rkey = ctx.params.rkey;

      const currentRecord = await fetchOwnerBookmarkRecord(oauthSession, rkey);
      if (!currentRecord) {
        throw new Error(`Failed to get record: bookmark ${rkey} not found`);
      }
      const metadata = await extractUrlMetadata(currentRecord.value.subject);

      // Empty metadata (e.g. a recognized YouTube video whose oEmbed/page
      // fetch failed) must never replace good metadata with an empty record.
      // Surface an explicit retryable failure and leave the existing
      // annotation sidecar and any $enriched fallback untouched.
      if (!isNonEmptyUrlMetadata(metadata)) {
        return Response.json({
          success: false,
          error: "metadata_unavailable",
          message: "URL metadata is temporarily unavailable; try again later.",
        }, { status: 503 });
      }

      // Background refresh preserves saved titles, summaries, and images.
      const currentAnnotation = await fetchOwnerAnnotationRecord(
        oauthSession,
        rkey,
      ).catch(() => null);
      const existingNote: string | undefined = currentAnnotation?.value?.note;
      const previous = currentAnnotation?.value;
      const fallback = currentRecord.value.$enriched;
      metadata.title = previous?.title || fallback?.title || metadata.title;
      if (!metadata.description?.trim()) {
        metadata.description = previous?.description || fallback?.description;
      }
      metadata.image ||= previous?.image || fallback?.image;

      // Write to annotation sidecar
      const annotation: AnnotationRecord = {
        subject: currentRecord.uri,
        title: metadata.title,
        description: metadata.description,
        favicon: metadata.favicon,
        image: metadata.image,
        note: existingNote,
        createdAt: currentRecord.value.createdAt,
      };

      const { ok: annotationOk, uri: annotationUri, cid: annotationCid } =
        await writeAnnotation(oauthSession, rkey, annotation);

      // Mirror-write annotation so re-enrich is visible immediately
      // without waiting for the TAP webhook to round-trip.
      if (annotationOk && annotationUri && annotationCid) {
        upsertAnnotation({
          uri: annotationUri,
          did: oauthSession.did,
          rkey,
          cid: annotationCid,
          subject: currentRecord.uri,
          title: annotation.title ?? null,
          description: annotation.description ?? null,
          favicon: annotation.favicon ?? null,
          image: annotation.image ?? null,
          note: annotation.note ?? null,
        }).catch((err) =>
          captureMessage("annotation mirror-write failed", "warning", {
            op: "POST /api/bookmarks/:rkey/enrich",
            did: oauthSession.did,
            error: String(err),
          })
        );
      }

      // Fallback to $enriched on bookmark
      if (!annotationOk) {
        const record = {
          ...currentRecord.value,
          $enriched: {
            title: metadata.title,
            description: metadata.description,
            favicon: metadata.favicon,
            image: metadata.image,
          },
        };
        await oauthSession.makeRequest(
          "POST",
          `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.putRecord`,
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              repo: oauthSession.did,
              collection: BOOKMARK_COLLECTION,
              rkey,
              record,
            }),
          },
        );
      }

      const bookmark: EnrichedBookmark = {
        uri: currentRecord.uri,
        cid: currentRecord.cid,
        subject: currentRecord.value.subject,
        createdAt: currentRecord.value.createdAt,
        tags: currentRecord.value.tags || [],
        title: metadata.title,
        description: metadata.description,
        favicon: metadata.favicon,
        image: metadata.image,
        note: existingNote,
      };

      return setSessionCookie(
        Response.json({ success: true, bookmark }),
        setCookieHeader,
      );
    } catch (error: any) {
      console.error("Error re-enriching bookmark:", error);
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  // Delete bookmark
  app = app.delete("/api/bookmarks/:rkey", async (ctx) => {
    try {
      const { session: oauthSession, setCookieHeader, error } =
        await getSessionFromRequest(ctx.req);
      if (!oauthSession) {
        return createAuthErrorResponse(error);
      }

      const rkey = ctx.params.rkey;

      const response = await oauthSession.makeRequest(
        "POST",
        `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.deleteRecord`,
        {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repo: oauthSession.did,
            collection: BOOKMARK_COLLECTION,
            rkey,
          }),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to delete record: ${errorText}`);
      }

      // Cancel queued actions immediately; do not wait for TAP's delete echo.
      await deleteBookmark(
        `at://${oauthSession.did}/${BOOKMARK_COLLECTION}/${rkey}`,
        oauthSession.did,
      ).catch((error) =>
        captureMessage("bookmark mirror-write failed", "warning", {
          op: "DELETE /api/bookmarks/:rkey",
          did: oauthSession.did,
          error: String(error),
        })
      );

      // Also delete annotation sidecar (fire-and-forget)
      oauthSession.makeRequest(
        "POST",
        `${oauthSession.pdsUrl}/xrpc/com.atproto.repo.deleteRecord`,
        {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repo: oauthSession.did,
            collection: ANNOTATION_COLLECTION,
            rkey,
          }),
        },
      ).catch(() => {});

      return setSessionCookie(
        Response.json({ success: true }),
        setCookieHeader,
      );
    } catch (error: any) {
      console.error("Error deleting bookmark:", error);
      return Response.json({ error: error.message }, { status: 500 });
    }
  });

  return app;
}
