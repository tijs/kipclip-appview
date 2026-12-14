/**
 * Auto-save gate: durable would-save decisions, optional verified saves and
 * shadow precision.
 *
 * A decision is written before any PDS write, so a crash can lose at most the
 * in-flight save and never the record of why it was attempted. In shadow mode
 * the decision is logged and nothing is written; precision is measured later
 * against the reader's own strong labels.
 */
import type { DbExecutor } from "../db.ts";
import { type IsotonicPoint, predictCalibrated } from "./calibration.ts";
import { decideGate } from "./gate.ts";

export const READER_GATE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS reader_gate_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    did TEXT NOT NULL,
    article_url TEXT NOT NULL,
    article_title TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL,
    raw_score REAL,
    calibrated REAL NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('saved', 'explored')),
    shadow INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'done', 'failed')),
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_reader_gate_decisions_target
    ON reader_gate_decisions(did, article_url, model_id, shadow);
  CREATE INDEX IF NOT EXISTS idx_reader_gate_decisions_did
    ON reader_gate_decisions(did, created_at DESC);
`;

const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/;
const MAX_TITLE = 500;
const MAX_MODEL = 100;

export interface GateConfig {
  cutoff: number;
  share?: number;
  band?: number;
  shadow: boolean;
}

export interface GateCandidate {
  url: string;
  title: string;
  rawScore: number | null;
}

export interface GateDecisionRecord {
  url: string;
  title: string;
  decision: "saved" | "explored";
  calibrated: number;
  shadow: boolean;
  status: "pending" | "done" | "failed";
  error: string | null;
}

export interface AutoSaveOptions extends GateConfig {
  calibration: IsotonicPoint[];
  modelId: string;
  save?: (candidate: GateCandidate) => Promise<void>;
  now?: () => string;
  random?: () => number;
}

export interface AutoSaveResult {
  saved: number;
  explored: number;
  failed: number;
  shadow: boolean;
  decisions: GateDecisionRecord[];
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

async function recordDecision(
  db: DbExecutor,
  did: string,
  modelId: string,
  candidate: GateCandidate,
  {
    decision,
    calibrated,
    shadow,
    status,
    error,
    at,
  }: {
    decision: "saved" | "explored";
    calibrated: number;
    shadow: boolean;
    status: "pending" | "done" | "failed";
    error?: string | null;
    at: string;
  },
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO reader_gate_decisions
      (did, article_url, article_title, model_id, raw_score, calibrated,
       decision, shadow, status, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(did, article_url, model_id, shadow) DO UPDATE SET
        article_title = excluded.article_title,
        raw_score = excluded.raw_score,
        calibrated = excluded.calibrated,
        decision = excluded.decision,
        status = excluded.status,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at WHERE excluded.shadow=0 AND reader_gate_decisions.status!='done'`,
    args: [
      did,
      candidate.url,
      bounded(candidate.title, MAX_TITLE),
      bounded(modelId, MAX_MODEL),
      candidate.rawScore,
      calibrated,
      decision,
      shadow ? 1 : 0,
      status,
      error ? bounded(error, 64) : null,
      at,
      at,
    ],
  });
}

/**
 * Calibrate candidates, split saved/exploration, then either log (shadow) or
 * save through the injected verified path. One failed save never stops the
 * batch.
 */
export async function applyAutoSaveGate(
  db: DbExecutor,
  did: string,
  candidates: GateCandidate[],
  {
    calibration,
    cutoff,
    share,
    band,
    shadow,
    modelId,
    save,
    now,
    random,
  }: AutoSaveOptions,
): Promise<AutoSaveResult> {
  requireDid(did);
  if (!modelId) throw new TypeError("invalid model");
  if (!shadow && !save) throw new TypeError("save path is required");
  const at = isoNow(now?.());
  const usable = candidates.filter((candidate) =>
    candidate && typeof candidate.url === "string" && candidate.url &&
    typeof candidate.rawScore === "number" &&
    Number.isFinite(candidate.rawScore)
  );
  const decision = decideGate(
    usable.map((candidate) => ({
      id: candidate.url,
      raw: candidate.rawScore as number,
    })),
    { calibration, cutoff, share, band, random },
  );
  const byUrl = new Map(usable.map((candidate) => [candidate.url, candidate]));
  const selected = [
    ...decision.saved.map((entry) => ({ entry, kind: "saved" as const })),
    ...decision.exploration.map((entry) => ({
      entry,
      kind: "explored" as const,
    })),
  ];
  const decisions: GateDecisionRecord[] = [];
  let saved = 0;
  let explored = 0;
  let failed = 0;
  for (const { entry, kind } of selected) {
    const candidate = byUrl.get(entry.id);
    if (!candidate) continue;
    const calibrated = predictCalibrated(
      calibration,
      candidate.rawScore as number,
    );
    await recordDecision(db, did, modelId, candidate, {
      decision: kind,
      calibrated,
      shadow,
      status: shadow ? "done" : "pending",
      at,
    });
    let status: "done" | "failed" = "done";
    let error: string | null = null;
    if (!shadow) {
      try {
        await save!(candidate);
      } catch (err) {
        status = "failed";
        failed++;
        error = err && typeof err === "object" && "code" in err
          ? String((err as { code: unknown }).code)
          : "unavailable";
      }
    }
    if (status === "done") {
      if (kind === "saved") saved++;
      else explored++;
      if (!shadow) {
        await recordDecision(db, did, modelId, candidate, {
          decision: kind,
          calibrated,
          shadow,
          status,
          at,
        });
      }
    } else {
      await recordDecision(db, did, modelId, candidate, {
        decision: kind,
        calibrated,
        shadow,
        status,
        error,
        at,
      });
    }
    decisions.push({
      url: candidate.url,
      title: candidate.title,
      decision: kind,
      calibrated,
      shadow,
      status,
      error,
    });
  }
  return { saved, explored, failed, shadow, decisions };
}

export interface GatePrecision {
  decided: number;
  positive: number;
  negative: number;
  unknown: number;
  /** Positive / (positive + negative), or null before any feedback. */
  precision: number | null;
  targetMet: boolean | null;
}

/** Measure shadow would-save precision against later strong labels. */
export async function gatePrecision(
  db: DbExecutor,
  did: string,
  { target = 0.8, modelId, now = Date.now() }: {
    target?: number;
    modelId: string;
    now?: number;
  },
): Promise<GatePrecision> {
  requireDid(did);
  const result = await db.execute({
    sql: `SELECT d.created_at, (SELECT label FROM reader_signals s
      WHERE s.did=d.did AND s.article_url=d.article_url AND s.model_version=d.model_id
      AND s.label IN ('positive','negative') AND julianday(s.created_at)>julianday(d.created_at)
      AND julianday(s.created_at)<=julianday(?) ORDER BY s.created_at DESC,s.id DESC LIMIT 1)
      FROM reader_gate_decisions d WHERE d.did=? AND d.model_id=? AND shadow=1 AND status='done'
      AND decision='saved' AND julianday(d.created_at)<=julianday(?) ORDER BY d.created_at ASC`,
    args: [
      new Date(now).toISOString(),
      did,
      modelId,
      new Date(now).toISOString(),
    ],
  });
  let positive = 0, negative = 0, unknown = 0;
  for (const [, label] of result.rows) {
    if (label === "positive") positive++;
    else if (label === "negative") negative++;
    else unknown++;
  }
  const decided = positive + negative;
  const precision = decided ? positive / decided : null;
  return {
    decided: result.rows.length,
    positive,
    negative,
    unknown,
    precision,
    targetMet: precision === null
      ? null
      : precision >= target && decided >= 20 &&
        decided >= result.rows.length * 0.5 &&
        now - Date.parse(String(result.rows[0][0])) >= 7 * 86400000,
  };
}

/** Delete a user's gate decisions; returns rows removed. */
export async function deleteGateDecisions(
  db: DbExecutor,
  did: string,
): Promise<number> {
  requireDid(did);
  const result = await db.execute({
    sql: "DELETE FROM reader_gate_decisions WHERE did = ?",
    args: [did],
  });
  return result.rowsAffected;
}

/** All gate decisions for export, newest first. */
export async function exportGateDecisions(
  db: DbExecutor,
  did: string,
): Promise<Record<string, unknown>[]> {
  requireDid(did);
  const result = await db.execute({
    sql: `SELECT article_url, article_title, model_id, raw_score, calibrated,
        decision, shadow, status, last_error, created_at, updated_at
      FROM reader_gate_decisions WHERE did = ? ORDER BY id DESC`,
    args: [did],
  });
  return result.rows.map((row) => ({
    url: row[0],
    title: row[1],
    modelId: row[2],
    rawScore: row[3],
    calibrated: row[4],
    decision: row[5],
    shadow: Number(row[6]) === 1,
    status: row[7],
    error: row[8],
    createdAt: row[9],
    updatedAt: row[10],
  }));
}
