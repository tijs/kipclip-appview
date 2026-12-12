/**
 * The save gate: raw ranker score -> calibrated probability -> saved,
 * explored or dropped.
 *
 * One global cutoff, calibrated from past feedback, plus the exploration
 * share. No per-issue quota: an issue can save nothing or everything.
 */
import { type IsotonicPoint, predictCalibrated } from "./calibration.ts";
import {
  type ExplorationOptions,
  type ExplorationSelection,
  type ScoredCandidate,
  selectWithExploration,
} from "./exploration.ts";

export interface GateInput {
  id: string;
  raw: number;
}

export interface GateOptions {
  calibration: IsotonicPoint[];
  cutoff: number;
  share?: number;
  band?: number;
  random?: () => number;
}

export interface GateDecision extends ExplorationSelection {
  calibrated: Map<string, number>;
}

function calibrate(
  items: GateInput[],
  points: IsotonicPoint[],
): ScoredCandidate[] {
  return items
    .filter((item) => item && typeof item.id === "string" && item.id)
    .filter((item) => Number.isFinite(item.raw))
    .map((item) => ({
      id: item.id,
      calibrated: predictCalibrated(points, item.raw),
    }));
}

/** Calibrate every item, then split it into saved, exploration and dropped. */
export function decideGate(
  items: GateInput[],
  {
    calibration,
    cutoff,
    share,
    band,
    random,
  }: GateOptions,
): GateDecision {
  const scored = calibrate(items, calibration);
  const explorationOptions: ExplorationOptions = {
    cutoff,
    share,
    band,
    random,
  };
  const selection = selectWithExploration(scored, explorationOptions);
  return {
    ...selection,
    calibrated: new Map(scored.map((item) => [item.id, item.calibrated])),
  };
}
