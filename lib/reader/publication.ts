import type { DbExecutor } from "../db.ts";
import { generateTidForTimestamp } from "../tid.ts";
import { getRecord, type ReaderSession, saveBookmark } from "./actions.ts";
import { verifiedArticle } from "./pilot.ts";
import { upsertBookmark } from "../../mirror/upserts.ts";

/** One durable record key per account/URL, including a lost create response. */
export async function publishArticle(
  db: DbExecutor,
  session: ReaderSession,
  collection: string,
  url: string,
  tag: string,
  approved: Set<string>,
  authorize: () => Promise<void>,
) {
  if (!verifiedArticle(url, approved)) throw new Error("Unverified article");
  const did = session.did;
  await authorize();
  // A later newsletter batch must not publish a manually saved suggestion,
  // including a one-off private save by someone with a public default.
  const claim = await db.execute({
    sql: `INSERT INTO reader_publications(did,article_url,rkey)
 SELECT ?,?,? WHERE NOT EXISTS (
   SELECT 1 FROM reader_discoveries WHERE did=? AND article_url=? AND saved_at IS NOT NULL
 )
 ON CONFLICT(did,article_url) DO UPDATE SET rkey=reader_publications.rkey RETURNING rkey,completed`,
    args: [did, url, generateTidForTimestamp(new Date()), did, url],
  });
  if (!claim.rows.length) return;
  const [key, done] = claim.rows[0];
  if (done) return;
  const rkey = String(key);
  let record = await getRecord(session, { collection, rkey });
  if (!record) {
    await authorize();
    record = await saveBookmark(session, collection, {
      subject: url,
      tags: [tag],
      rkey,
    });
  }
  if (
    record.value.subject !== url || !Array.isArray(record.value.tags) ||
    !record.value.tags.includes(tag)
  ) throw new Error("Public record changed");
  await authorize();
  await upsertBookmark({
    uri: `at://${did}/${collection}/${rkey}`,
    did,
    rkey,
    cid: record.cid,
    subject: url,
    tags: record.value.tags,
    createdAt: String(record.value.createdAt),
  }, db);
  await db.execute({
    sql:
      "UPDATE reader_publications SET completed=1 WHERE did=? AND article_url=? AND rkey=?",
    args: [did, url, rkey],
  });
}
