/**
 * Ranking worker: score new candidates with the weights-free LLM ranker and
 * persist every decision.
 *
 * The example bank comes from the user's own strong labels, the anchors are
 * retrieved by embedding similarity, and the prompt-hash cache is loaded from
 * the ranking table so a retry never calls the model twice for the same
 * prompt. A failed item is recorded and skipped; it never fails the batch.
 */
import type { DbExecutor } from "../db.ts";
import { type IsotonicPoint, predictCalibrated } from "./calibration.ts";
import { centroidScorer, type EvalRow } from "./evaluation.ts";
import {
  AnchorIndex,
  buildExampleBank,
  type Embedder,
  MemoryScoreCache,
  type RankItem,
  rankItems,
  type RankResponse,
} from "./ranking.ts";
import { loadRankingCache, saveRanking } from "./rankings.ts";
import {
  getReaderPreferences,
  listSignals,
  type StoredSignal,
} from "./store.ts";

export interface RankingCandidate extends RankItem {
  excerpt?: string;
  source?: string;
}

export interface RankWorkerOptions {
  scorer: { modelId: string; score: (prompt: string) => Promise<RankResponse> };
  embedder: Embedder;
  calibration: IsotonicPoint[];
  summary?: string;
  modelId?: string;
  now?: () => string;
  signal?: AbortSignal;
  maxItems?: number;
  persist?: (input: import("./rankings.ts").RankingInput) => Promise<void>;
}

export interface RankedCandidate {
  id: string;
  url: string;
  title: string;
  promptKey: string;
  rawScore: number | null;
  calibrated: number | null;
  reason: string;
  cached: boolean;
  error: "invalid" | "unavailable" | null;
}

/** Strong labels become retrieval examples; neutral and impressions do not. */
export function signalsToExampleRows(signals: StoredSignal[]): EvalRow[] {
  const rows: EvalRow[] = [];
  for (const signal of signals) {
    if (!signal.rating) continue;
    rows.push({
      id: signal.url,
      url: signal.url,
      title: signal.title,
      text: signal.title,
      label: signal.rating,
      at: signal.at,
    });
  }
  return rows;
}

/**
 * Rank candidates for one user and cache the decisions.
 *
 * Candidates are bounded, sequential (the model server is the bottleneck),
 * and never trusted to be unique: later duplicates are dropped.
 */
export async function rankReaderCandidates(
  db: DbExecutor,
  did: string,
  candidates: RankingCandidate[],
  {
    scorer,
    embedder,
    calibration,
    summary,
    modelId = scorer.modelId,
    now,
    signal,
    maxItems = 500,
    persist = (input) => saveRanking(db, did, input),
  }: RankWorkerOptions,
): Promise<RankedCandidate[]> {
  const unique: RankingCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.url !== "string" || !candidate.url) {
      continue;
    }
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    unique.push(candidate);
    if (unique.length >= Math.max(1, maxItems)) break;
  }
  if (!unique.length) return [];

  const [signals, preferences] = await Promise.all([
    listSignals(db, did, { limit: "all" }),
    getReaderPreferences(db, did),
  ]);
  const bank = buildExampleBank(signalsToExampleRows(signals));
  const anchors = new AnchorIndex(bank, embedder);
  const examples: EvalRow[] = bank.map((e) => ({
    ...e,
    text: e.excerpt,
    label: e.label === "positive" ? "up" : "down",
  }));
  const rated = new Set(examples.map((row) => row.url));
  const baseline = centroidScorer(examples);
  const cache = new MemoryScoreCache();
  for (const [key, value] of await loadRankingCache(db, did, modelId)) {
    cache.set(key, value);
  }

  const at = now?.();
  const ranked: RankedCandidate[] = [];
  // Persist incrementally so an interrupted page can resume from cached scores.
  for (const item of unique) {
    if (signal?.aborted) break;
    const [result] = await rankItems([item], {
      modelId,
      summary: summary ?? preferences?.summary ?? "",
      anchors,
      cache,
      signal,
      score: (prompt) => scorer.score(prompt),
    });
    if (!result) break;
    const response = result.response;
    const calibrated = response
      ? predictCalibrated(calibration, response.score)
      : null;
    if (response) {
      // Score the same unseen article before its vote. Previously rated URLs
      // are ineligible for a held-out comparison.
      const baselineScore = examples.length && !rated.has(item.url)
        ? baseline({
          id: item.id,
          url: item.url,
          title: item.title,
          text: item.excerpt ?? "",
          at: at ?? "",
        })
        : null;
      await persist({
        baselineScore,
        url: item.url,
        title: item.title,
        modelId,
        promptKey: result.promptKey,
        rawScore: response.score,
        calibrated,
        reason: response.reason,
        at,
      });
    }
    ranked.push({
      id: result.id,
      url: item.url,
      title: item.title,
      promptKey: result.promptKey,
      rawScore: response?.score ?? null,
      calibrated,
      reason: response?.reason ?? "",
      cached: result.cached,
      error: result.error,
    });
  }
  return ranked;
}
