/**
 * Offline evaluation of article rankers.
 *
 * Mirrors the prototype harness: chronological day splits, a train set that
 * excludes the test day's URLs (and optional source ids), and ranking measures
 * at k. A ranker is any function from an unlabeled item to a score; it is fit
 * on the train rows only, and the test labels never reach it.
 *
 * Everything here is deterministic and dependency-free so numbers are
 * reproducible across runs and machines.
 */
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";

export const MAX_ROWS = 50_000;
export const MAX_LINE_CHARS = 2_000_000;

export type EvalLabel = "up" | "read" | "down";

/** One labeled article, exported from the recommender history. */
export interface EvalRow {
  id: string;
  at: string;
  label: EvalLabel;
  url: string;
  title: string;
  text: string;
  sourceId?: string;
}

/** A row as seen by a ranker: no label, so it cannot be leaked into a score. */
export type EvalItem = Omit<EvalRow, "label">;

export type Scorer = (item: EvalItem) => number;

export interface Split {
  day: string;
  train: EvalRow[];
  test: EvalRow[];
}

export interface Measures {
  auc: number | null;
  ap: number;
  p5: number;
  p10: number;
  ndcg10: number;
}

const LABELS = new Set<EvalLabel>(["up", "read", "down"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** True for a positive outcome (a save or a read). */
export function isPositive(label: EvalLabel): boolean {
  return label === "up" || label === "read";
}

/**
 * Parse exported JSONL rows, dropping malformed lines and duplicate URLs
 * (the latest row per normalized URL wins).
 */
export function parseJsonlRows(
  source: string,
  { maxRows = MAX_ROWS }: { maxRows?: number } = {},
): { rows: EvalRow[]; rejected: number } {
  const latest = new Map<string, EvalRow>();
  let rejected = 0;
  for (const raw of source.split("\n")) {
    if (!raw.trim()) continue;
    if (raw.length > MAX_LINE_CHARS) {
      rejected++;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      rejected++;
      continue;
    }
    if (!isRecord(parsed)) {
      rejected++;
      continue;
    }
    const { id, at, label, url, title, text, sourceId } = parsed;
    if (
      typeof id !== "string" || !id ||
      typeof at !== "string" || !at ||
      typeof url !== "string" ||
      !LABELS.has(label as EvalLabel)
    ) {
      rejected++;
      continue;
    }
    const normalized = normalizeUrlForMatching(url);
    if (!normalized) {
      rejected++;
      continue;
    }
    const row: EvalRow = {
      id,
      at,
      label: label as EvalLabel,
      url: normalized,
      title: typeof title === "string" ? title : "",
      text: typeof text === "string" ? text : "",
      ...(typeof sourceId === "string" && sourceId ? { sourceId } : {}),
    };
    const previous = latest.get(normalized);
    if (!previous || previous.at <= row.at) latest.set(normalized, row);
    if (latest.size >= maxRows) break;
  }
  return {
    rows: [...latest.values()].sort((a, b) =>
      a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
    ),
    rejected,
  };
}

/**
 * Day splits: test is one day, train is everything strictly before it,
 * excluding rows that share a URL (or an optional source id) with the test
 * day so near-duplicates cannot inflate the score.
 */
export function timeSplits(
  rows: EvalRow[],
  { minTrain = 40, minTest = 10 }: { minTrain?: number; minTest?: number } = {},
): Split[] {
  const sorted = [...rows].sort((a, b) =>
    a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
  );
  const days = [...new Set(sorted.map((row) => row.at.slice(0, 10)))].sort();
  const splits: Split[] = [];
  for (const day of days) {
    const test = sorted.filter((row) => row.at.slice(0, 10) === day);
    const urls = new Set(test.map((row) => row.url));
    const sources = new Set(test.map((row) => row.sourceId).filter(Boolean));
    const train = sorted.filter((row) =>
      row.at.slice(0, 10) < day &&
      !urls.has(row.url) &&
      !(row.sourceId && sources.has(row.sourceId))
    );
    if (train.length >= minTrain && test.length >= minTest) {
      splits.push({ day, train, test });
    }
  }
  return splits;
}

function orderedPairs(labels: boolean[], scores: number[]): boolean[] {
  return labels
    .map((label, index) => ({ label, score: scores[index], index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.label);
}

/** Fraction of the top k that is positive. */
export function precisionAtK(ordered: boolean[], k: number): number {
  const n = Math.min(k, ordered.length);
  if (n <= 0) return 0;
  return ordered.slice(0, n).filter(Boolean).length / n;
}

/** Fraction of all positives found in the top k. */
export function recallAtK(ordered: boolean[], k: number): number {
  const positives = ordered.filter(Boolean).length;
  if (!positives) return 0;
  return ordered.slice(0, Math.min(k, ordered.length)).filter(Boolean).length /
    positives;
}

/** Average precision over the full ranking. */
export function averagePrecision(ordered: boolean[]): number {
  const positives = ordered.filter(Boolean).length;
  if (!positives) return 0;
  let hits = 0;
  let total = 0;
  ordered.forEach((label, index) => {
    if (label) {
      hits++;
      total += hits / (index + 1);
    }
  });
  return total / positives;
}

/** Binary-gain NDCG at k. */
export function ndcgAtK(ordered: boolean[], k = 10): number {
  const n = Math.min(k, ordered.length);
  if (!n) return 0;
  const dcg = ordered
    .slice(0, n)
    .reduce(
      (sum, label, index) => sum + (label ? 1 / Math.log2(index + 2) : 0),
      0,
    );
  const ideal = [...ordered].sort((a, b) => Number(b) - Number(a)).slice(0, n);
  const idcg = ideal.reduce(
    (sum, label, index) => sum + (label ? 1 / Math.log2(index + 2) : 0),
    0,
  );
  return idcg ? dcg / idcg : 0;
}

/** Rank-based AUC; null when the test set has only one class. */
export function rocAuc(labels: boolean[], scores: number[]): number | null {
  const positives = labels.filter(Boolean).length;
  const negatives = labels.length - positives;
  if (!positives || !negatives) return null;
  const pairs = labels
    .map((label, index) => ({ label, score: scores[index] }))
    .sort((a, b) => a.score - b.score);
  let rank = 1;
  let positiveRankSum = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i;
    while (j < pairs.length && pairs[j].score === pairs[i].score) j++;
    const averageRank = (rank + (rank + (j - i - 1))) / 2;
    for (let k = i; k < j; k++) {
      if (pairs[k].label) positiveRankSum += averageRank;
    }
    rank += j - i;
    i = j;
  }
  return (positiveRankSum - (positives * (positives + 1)) / 2) /
    (positives * negatives);
}

/** All measures for one test set. */
export function measures(
  labels: boolean[],
  scores: number[],
  k = 10,
): Measures {
  const ordered = orderedPairs(labels, scores);
  return {
    auc: rocAuc(labels, scores),
    ap: averagePrecision(ordered),
    p5: precisionAtK(ordered, 5),
    p10: precisionAtK(ordered, k),
    ndcg10: ndcgAtK(ordered, k),
  };
}

const STOPWORDS = new Set(
  "a an the and or but if then else when where who which that this these those to of in on for from with by at as is are was were be been being it its i me my we us our you your he him his she her they them their do does did have has had can could should would will shall may might must not no yes so than too very just also about into out up down over under after before between through during each any all some other such only own same more most much many few how what why there here both either neither again once now new get got"
    .split(
      " ",
    ),
);

function tokens(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9][a-z0-9'+#.-]*/g);
  if (!matches) return [];
  return matches.filter((word) => word.length > 1 && !STOPWORDS.has(word));
}

/**
 * A deterministic lexical baseline: the difference between the positive and
 * negative term centroids of the train rows, scored by cosine-free dot product.
 */
export function centroidScorer(train: EvalRow[]): Scorer {
  const counts = {
    positive: new Map<string, number>(),
    negative: new Map<string, number>(),
  };
  let positives = 0;
  let negatives = 0;
  for (const row of train) {
    const bucket = isPositive(row.label) ? counts.positive : counts.negative;
    if (isPositive(row.label)) positives++;
    else negatives++;
    const words = tokens(`${row.title} ${row.text}`);
    const seen = new Set(words);
    for (const word of seen) bucket.set(word, (bucket.get(word) ?? 0) + 1);
  }
  const centroid = (map: Map<string, number>, total: number) => {
    const result = new Map<string, number>();
    for (const [word, count] of map) {
      result.set(word, count / Math.max(total, 1));
    }
    return result;
  };
  const positive = centroid(counts.positive, positives);
  const negative = centroid(counts.negative, negatives);
  return (item) => {
    let score = 0;
    for (const word of new Set(tokens(`${item.title} ${item.text}`))) {
      score += (positive.get(word) ?? 0) - (negative.get(word) ?? 0);
    }
    return score;
  };
}

export interface SplitResult {
  day: string;
  train: number;
  test: number;
  measures: Measures;
}

export interface EvaluationSummary {
  splits: number;
  p5: { mean: number; std: number };
  p10: { mean: number; std: number };
  ap: { mean: number; std: number };
  ndcg10: { mean: number; std: number };
  auc: { mean: number; std: number; n: number };
}

function summarize(values: number[]): { mean: number; std: number } {
  if (!values.length) return { mean: 0, std: 0 };
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    values.length;
  return { mean, std: Math.sqrt(variance) };
}

/**
 * Run a ranker factory over every time split.
 *
 * The factory receives the train rows and returns a scorer; the scorer only
 * ever sees unlabeled items.
 */
export function evaluateRanker(
  rows: EvalRow[],
  scorerFactory: (train: EvalRow[]) => Scorer,
  { k = 10, minTrain = 40, minTest = 10 }: {
    k?: number;
    minTrain?: number;
    minTest?: number;
  } = {},
): { results: SplitResult[]; summary: EvaluationSummary } {
  const results: SplitResult[] = [];
  for (const split of timeSplits(rows, { minTrain, minTest })) {
    const scorer = scorerFactory(split.train);
    const labels = split.test.map((row) => isPositive(row.label));
    const scores = split.test.map(({ id, url, at, title, text, sourceId }) =>
      scorer({ id, url, at, title, text, sourceId })
    );
    results.push({
      day: split.day,
      train: split.train.length,
      test: split.test.length,
      measures: measures(labels, scores, k),
    });
  }
  const aucs = results.map((result) => result.measures.auc).filter((
    auc,
  ): auc is number => auc !== null);
  return {
    results,
    summary: {
      splits: results.length,
      p5: summarize(results.map((result) => result.measures.p5)),
      p10: summarize(results.map((result) => result.measures.p10)),
      ap: summarize(results.map((result) => result.measures.ap)),
      ndcg10: summarize(results.map((result) => result.measures.ndcg10)),
      auc: { ...summarize(aucs), n: aucs.length },
    },
  };
}

/** Deterministic PRNG for resampling; returns an integer in [0, bound). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bootstrap confidence interval for the mean of small samples. */
export function bootstrapMean(
  values: number[],
  { samples = 2000, seed = 7 }: { samples?: number; seed?: number } = {},
): { low: number; high: number } {
  if (!values.length) return { low: 0, high: 0 };
  const random = mulberry32(seed);
  const means: number[] = [];
  for (let i = 0; i < samples; i++) {
    let total = 0;
    for (let j = 0; j < values.length; j++) {
      total += values[Math.floor(random() * values.length)];
    }
    means.push(total / values.length);
  }
  means.sort((a, b) => a - b);
  const at = (q: number) =>
    means[Math.min(means.length - 1, Math.floor(q * means.length))];
  return { low: at(0.025), high: at(0.975) };
}
