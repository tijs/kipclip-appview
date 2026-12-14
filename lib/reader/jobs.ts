/**
 * Durable queue for reader actions that change Kipclip.
 *
 * A read/skip/less request is written (and acknowledged as queued) before the
 * PDS write, then processed by a worker. Jobs are idempotent by target: the
 * action itself re-reads the record and verifies the result, so a retry after
 * a lost response is safe.
 *
 * Errors are stored as short codes, never PDS response text.
 */
import type { DbExecutor } from "../db.ts";
import type { ReaderActionResponse } from "../../shared/reader-contract.ts";
import { changed, type ReaderSnapshot } from "./service.ts";

export const READER_JOB_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS reader_action_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    did TEXT NOT NULL,
    rkey TEXT NOT NULL,
    collection TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('read', 'skip', 'less')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    available_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_reader_action_jobs_active
    ON reader_action_jobs(did, rkey, action)
    WHERE status IN ('pending', 'running');
  CREATE INDEX IF NOT EXISTS idx_reader_action_jobs_ready
    ON reader_action_jobs(status, available_at);
`;

export const MAX_ATTEMPTS = 5;
const RKEY_RE = /^[a-zA-Z0-9._~:-]{1,512}$/;
const NSID_RE = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z0-9][a-zA-Z0-9-]*)+$/;
const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/;
const ACTIONS = new Set(["read", "skip", "less"]);

export type ReaderJobAction = "read" | "skip" | "less";
export type ReaderJobStatus = "pending" | "running" | "done" | "failed";

export interface ReaderJob {
  id: number;
  did: string;
  rkey: string;
  collection: string;
  action: ReaderJobAction;
  status: ReaderJobStatus;
  attempts: number;
  lastError: string | null;
  availableAt: string;
  createdAt: string;
  updatedAt: string;
  snapshot: ReaderSnapshot | null;
  writeStarted: boolean;
  result: ReaderActionResponse | null;
}

export interface ReaderJobInput {
  snapshot: ReaderSnapshot;
  did: string;
  rkey: string;
  collection: string;
  action: ReaderJobAction;
}

function iso(value?: string): string {
  const at = value ?? new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(at)) {
    throw new TypeError("invalid timestamp");
  }
  return at;
}

function validate(input: ReaderJobInput): ReaderJobInput {
  if (!DID_RE.test(input.did ?? "")) throw new TypeError("invalid did");
  if (!RKEY_RE.test(input.rkey ?? "")) {
    throw new TypeError("invalid record key");
  }
  if (!NSID_RE.test(input.collection ?? "")) {
    throw new TypeError("invalid collection");
  }
  if (!ACTIONS.has(input.action)) throw new TypeError("invalid action");
  return input;
}

function toJob(row: unknown[]): ReaderJob {
  return {
    id: Number(row[0]),
    did: String(row[1]),
    rkey: String(row[2]),
    collection: String(row[3]),
    action: String(row[4]) as ReaderJobAction,
    status: String(row[5]) as ReaderJobStatus,
    attempts: Number(row[6]),
    lastError: typeof row[7] === "string" ? row[7] : null,
    availableAt: String(row[8]),
    createdAt: String(row[9]),
    updatedAt: String(row[10]),
    snapshot: row[11] ? JSON.parse(String(row[11])) : null,
    writeStarted: Number(row[12]) === 1,
    result: row[13] ? JSON.parse(String(row[13])) : null,
  };
}

const JOB_COLUMNS =
  "id, did, rkey, collection, action, status, attempts, last_error, available_at, created_at, updated_at, snapshot, write_started, result";

/**
 * Enqueue an action, returning the id.
 *
 * An identical pending/running job is reused rather than duplicated; the
 * partial unique index also protects against a race.
 */
export async function enqueueReaderAction(
  db: DbExecutor,
  input: ReaderJobInput,
  { now }: { now?: string } = {},
): Promise<number> {
  validate(input);
  const at = iso(now);
  const inserted = await db.execute({
    sql: `INSERT INTO reader_action_jobs
      (did, rkey, collection, action, available_at, created_at, updated_at, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
    args: [
      input.did,
      input.rkey,
      input.collection,
      input.action,
      at,
      at,
      at,
      JSON.stringify(input.snapshot),
    ],
  });
  if (inserted.rows.length) return Number(inserted.rows[0][0]);
  const existing = await db.execute({
    sql: `SELECT id, action, snapshot FROM reader_action_jobs
      WHERE did = ? AND rkey = ? AND status IN ('pending', 'running')`,
    args: [input.did, input.rkey],
  });
  const row = existing.rows[0];
  if (
    !row || row[1] !== input.action ||
    JSON.parse(String(row[2]))?.cid !== input.snapshot.cid ||
    JSON.parse(String(row[2]))?.rating !== input.snapshot.rating
  ) changed();
  return Number(row[0]);
}

/** Claim the oldest ready job, marking it running. */
export async function claimReaderJob(
  db: DbExecutor,
  { now, did, id }: {
    id?: number;
    now?: string;
    /** Restrict to one account, so a session only runs its own jobs. */
    did?: string;
  } = {},
): Promise<ReaderJob | null> {
  const at = iso(now);
  const scope = (did ? " AND did = ?" : "") +
    (id !== undefined ? " AND id = ?" : "");
  const args: unknown[] = [at, at, MAX_ATTEMPTS];
  if (did) args.push(did);
  if (id !== undefined) args.push(id);
  const result = await db.execute({
    sql: `UPDATE reader_action_jobs
      SET status = 'running', attempts = attempts + 1, updated_at = ?
      WHERE id = (
        SELECT id FROM reader_action_jobs
        WHERE status = 'pending' AND available_at <= ? AND (attempts < ? OR (attempts = ${MAX_ATTEMPTS} AND write_started=1))${scope}
        ORDER BY id LIMIT 1
      )
      RETURNING ${JOB_COLUMNS}`,
    args,
  });
  return result.rows.length ? toJob(result.rows[0]) : null;
}

/** One job by id, or null. */
export async function getReaderJob(
  db: DbExecutor,
  id: number,
): Promise<ReaderJob | null> {
  const result = await db.execute({
    sql: `SELECT ${JOB_COLUMNS} FROM reader_action_jobs WHERE id = ?`,
    args: [id],
  });
  return result.rows.length ? toJob(result.rows[0]) : null;
}

/** The attempt counter fences late results from a previous lease. */
export async function completeReaderJob(
  db: DbExecutor,
  job: ReaderJob,
  result: ReaderActionResponse,
  { now }: { now?: string } = {},
): Promise<void> {
  const update = await db.execute({
    sql:
      `UPDATE reader_action_jobs SET status='done', last_error=NULL, updated_at=?, result=?, snapshot=NULL
          WHERE id=? AND status='running' AND attempts=?`,
    args: [iso(now), JSON.stringify(result), job.id, job.attempts],
  });
  if (!update.rowsAffected) changed();
}

export async function failReaderJob(
  db: DbExecutor,
  job: ReaderJob,
  code: string,
  { now }: { now?: string } = {},
): Promise<ReaderJobStatus> {
  const at = iso(now);
  // If the final write may have reached the PDS, allow one read-only
  // reconciliation pass. The dispatcher forbids another external write.
  const terminal = job.attempts > MAX_ATTEMPTS ||
    (job.attempts === MAX_ATTEMPTS && !job.writeStarted) ||
    code !== "unavailable";
  const retryAt = new Date(Date.parse(at) + 60_000 * job.attempts)
    .toISOString();
  const status = terminal ? "failed" : "pending";
  await db.execute({
    sql:
      `UPDATE reader_action_jobs SET status=?, last_error=?, available_at=?, updated_at=?
          WHERE id=? AND status='running' AND attempts=?`,
    args: [status, code.slice(0, 64), retryAt, at, job.id, job.attempts],
  });
  return status;
}

/** A crashed last attempt must not become an unclaimable pending job. */
export async function recoverStaleReaderJobs(
  db: DbExecutor,
  { now, staleAfterMs = 5 * 60_000 }: { now?: string; staleAfterMs?: number } =
    {},
): Promise<number> {
  const at = iso(now);
  const cutoff = new Date(Date.parse(at) - staleAfterMs).toISOString();
  const result = await db.execute({
    sql: `UPDATE reader_action_jobs
      SET status = CASE WHEN attempts > ? OR (attempts = ? AND write_started=0) THEN 'failed' ELSE 'pending' END,
      last_error = 'interrupted', updated_at = ?
      WHERE status = 'running' AND updated_at < ?`,
    args: [MAX_ATTEMPTS, MAX_ATTEMPTS, at, cutoff],
  });
  return result.rowsAffected;
}
