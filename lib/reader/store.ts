/**
 * Per-user learning data for the news reader.
 *
 * Signals are the durable record of what the reader did; the example bank and
 * calibration are derived from them. Reader preferences hold the connection
 * to the Comail Space and the evolving preference summary.
 *
 * Everything is keyed by DID and can be exported or deleted by the user.
 */
import type { DbExecutor } from "../db.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import { type ReaderAction, signalForAction } from "./ranking.ts";

export const READER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS reader_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    did TEXT NOT NULL,
    article_url TEXT NOT NULL,
    article_title TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL CHECK (action IN ('open', 'read', 'skip', 'less')),
    label TEXT NOT NULL CHECK (label IN ('positive', 'negative', 'neutral', 'impression')),
    score REAL,
    model_version TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reader_signals_did
    ON reader_signals(did, created_at DESC);
  CREATE TABLE IF NOT EXISTS reader_preferences (
    did TEXT PRIMARY KEY,
    preference_summary TEXT NOT NULL DEFAULT '',
    space_type TEXT,
    space_authority TEXT,
    space_skey TEXT,
    feature_enabled INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
`;

const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/;
const ACTIONS = new Set<ReaderAction>(["open", "read", "skip", "less"]);
const MAX_TITLE = 500;
const MAX_MODEL_VERSION = 100;
const MAX_SUMMARY = 20_000;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5_000;

export type SignalLabel = "positive" | "negative" | "neutral" | "impression";

export interface SignalInput {
  url: string;
  title?: string;
  action: ReaderAction;
  score?: number | null;
  modelVersion?: string | null;
  at?: string;
}

export interface StoredSignal {
  url: string;
  title: string;
  action: ReaderAction;
  label: SignalLabel;
  score: number | null;
  modelVersion: string | null;
  at: string;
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

/** Record one reader action as a durable signal. */
export async function recordSignal(
  db: DbExecutor,
  did: string,
  input: SignalInput,
): Promise<StoredSignal> {
  requireDid(did);
  const url = normalizeUrlForMatching(input.url);
  if (!url) throw new TypeError("invalid url");
  if (!ACTIONS.has(input.action)) throw new TypeError("invalid action");
  const score = input.score === undefined || input.score === null
    ? null
    : input.score;
  if (score !== null && !Number.isFinite(score)) {
    throw new TypeError("invalid score");
  }
  const signal = signalForAction(input.action);
  const stored: StoredSignal = {
    url,
    title: bounded(input.title, MAX_TITLE),
    action: input.action,
    label: signal.label,
    score,
    modelVersion: bounded(input.modelVersion, MAX_MODEL_VERSION) || null,
    at: isoNow(input.at),
  };
  await db.execute({
    sql: `INSERT INTO reader_signals
      (did, article_url, article_title, action, label, score, model_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      did,
      stored.url,
      stored.title,
      stored.action,
      stored.label,
      stored.score,
      stored.modelVersion,
      stored.at,
    ],
  });
  return stored;
}

/** Latest signals first, bounded. */
export async function listSignals(
  db: DbExecutor,
  did: string,
  { limit = DEFAULT_LIMIT }: { limit?: number } = {},
): Promise<StoredSignal[]> {
  requireDid(did);
  const count = Math.max(1, Math.min(Math.trunc(limit), MAX_LIMIT));
  const result = await db.execute({
    sql:
      `SELECT article_url, article_title, action, label, score, model_version, created_at
      FROM reader_signals WHERE did = ?
      ORDER BY created_at DESC, id DESC LIMIT ?`,
    args: [did, count],
  });
  return result.rows.map((row) => ({
    url: String(row[0]),
    title: String(row[1]),
    action: String(row[2]) as ReaderAction,
    label: String(row[3]) as SignalLabel,
    score: typeof row[4] === "number" ? row[4] : null,
    modelVersion: typeof row[5] === "string" ? row[5] : null,
    at: String(row[6]),
  }));
}

/** Latest non-impression label per article URL. */
export async function latestLabels(
  db: DbExecutor,
  did: string,
): Promise<Map<string, Exclude<SignalLabel, "impression">>> {
  const labels = new Map<string, Exclude<SignalLabel, "impression">>();
  for (const signal of await listSignals(db, did, { limit: MAX_LIMIT })) {
    if (signal.label === "impression" || labels.has(signal.url)) continue;
    labels.set(signal.url, signal.label);
  }
  return labels;
}

export interface ReaderPreferences {
  summary: string;
  spaceType: string | null;
  spaceAuthority: string | null;
  spaceSkey: string | null;
  enabled: boolean;
  updatedAt: string;
}

export interface ReaderPreferencesPatch {
  summary?: string;
  spaceType?: string | null;
  spaceAuthority?: string | null;
  spaceSkey?: string | null;
  enabled?: boolean;
}

const EMPTY_PREFERENCES: ReaderPreferences = {
  summary: "",
  spaceType: null,
  spaceAuthority: null,
  spaceSkey: null,
  enabled: false,
  updatedAt: "",
};

/** Read one user's reader preferences, or null when none exist. */
export async function getReaderPreferences(
  db: DbExecutor,
  did: string,
): Promise<ReaderPreferences | null> {
  requireDid(did);
  const result = await db.execute({
    sql: `SELECT preference_summary, space_type, space_authority, space_skey,
      feature_enabled, updated_at FROM reader_preferences WHERE did = ?`,
    args: [did],
  });
  const row = result.rows[0];
  if (!row) return null;
  return {
    summary: String(row[0] ?? ""),
    spaceType: typeof row[1] === "string" ? row[1] : null,
    spaceAuthority: typeof row[2] === "string" ? row[2] : null,
    spaceSkey: typeof row[3] === "string" ? row[3] : null,
    enabled: Number(row[4]) === 1,
    updatedAt: String(row[5] ?? ""),
  };
}

/** Merge a patch into the stored preferences, creating them when absent. */
export async function setReaderPreferences(
  db: DbExecutor,
  did: string,
  patch: ReaderPreferencesPatch,
): Promise<ReaderPreferences> {
  requireDid(did);
  const current = await getReaderPreferences(db, did) ?? EMPTY_PREFERENCES;
  const next: ReaderPreferences = {
    summary: patch.summary === undefined
      ? current.summary
      : bounded(patch.summary, MAX_SUMMARY),
    spaceType: patch.spaceType === undefined
      ? current.spaceType
      : patch.spaceType,
    spaceAuthority: patch.spaceAuthority === undefined
      ? current.spaceAuthority
      : patch.spaceAuthority,
    spaceSkey: patch.spaceSkey === undefined
      ? current.spaceSkey
      : patch.spaceSkey,
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled,
    updatedAt: new Date().toISOString(),
  };
  await db.execute({
    sql: `INSERT INTO reader_preferences
      (did, preference_summary, space_type, space_authority, space_skey, feature_enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(did) DO UPDATE SET
        preference_summary = excluded.preference_summary,
        space_type = excluded.space_type,
        space_authority = excluded.space_authority,
        space_skey = excluded.space_skey,
        feature_enabled = excluded.feature_enabled,
        updated_at = excluded.updated_at`,
    args: [
      did,
      next.summary,
      next.spaceType,
      next.spaceAuthority,
      next.spaceSkey,
      next.enabled ? 1 : 0,
      next.updatedAt,
    ],
  });
  return next;
}

/** Delete a user's learning data; returns how many rows were removed. */
export async function deleteLearningData(
  db: DbExecutor,
  did: string,
): Promise<number> {
  requireDid(did);
  const signals = await db.execute({
    sql: "DELETE FROM reader_signals WHERE did = ?",
    args: [did],
  });
  const preferences = await db.execute({
    sql: "DELETE FROM reader_preferences WHERE did = ?",
    args: [did],
  });
  return signals.rowsAffected + preferences.rowsAffected;
}
