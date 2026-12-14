import type { DbExecutor } from "../db.ts";

export const PILOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS reader_runs (
 did TEXT PRIMARY KEY, generation TEXT NOT NULL, senders TEXT NOT NULL,
 public_save INTEGER NOT NULL DEFAULT 0, cursor TEXT, bookmark_offset INTEGER NOT NULL DEFAULT 0, last_success TEXT, stats TEXT,
 lease TEXT, expires INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS reader_processed (
 did TEXT NOT NULL, generation TEXT NOT NULL, message_key TEXT NOT NULL, PRIMARY KEY(did,generation,message_key)
);
CREATE TABLE IF NOT EXISTS reader_suggestions (
 did TEXT NOT NULL, article_url TEXT NOT NULL, ranking_id INTEGER NOT NULL, PRIMARY KEY(did,article_url)
);
CREATE TABLE IF NOT EXISTS reader_publications (
 did TEXT NOT NULL, article_url TEXT NOT NULL, rkey TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(did, article_url)
);
`;
export async function pilot(db: DbExecutor, did: string) {
  const [row] = (await db.execute({
    sql:
      "SELECT generation,senders,public_save,cursor,last_success,stats,bookmark_offset FROM reader_runs WHERE did=?",
    args: [did],
  })).rows;
  if (!row) return null;
  return {
    generation: String(row[0]),
    senders: JSON.parse(String(row[1])) as string[],
    publicSave: Boolean(row[2]),
    cursor: row[3] as string | null,
    bookmarkOffset: Number(row[6]),
    lastSuccess: row[4],
    stats: row[5] ? JSON.parse(String(row[5])) : null,
  };
}
export function sources(input: unknown): string[] {
  if (
    !Array.isArray(input) || input.length > 50 ||
    input.some((s) =>
      typeof s !== "string" || s.length > 254 ||
      !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(s)
    )
  ) throw new TypeError("Enter complete newsletter email addresses");
  return [...new Set(input.map((s) => s.toLowerCase()))];
}
export async function configurePilot(
  db: DbExecutor,
  did: string,
  senders: string[],
  publicSave: boolean,
) {
  await db.execute({
    sql:
      `INSERT INTO reader_runs (did,generation,senders,public_save) VALUES(?,?,?,?)
 ON CONFLICT(did) DO UPDATE SET generation=excluded.generation,senders=excluded.senders,public_save=excluded.public_save,
 cursor=CASE WHEN senders=excluded.senders THEN cursor ELSE NULL END,lease=NULL,expires=0`,
    args: [
      did,
      crypto.randomUUID(),
      JSON.stringify(sources(senders)),
      Number(publicSave),
    ],
  });
}

export async function claimPilot(
  db: DbExecutor,
  did: string,
  now = Date.now(),
) {
  const token = crypto.randomUUID();
  const claim = await db.execute({
    sql: "UPDATE reader_runs SET lease=?,expires=? WHERE did=? AND expires<=?",
    args: [token, now + 30 * 60_000, did, now],
  });
  if (!claim.rowsAffected) return null;
  return token;
}
export async function requireLease(
  db: DbExecutor,
  did: string,
  token: string,
  now = Date.now(),
) {
  const result = await db.execute({
    sql: "SELECT 1 FROM reader_runs WHERE did=? AND lease=? AND expires>?",
    args: [did, token, now],
  });
  if (!result.rows.length) throw new Error("Ranking stopped or superseded");
}
export function verifiedArticle(url: string, approved: Set<string>) {
  try {
    const u = new URL(url);
    return approved.has(u.href) && u.protocol === "https:" && !u.port &&
      !u.search && !u.hash && !u.username && !u.password &&
      !/^(?:localhost|[\d.]+|\[)|\.(?:local|internal)$/i.test(u.hostname) &&
      /^\/[a-z0-9_./-]+$/i.test(u.pathname) && u.pathname.length > 1 &&
      !/(?:token|receipt|sign-?in|login|account|auth|unsubscribe|verify|invite|redirect|[a-z0-9_-]{48,})/i
        .test(u.pathname);
  } catch {
    return false;
  }
}

// Refresh a bounded page after feedback, without reopening mail or enabling
// publication. Oldest first so every outstanding suggestion gets a turn.
export async function staleSuggestions(
  db: DbExecutor,
  did: string,
  limit = 12,
) {
  const result = await db.execute({
    sql:
      `SELECT s.article_url,COALESCE(s.preview_title,r.article_title),s.description FROM reader_suggestions s
 JOIN reader_rankings r ON r.did=s.did AND r.id=s.ranking_id AND r.article_url=s.article_url
 WHERE s.did=? AND r.updated_at < (SELECT MAX(created_at) FROM reader_signals WHERE did=? AND label IN ('positive','negative'))
 AND NOT EXISTS (SELECT 1 FROM reader_signals l WHERE l.did=s.did AND l.article_url=s.article_url AND l.label!='impression')
 ORDER BY r.updated_at,r.id LIMIT ?`,
    args: [did, did, limit],
  });
  return result.rows.map(([url, title, description]) => ({
    url: String(url),
    title: String(title),
    excerpt: typeof description === "string" ? description : undefined,
  }));
}

// Removing a bookmark before the offset shifts the next page. Prioritize
// missing scores and use the remaining slots for the usual rotation.
export function bookmarkBatch<T extends { url: string }>(
  items: T[],
  prior: ReadonlyMap<string, unknown>,
  offset: number,
) {
  const missing = items.filter((item) => !prior.has(item.url)).slice(0, 12);
  const selected = new Set(missing.map((item) => item.url));
  return [
    ...missing,
    ...items.slice(offset, offset + 12).filter((item) =>
      !selected.has(item.url)
    ),
  ].slice(0, 12);
}
