/**
 * The user's learning-data surface: one export and one delete across every
 * reader table.
 *
 * Nothing here touches OAuth sessions or the bookmark mirror; those are the
 * user's account and library, not learning data. Space connection coordinates
 * live in reader preferences and are included because the user entered them.
 */
import type { DbExecutor } from "../db.ts";
import { pilot } from "./pilot.ts";
import { exportGateDecisions } from "./autosave.ts";
import { exportRankings } from "./rankings.ts";
import { getReaderPreferences, listSignals } from "./store.ts";

export const LEARNING_EXPORT_VERSION = 1;

export interface LearningExport {
  version: number;
  did: string;
  exportedAt: string;
  preferences: Awaited<ReturnType<typeof getReaderPreferences>>;
  run: Awaited<ReturnType<typeof pilot>>;
  signals: Awaited<ReturnType<typeof listSignals>>;
  rankings: Record<string, unknown>[];
  gateDecisions: Record<string, unknown>[];
  discoveries: unknown[][];
  suggestions: unknown[][];
  publications: unknown[][];
  jobs: unknown[][];
  processed: unknown[][];
}

/** Everything the reader learned from this user, in a portable shape. */
export async function exportLearningData(
  db: DbExecutor,
  did: string,
  { now }: { now?: string } = {},
): Promise<LearningExport> {
  const [preferences, signals, rankings, gateDecisions] = await Promise.all([
    getReaderPreferences(db, did),
    listSignals(db, did, { limit: "all" }),
    exportRankings(db, did),
    exportGateDecisions(db, did),
  ]);
  return {
    version: LEARNING_EXPORT_VERSION,
    did,
    exportedAt: now ?? new Date().toISOString(),
    preferences,
    run: await pilot(db, did),
    discoveries: (await db.execute({
      sql:
        "SELECT article_url,rkey,saved_at FROM reader_discoveries WHERE did=?",
      args: [did],
    })).rows,
    suggestions: (await db.execute({
      sql:
        "SELECT article_url,ranking_id,preview_title,description,image FROM reader_suggestions WHERE did=?",
      args: [did],
    })).rows,
    publications: (await db.execute({
      sql:
        "SELECT article_url,rkey,completed FROM reader_publications WHERE did=?",
      args: [did],
    })).rows,
    jobs: (await db.execute({
      sql:
        "SELECT rkey,action,status,snapshot,result,created_at FROM reader_action_jobs WHERE did=?",
      args: [did],
    })).rows,
    processed: (await db.execute({
      sql: "SELECT message_key FROM reader_processed WHERE did=?",
      args: [did],
    })).rows,
    signals,
    rankings,
    gateDecisions,
  };
}

/** Preserve the UI switch and connection. Cancel in-flight learning and stop automation. */
export async function deleteAllLearningData(
  db: Pick<typeof import("../db.ts").db, "transaction">,
  did: string,
): Promise<number> {
  return await db.transaction(async (tx) => {
    let count = 0;
    for (
      const table of [
        "reader_processed",
        "reader_runs",
        "reader_action_jobs",
        "reader_suggestions",
        "reader_discoveries",
        "reader_signals",
        "reader_rankings",
        "reader_gate_decisions",
        "reader_publications",
      ]
    ) {
      count += (await tx.execute({
        sql: `DELETE FROM ${table} WHERE did=?`,
        args: [did],
      })).rowsAffected;
    }
    return count +
      (await tx.execute({
        sql:
          "UPDATE reader_preferences SET preference_summary='' WHERE did=? AND preference_summary!=''",
        args: [did],
      })).rowsAffected;
  });
}
