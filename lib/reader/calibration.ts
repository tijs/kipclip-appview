/**
 * Isotonic calibration from a raw ranker score to an outcome probability.
 *
 * The LLM supplies judgment; this layer supplies the probability used by the
 * save gate and the 80%-precision target. The fit is deterministic (pool
 * adjacent violators) and the serialized artifact is validated before use, so
 * a corrupt or non-monotonic calibration can never silently reorder the gate.
 */

export interface IsotonicPoint {
  score: number;
  probability: number;
}

export interface CalibrationSample {
  score: number;
  outcome: number; // 0 or 1
}

export const MAX_CALIBRATION_POINTS = 200;
export const MIN_CALIBRATION_SAMPLES = 20;

/** Neutral calibration used until enough samples exist. */
export function defaultCalibration(): IsotonicPoint[] {
  return [
    { score: 0, probability: 0.5 },
    { score: 1, probability: 0.5 },
  ];
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Fit a monotonic step function with pool-adjacent-violators.
 *
 * Fewer than `minSamples` usable samples returns the neutral calibration:
 * a confident probability from five examples would be worse than none.
 */
export function fitIsotonic(
  samples: CalibrationSample[],
  { minSamples = MIN_CALIBRATION_SAMPLES }: { minSamples?: number } = {},
): IsotonicPoint[] {
  const usable = samples.filter((sample) =>
    Number.isFinite(sample.score) &&
    (sample.outcome === 0 || sample.outcome === 1)
  );
  if (usable.length < minSamples) return defaultCalibration();

  usable.sort((a, b) => a.score - b.score);

  // Group equal scores so the result has strictly increasing thresholds.
  type Block = { start: number; score: number; sum: number; weight: number };
  const blocks: Block[] = [];
  for (const sample of usable) {
    const last = blocks[blocks.length - 1];
    if (last && last.score === sample.score) {
      last.sum += sample.outcome;
      last.weight += 1;
    } else {
      blocks.push({
        start: sample.score,
        score: sample.score,
        sum: sample.outcome,
        weight: 1,
      });
    }
  }

  // Pool adjacent violators.
  const pooled: Block[] = [];
  for (const block of blocks) {
    pooled.push({ ...block });
    while (
      pooled.length > 1 &&
      pooled[pooled.length - 2].sum / pooled[pooled.length - 2].weight >
        pooled[pooled.length - 1].sum / pooled[pooled.length - 1].weight
    ) {
      const right = pooled.pop()!;
      const left = pooled.pop()!;
      pooled.push({
        start: left.start,
        score: right.score,
        sum: left.sum + right.sum,
        weight: left.weight + right.weight,
      });
    }
  }

  const points = pooled.flatMap(({ start, score, sum, weight }) => {
    const probability = clamp01(sum / weight);
    return start === score
      ? [{ score, probability }]
      : [{ score: start, probability }, { score, probability }];
  });
  if (points.length > MAX_CALIBRATION_POINTS) {
    const step = (points.length - 1) / (MAX_CALIBRATION_POINTS - 1);
    return Array.from(
      { length: MAX_CALIBRATION_POINTS },
      (_, index) => points[Math.round(index * step)],
    );
  }
  return points;
}

/** Interpolate the calibrated probability for a raw score. */
export function predictCalibrated(
  points: IsotonicPoint[],
  score: number,
): number {
  if (!points.length || !Number.isFinite(score)) return 0.5;
  if (score <= points[0].score) return points[0].probability;
  const last = points[points.length - 1];
  if (score >= last.score) return last.probability;
  let low = 0;
  let high = points.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (points[mid].score <= score) low = mid;
    else high = mid;
  }
  const left = points[low];
  const right = points[high];
  const span = right.score - left.score;
  if (span <= 0) return right.probability;
  const ratio = (score - left.score) / span;
  return clamp01(
    left.probability + ratio * (right.probability - left.probability),
  );
}

/**
 * Validate a stored calibration. Rejects non-finite, unordered, out-of-range
 * or non-monotonic points instead of trusting them.
 */
export function parseCalibration(value: unknown): IsotonicPoint[] {
  if (
    !Array.isArray(value) || !value.length ||
    value.length > MAX_CALIBRATION_POINTS
  ) {
    throw new TypeError("invalid calibration");
  }
  const points: IsotonicPoint[] = [];
  let previous: IsotonicPoint | null = null;
  for (const entry of value) {
    if (
      !entry || typeof entry !== "object" ||
      typeof (entry as IsotonicPoint).score !== "number" ||
      typeof (entry as IsotonicPoint).probability !== "number"
    ) {
      throw new TypeError("invalid calibration");
    }
    const point = entry as IsotonicPoint;
    if (
      !Number.isFinite(point.score) ||
      !Number.isFinite(point.probability) ||
      point.probability < 0 || point.probability > 1
    ) {
      throw new TypeError("invalid calibration");
    }
    if (
      previous &&
      (point.score <= previous.score ||
        point.probability < previous.probability)
    ) {
      throw new TypeError("invalid calibration");
    }
    points.push({ score: point.score, probability: point.probability });
    previous = point;
  }
  return points;
}
