import { db } from "../db.ts";

// Presence means private. This must survive grant expiry, disconnect and
// feature rollback. Never export this table to the public preferences record.
export async function bookmarkDefault(did: string) {
  const { rows } = await db.execute({
    sql: "SELECT 1 FROM private_bookmark_defaults WHERE did = ?",
    args: [did],
  });
  return rows.length ? "private" as const : "public" as const;
}

export async function setBookmarkDefault(
  did: string,
  visibility: "private" | "public",
) {
  await db.execute({
    sql: visibility === "private"
      ? "INSERT OR IGNORE INTO private_bookmark_defaults (did) VALUES (?)"
      : "DELETE FROM private_bookmark_defaults WHERE did = ?",
    args: [did],
  });
}

// Even a stale tab or legacy client must never turn an implicit save public.
export async function allowPublicSave(
  did: string,
  request: { visibility?: unknown; did?: unknown },
) {
  if (request.visibility !== undefined) {
    return request.visibility === "public" && request.did === did;
  }
  return await bookmarkDefault(did) === "public";
}
