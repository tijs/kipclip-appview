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
}

export interface ReaderJobInput {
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
  };
}

const JOB_COLUMNS =
  "id, did, rkey, collection, action, status, attempts, last_error, available_at, created_at, updated_at";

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
  const existing = await db.execute({
    sql: `SELECT id FROM reader_action_jobs
      WHERE did = ? AND rkey = ? AND action = ? AND status IN ('pending', 'running')
      LIMIT 1`,
    args: [input.did, input.rkey, input.action],
  });
  if (existing.rows.length) return Number(existing.rows[0][0]);
  try {
    const inserted = await db.execute({
      sql: `INSERT INTO reader_action_jobs
        (did, rkey, collection, action, available_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      args: [
        input.did,
        input.rkey,
        input.collection,
        input.action,
        at,
        at,
        at,
      ],
    });
    return Number(inserted.rows[0][0]);
  } catch (error) {
    // A concurrent enqueue won the unique index: reuse its job.
    const again = await db.execute({
      sql: `SELECT id FROM reader_action_jobs
        WHERE did = ? AND rkey = ? AND action = ? AND status IN ('pending', 'running')
        LIMIT 1`,
      args: [input.did, input.rkey, input.action],
    });
    if (again.rows.length) return Number(again.rows[0][0]);
    throw error;
  }
}

/** Claim the oldest ready job, marking it running. */
export async function claimReaderJob(
  db: DbExecutor,
  { now, maxAttempts = MAX_ATTEMPTS, did }: {
    now?: string;
    maxAttempts?: number;
    /** Restrict to one account, so a session only runs its own jobs. */
    did?: string;
  } = {},
): Promise<ReaderJob | null> {
  const at = iso(now);
  const scope = did ? " AND did = ?" : "";
  const args: unknown[] = [at, at, maxAttempts];
  if (did) args.push(did);
  const result = await db.execute({
    sql: `UPDATE reader_action_jobs
      SET status = 'running', attempts = attempts + 1, updated_at = ?
      WHERE id = (
        SELECT id FROM reader_action_jobs
        WHERE status = 'pending' AND available_at <= ? AND attempts < ?${scope}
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

export async function completeReaderJob(
  db: DbExecutor,
  id: number,
  { now }: { now?: string } = {},
): Promise<void> {
  await db.execute({
    sql: `UPDATE reader_action_jobs
      SET status = 'done', last_error = NULL, updated_at = ?
      WHERE id = ? AND status = 'running'`,
    args: [iso(now), id],
  });
}

/**
 * Record a failure. Retries with linear backoff until `maxAttempts`, then
 * stays failed for inspection. `code` must be a short classification.
 */
export async function failReaderJob(
  db: DbExecutor,
  id: number,
  code: string,
  { now }: { now?: string } = {},
): Promise<ReaderJobStatus> {
  const at = iso(now);
  const bounded = String(code ?? "unavailable").slice(0, 64) || "unavailable";
  const current = await db.execute({
    sql: "SELECT attempts FROM reader_action_jobs WHERE id = ?",
    args: [id],
  });
  const attempts = Number(current.rows[0]?.[0] ?? 0);
  const exhausted = attempts >= MAX_ATTEMPTS;
  const retryAt = new Date(Date.parse(at) + 60_000 * Math.max(attempts, 1))
    .toISOString();
  await db.execute({
    sql: `UPDATE reader_action_jobs
      SET status = ?, last_error = ?, available_at = ?, updated_at = ?
      WHERE id = ?`,
    args: [exhausted ? "failed" : "pending", bounded, retryAt, at, id],
  });
  return exhausted ? "failed" : "pending";
}

/** Return jobs stuck running (for example after a crash) to the queue. */
export async function recoverStaleReaderJobs(
  db: DbExecutor,
  { now, staleAfterMs = 5 * 60_000 }: { now?: string; staleAfterMs?: number } =
    {},
): Promise<number> {
  const at = iso(now);
  const cutoff = new Date(Date.parse(at) - staleAfterMs).toISOString();
  const result = await db.execute({
    sql: `UPDATE reader_action_jobs
      SET status = 'pending', updated_at = ?
      WHERE status = 'running' AND updated_at < ?`,
    args: [at, cutoff],
  });
  return result.rowsAffected;
}

export interface ProcessJobsOptions {
  run: (job: ReaderJob) => Promise<void>;
  limit?: number;
  now?: () => string;
  /** Restrict the drain to one account. */
  did?: string;
}

/**
 * Drain ready jobs through `run`. A failed job is rescheduled (or marked
 * failed) instead of stopping the batch.
 */
export async function processReaderJobs(
  db: DbExecutor,
  { run, limit = 10, now, did }: ProcessJobsOptions,
): Promise<{ done: number; failed: number }> {
  let done = 0;
  let failed = 0;
  for (let index = 0; index < limit; index++) {
    const job = await claimReaderJob(db, { now: now?.(), did });
    if (!job) break;
    try {
      await run(job);
      await completeReaderJob(db, job.id, { now: now?.() });
      done++;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error
        ? String((error as { code: unknown }).code)
        : "unavailable";
      const status = await failReaderJob(db, job.id, code, { now: now?.() });
      if (status === "failed") failed++;
    }
  }
  return { done, failed };
}
