import type { DbExecutor } from "../db.ts";
import { rocAuc } from "./evaluation.ts";

export const READER_MODEL = "qwen3-1.7b";

// Each URL contributes at most one first vote. Only use the two predictions
// attached to the displayed ranking, never a later re-score of that URL.
export async function readerProgress(db: DbExecutor, did: string) {
  const [counts] = (await db.execute({
    sql: `SELECT COUNT(*),COUNT(saved_at),
 (SELECT COUNT(*) FROM reader_suggestions s WHERE s.did=? AND NOT EXISTS
  (SELECT 1 FROM reader_signals l WHERE l.did=s.did AND l.article_url=s.article_url AND l.label!='impression')),
 (SELECT COUNT(DISTINCT article_url) FROM reader_rankings WHERE did=?)
 FROM reader_discoveries WHERE did=?`,
    args: [did, did, did],
  })).rows;
  const rows = (await db.execute({
    sql: `SELECT rating,score,baseline_score,model_version FROM (
 SELECT rating,score,baseline_score,model_version,ROW_NUMBER() OVER(PARTITION BY article_url ORDER BY created_at,id) AS position
 FROM reader_signals WHERE did=? AND rating IS NOT NULL) WHERE position=1`,
    args: [did],
  })).rows;
  const paired = rows.filter((r) =>
    r[3] === READER_MODEL && typeof r[1] === "number" &&
    typeof r[2] === "number"
  );
  const labels = paired.map((r) => r[0] === "up");
  const up = rows.filter((r) => r[0] === "up").length;
  return {
    discovered: Number(counts[0]),
    saved: Number(counts[1]),
    pending: Number(counts[2]),
    ranked: Number(counts[3]),
    up,
    down: rows.length - up,
    paired: paired.length,
    model: rocAuc(labels, paired.map((r) => Number(r[1]))),
    baseline: rocAuc(labels, paired.map((r) => Number(r[2]))),
  };
}
