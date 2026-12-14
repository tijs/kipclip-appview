import { db } from "../db.ts";
import { BOOKMARK_COLLECTION as collection } from "../route-utils.ts";
import { generateTidForTimestamp } from "../tid.ts";
import {
  getBookmark,
  getMirrorPreferences,
  listAllBookmarks,
} from "../../mirror/queries.ts";
import { upsertBookmark } from "../../mirror/upserts.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import { tagIncludes } from "../../shared/tag-utils.ts";
import {
  addBookmarkTag,
  getRecord,
  type ReaderSession,
  saveBookmark,
} from "./actions.ts";
import { changed } from "./service.ts";

// Manual consent is bound to the exact URL and tag displayed in the dialog.
// This does not grant any auto-save permission.
export async function saveSuggestion(session: ReaderSession, input: {
  id: number;
  rankedAt: string;
  url: string;
  tag: string;
}) {
  const { did } = session;
  const { url, tag } = input;
  const configured = (await getMirrorPreferences(did))?.readingListTag ||
    "toread";
  if (
    tag !== configured || !tag.trim() || tag !== tag.trim() || tag.length > 64
  ) changed();
  const current = await db.execute({
    sql:
      `SELECT 1 FROM reader_suggestions s JOIN reader_rankings r ON r.did=s.did AND r.article_url=s.article_url
 WHERE s.did=? AND s.article_url=? AND r.id=? AND r.updated_at=?`,
    args: [did, url, input.id, input.rankedAt],
  });
  if (!current.rows.length) changed();
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" || parsed.username || parsed.password ||
    parsed.port || !parsed.hostname.includes(".") ||
    /^(?:[\d.]+|\[)|\.(?:local|internal)$/i.test(parsed.hostname)
  ) changed();
  const existing = (await listAllBookmarks(did)).find((b) =>
    normalizeUrlForMatching(b.subject) === url
  );
  const existingKey = existing?.uri.split("/").pop();
  // A lost network response must retry with the same record key.
  const [claim] = (await db.execute({
    sql: `UPDATE reader_discoveries SET rkey=COALESCE(rkey,?)
 WHERE did=? AND article_url=? AND saved_at IS NULL AND EXISTS (SELECT 1 FROM reader_suggestions WHERE did=? AND article_url=?) RETURNING rkey`,
    args: [
      existingKey || generateTidForTimestamp(new Date()),
      did,
      url,
      did,
      url,
    ],
  })).rows;
  if (!claim) changed();
  const rkey = String(claim[0]);
  const ref = { collection, rkey };
  const uri = `at://${did}/${collection}/${rkey}`;
  let record = await getRecord(session, ref);
  if (record) {
    if (normalizeUrlForMatching(String(record.value.subject)) !== url) {
      changed();
    }
    if (
      !Array.isArray(record.value.tags) || !tagIncludes(record.value.tags, tag)
    ) {
      await addBookmarkTag(session, ref, tag, record.cid);
      record = await getRecord(session, ref);
    }
  } else {
    if (existingKey) changed();
    record = await saveBookmark(session, collection, {
      subject: url,
      tags: [tag],
      rkey,
    });
  }
  if (
    !record || normalizeUrlForMatching(String(record.value.subject)) !== url ||
    !Array.isArray(record.value.tags) || !tagIncludes(record.value.tags, tag) ||
    typeof record.value.createdAt !== "string"
  ) changed();
  const verified = record;
  await db.transaction(async (tx) => {
    const result = await tx.execute({
      sql:
        `UPDATE reader_discoveries SET saved_at=? WHERE did=? AND article_url=? AND rkey=? AND saved_at IS NULL`,
      args: [new Date().toISOString(), did, url, rkey],
    });
    if (!result.rowsAffected) changed();
    const [prior] = (await tx.execute({
      sql:
        "SELECT cid,enriched_title,enriched_description,enriched_favicon,enriched_image FROM bookmarks WHERE uri=? AND did=?",
      args: [uri, did],
    })).rows;
    if (prior && prior[0] !== verified.cid && prior[0] !== existing?.cid) {
      changed();
    }
    // Only the URL and reading-list tag go to the PDS. Never copy email previews.
    await upsertBookmark({
      uri,
      did,
      rkey,
      cid: verified.cid,
      subject: String(verified.value.subject),
      tags: verified.value.tags as string[],
      createdAt: String(verified.value.createdAt),
      enrichedTitle: prior?.[1] as string | null,
      enrichedDescription: prior?.[2] as string | null,
      enrichedFavicon: prior?.[3] as string | null,
      enrichedImage: prior?.[4] as string | null,
    }, tx);
    await tx.execute({
      sql: "DELETE FROM reader_suggestions WHERE did=? AND article_url=?",
      args: [did, url],
    });
  });
  return await getBookmark(uri);
}
