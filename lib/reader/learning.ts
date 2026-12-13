/**
 * The user's learning-data surface: one export and one delete across every
 * reader table.
 *
 * Nothing here touches OAuth sessions or the bookmark mirror; those are the
 * user's account and library, not learning data. Space connection coordinates
 * live in reader preferences and are included because the user entered them.
 */
import type { DbExecutor } from "../db.ts";
import { deleteGateDecisions, exportGateDecisions } from "./autosave.ts";
import { deleteRankings, exportRankings } from "./rankings.ts";
import {
  deleteLearningData,
  getReaderPreferences,
  listSignals,
} from "./store.ts";

export const LEARNING_EXPORT_VERSION = 1;

export interface LearningExport {
  version: number;
  did: string;
  exportedAt: string;
  preferences: Awaited<ReturnType<typeof getReaderPreferences>>;
  signals: Awaited<ReturnType<typeof listSignals>>;
  rankings: Record<string, unknown>[];
  gateDecisions: Record<string, unknown>[];
}

/** Everything the reader learned from this user, in a portable shape. */
export async function exportLearningData(
  db: DbExecutor,
  did: string,
  { now }: { now?: string } = {},
): Promise<LearningExport> {
  const [preferences, signals, rankings, gateDecisions] = await Promise.all([
    getReaderPreferences(db, did),
    listSignals(db, did, { limit: 5_000 }),
    exportRankings(db, did),
    exportGateDecisions(db, did),
  ]);
  return {
    version: LEARNING_EXPORT_VERSION,
    did,
    exportedAt: now ?? new Date().toISOString(),
    preferences,
    signals,
    rankings,
    gateDecisions,
  };
}

/** Delete every learning row for one user; returns rows removed. */
export async function deleteAllLearningData(
  db: DbExecutor,
  did: string,
): Promise<number> {
  const base = await deleteLearningData(db, did);
  const rankings = await deleteRankings(db, did);
  const decisions = await deleteGateDecisions(db, did);
  return base + rankings + decisions;
}
