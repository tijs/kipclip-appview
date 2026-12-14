/**
 * Exploration share for the reading list.
 *
 * Pure exploitation would only ever show what the model already likes, and
 * the feedback loop would stop learning what it gets wrong. A small share of
 * borderline items keeps negative examples flowing. Selection is deterministic
 * when a seeded random source is injected, so a decision can be replayed.
 */

export interface ScoredCandidate {
  id: string;
  calibrated: number;
}

export interface ExplorationOptions {
  /** Calibrated probability at or above which an item is saved. */
  cutoff: number;
  /** Target fraction of the final selections to explore; 0 disables it. */
  share?: number;
  /** How far below the cutoff still counts as borderline. */
  band?: number;
  random?: () => number;
}

export interface ExplorationSelection {
  saved: ScoredCandidate[];
  exploration: ScoredCandidate[];
  dropped: ScoredCandidate[];
}

const MAX_SHARE = 0.5;

/** Deduplicate by id, keeping the highest calibrated score. */
function dedupe(candidates: ScoredCandidate[]): ScoredCandidate[] {
  const byId = new Map<string, ScoredCandidate>();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.id !== "string" || !candidate.id) {
      continue;
    }
    if (!Number.isFinite(candidate.calibrated)) continue;
    const previous = byId.get(candidate.id);
    if (!previous || previous.calibrated < candidate.calibrated) {
      byId.set(candidate.id, candidate);
    }
  }
  return [...byId.values()];
}

/**
 * Split candidates into saved (at or above the cutoff), a sampled exploration
 * share from the borderline band below it, and dropped.
 */
export function selectWithExploration(
  candidates: ScoredCandidate[],
  { cutoff, share = 0.1, band = 0.15, random = Math.random }:
    ExplorationOptions,
): ExplorationSelection {
  if (!Number.isFinite(cutoff) || cutoff < 0 || cutoff > 1) {
    throw new RangeError("cutoff must be between 0 and 1");
  }
  const fraction = Number.isFinite(share)
    ? Math.max(0, Math.min(MAX_SHARE, share))
    : 0;
  const width = Number.isFinite(band) ? Math.max(0, band) : 0;

  const unique = dedupe(candidates);
  const saved = unique
    .filter((candidate) => candidate.calibrated >= cutoff)
    .sort((a, b) => b.calibrated - a.calibrated || a.id.localeCompare(b.id));
  const borderline = unique
    .filter((candidate) =>
      candidate.calibrated < cutoff && candidate.calibrated >= cutoff - width
    )
    .sort((a, b) => b.calibrated - a.calibrated || a.id.localeCompare(b.id));
  const rest = unique.filter((candidate) =>
    !saved.some((entry) => entry.id === candidate.id) &&
    !borderline.some((entry) => entry.id === candidate.id)
  );

  const wanted = Math.round(saved.length * fraction / (1 - fraction));
  const pool = [...borderline];
  // Fisher-Yates with the injected random source.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const exploration = pool
    .slice(0, Math.min(wanted, pool.length))
    .sort((a, b) => b.calibrated - a.calibrated || a.id.localeCompare(b.id));
  const explored = new Set(exploration.map((candidate) => candidate.id));

  return {
    saved,
    exploration,
    dropped: [...borderline, ...rest]
      .filter((candidate) => !explored.has(candidate.id))
      .sort((a, b) => b.calibrated - a.calibrated || a.id.localeCompare(b.id)),
  };
}
