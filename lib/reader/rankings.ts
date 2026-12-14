/**
 * Cached ranking decisions for the news reader.
 *
 * Every model call is stored with its model id and prompt hash, together with
 * the raw score and the calibrated probability that was used for ordering and
 * the save gate. The cache is per user and can be exported or deleted with the
 * rest of the learning data.
 */
import type { DbExecutor } from "../db.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import type { RankResponse } from "./ranking.ts";

export const READER_RANKING_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS reader_rankings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    did TEXT NOT NULL,
    article_url TEXT NOT NULL,
    article_title TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL,
    prompt_key TEXT NOT NULL,
    raw_score REAL NOT NULL,
    calibrated REAL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_reader_rankings_decision
    ON reader_rankings(did, article_url, model_id, prompt_key);
  CREATE INDEX IF NOT EXISTS idx_reader_rankings_did_url
    ON reader_rankings(did, article_url, updated_at DESC);
`;

const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/;
const MAX_TITLE = 500;
const MAX_MODEL = 100;
const MAX_PROMPT_KEY = 200;
const MAX_REASON = 200;

export interface RankingInput {
  url: string;
  title?: string;
  modelId: string;
  promptKey: string;
  baselineScore?: number | null;
  rawScore: number;
  calibrated?: number | null;
  reason?: string;
  at?: string;
}

export interface StoredRanking {
  url: string;
  title: string;
  modelId: string;
  promptKey: string;
  baselineScore?: number | null;
  rawScore: number;
  calibrated: number | null;
  reason: string;
  updatedAt: string;
}

function requireDid(did: string): string {
  if (typeof did !== "string" || !DID_RE.test(did)) {
    throw new TypeError("invalid did");
  }
  return did;
}

function bounded(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function isoNow(at?: string): string {
  const value = at ?? new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) {
    throw new TypeError("invalid timestamp");
  }
  return value;
}

/** Store or replace one decision. */
export async function saveRanking(
  db: DbExecutor,
  did: string,
  input: RankingInput,
): Promise<void> {
  requireDid(did);
  const url = normalizeUrlForMatching(input.url);
  if (!url) throw new TypeError("invalid url");
  if (!Number.isFinite(input.rawScore)) throw new TypeError("invalid score");
  if (
    input.calibrated !== undefined && input.calibrated !== null &&
    (!Number.isFinite(input.calibrated) ||
      input.calibrated < 0 || input.calibrated > 1)
  ) {
    throw new TypeError("invalid calibration");
  }
  const modelId = bounded(input.modelId, MAX_MODEL);
  const promptKey = bounded(input.promptKey, MAX_PROMPT_KEY);
  if (!modelId || !promptKey) throw new TypeError("invalid ranking key");
  const at = isoNow(input.at);
  await db.execute({
    sql: `INSERT INTO reader_rankings
      (did, article_url, article_title, model_id, prompt_key, raw_score,
       calibrated, reason, created_at, updated_at,baseline_score)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?)
      ON CONFLICT(did, article_url, model_id, prompt_key) DO UPDATE SET
        article_title = excluded.article_title,
        raw_score = excluded.raw_score,
        baseline_score=excluded.baseline_score,
        calibrated = excluded.calibrated,
        reason = excluded.reason,
        updated_at = excluded.updated_at`,
    args: [
      did,
      url,
      bounded(input.title, MAX_TITLE),
      modelId,
      promptKey,
      input.rawScore,
      input.calibrated ?? null,
      bounded(input.reason, MAX_REASON),
      at,
      at,
      input.baselineScore ?? null,
    ],
  });
}

function toRanking(row: unknown[]): StoredRanking {
  return {
    url: String(row[0]),
    title: String(row[1] ?? ""),
    modelId: String(row[2]),
    promptKey: String(row[3]),
    rawScore: Number(row[4]),
    calibrated: typeof row[5] === "number" ? row[5] : null,
    reason: String(row[6] ?? ""),
    updatedAt: String(row[7]),
    baselineScore: typeof row[8] === "number" ? row[8] : null,
  };
}

/** Latest decision per article URL. */
export async function listLatestRankings(
  db: DbExecutor,
  did: string,
): Promise<Map<string, StoredRanking>> {
  requireDid(did);
  const result = await db.execute({
    sql: `SELECT article_url, article_title, model_id, prompt_key,
        raw_score, calibrated, reason, updated_at,baseline_score
      FROM (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY article_url ORDER BY updated_at DESC, id DESC
        ) AS rank
        FROM reader_rankings WHERE did = ?
      ) WHERE rank = 1`,
    args: [did],
  });
  const rankings = new Map<string, StoredRanking>();
  for (const row of result.rows) {
    const ranking = toRanking(row);
    rankings.set(ranking.url, ranking);
  }
  return rankings;
}

/**
 * Prompt-hash cache for one model, loaded into memory before a batch.
 * Later rows win, so the newest response for a prompt is used.
 */
export async function loadRankingCache(
  db: DbExecutor,
  did: string,
  modelId: string,
): Promise<Map<string, RankResponse>> {
  requireDid(did);
  const result = await db.execute({
    sql: `SELECT prompt_key, raw_score, reason FROM reader_rankings
      WHERE did = ? AND model_id = ?
      ORDER BY updated_at ASC, id ASC`,
    args: [did, bounded(modelId, MAX_MODEL)],
  });
  const cache = new Map<string, RankResponse>();
  for (const row of result.rows) {
    cache.set(String(row[0]), {
      score: Number(row[1]),
      tags: [],
      reason: String(row[2] ?? ""),
    });
  }
  return cache;
}

/** Delete every cached ranking for one user; returns rows removed. */
export async function deleteRankings(
  db: DbExecutor,
  did: string,
): Promise<number> {
  requireDid(did);
  const result = await db.execute({
    sql: "DELETE FROM reader_rankings WHERE did = ?",
    args: [did],
  });
  return result.rowsAffected;
}

/** All raw ranking rows for export, newest first. */
export async function exportRankings(
  db: DbExecutor,
  did: string,
): Promise<Record<string, unknown>[]> {
  requireDid(did);
  const result = await db.execute({
    sql: `SELECT article_url, article_title, model_id, prompt_key, raw_score,
        calibrated, reason, created_at, updated_at,baseline_score
      FROM reader_rankings WHERE did = ? ORDER BY updated_at DESC, id DESC`,
    args: [did],
  });
  return result.rows.map((row) => ({
    url: row[0],
    title: row[1],
    modelId: row[2],
    promptKey: row[3],
    rawScore: row[4],
    calibrated: row[5],
    reason: row[6],
    createdAt: row[7],
    updatedAt: row[8],
    baselineScore: row[9],
  }));
}
