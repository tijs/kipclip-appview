/**
 * Assemble the social signal from followed accounts.
 *
 * Bookmarks are loaded with bounded concurrency, one failing account never
 * fails the signal, and influence is weighted by agreement rather than
 * popularity.
 */
import {
  type AccountAgreement,
  agreementWeights,
  type PersonalLabel,
  socialScores,
} from "../reader/social.ts";

export const MAX_CONCURRENCY = 8;

export interface SocialSignalOptions {
  /** Your own labels, keyed by normalized URL. */
  ourLabels: Map<string, PersonalLabel>;
  followedDids: string[];
  loadBookmarks: (did: string) => Promise<Set<string>>;
  /** Candidate URLs to score. */
  candidates: string[];
  concurrency?: number;
}

export interface SocialSignal {
  savedByDid: Map<string, Set<string>>;
  weights: Map<string, AccountAgreement>;
  scores: Map<string, number>;
  failed: number;
}

export async function buildSocialSignal(
  {
    ourLabels,
    followedDids,
    loadBookmarks,
    candidates,
    concurrency = 4,
  }: SocialSignalOptions,
): Promise<SocialSignal> {
  const unique = [...new Set(followedDids)];
  const workers = Math.max(
    1,
    Math.min(Math.trunc(concurrency), MAX_CONCURRENCY),
  );
  const savedByDid = new Map<string, Set<string>>();
  let failed = 0;

  // Round-robin over the follow list: bounded workers, deterministic order.
  const run = async (offset: number) => {
    for (let index = offset; index < unique.length; index += workers) {
      const did = unique[index];
      try {
        savedByDid.set(did, await loadBookmarks(did));
      } catch {
        failed++;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(workers, unique.length) },
      (_, offset) => run(offset),
    ),
  );

  const weights = agreementWeights(ourLabels, savedByDid);
  const scores = socialScores(candidates, savedByDid, weights);
  return { savedByDid, weights, scores, failed };
}
