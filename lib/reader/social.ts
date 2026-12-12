/**
 * Social signal: similarity-weighted agreement from followed accounts.
 *
 * Bookmarks are public on AT Protocol, so what a followed account saved is
 * available input. Raw popularity is a bad signal (a few prolific accounts
 * dominate), so each account's influence is weighted by how often you agree
 * with what they saved: agreement uses your own labels for the same URLs.
 *
 * This module is pure; ingesting follows and bookmarks is a separate step.
 */

export type PersonalLabel = "positive" | "negative";

export interface AccountAgreement {
  shared: number;
  agree: number;
  disagree: number;
  /** Smoothed agreement in [0, 1]; 0.5 means unknown. */
  weight: number;
}

const MIN_SHARED = 3;

/**
 * Agreement per account, from your labels and the URLs each account saved.
 *
 * An account you never overlap with gets the neutral 0.5 weight. Agreement is
 * smoothed toward neutral so one lucky overlap cannot mint a strong weight.
 */
export function agreementWeights(
  ourLabels: Map<string, PersonalLabel>,
  savedByDid: Map<string, Set<string>>,
): Map<string, AccountAgreement> {
  const result = new Map<string, AccountAgreement>();
  for (const [did, urls] of savedByDid) {
    let shared = 0;
    let agree = 0;
    let disagree = 0;
    for (const url of urls) {
      const label = ourLabels.get(url);
      if (!label) continue;
      shared++;
      if (label === "positive") agree++;
      else disagree++;
    }
    const weight = shared < MIN_SHARED ? 0.5 : (agree + 1) / (shared + 2);
    result.set(did, { shared, agree, disagree, weight });
  }
  return result;
}

/**
 * Per-candidate social boost: the mean agreement weight of the accounts that
 * saved it, 0 when nobody did. Each account counts at most once per URL.
 */
export function socialScores(
  candidateUrls: Iterable<string>,
  savedByDid: Map<string, Set<string>>,
  weights: Map<string, AccountAgreement>,
): Map<string, number> {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const url of new Set(candidateUrls)) {
    for (const [did, urls] of savedByDid) {
      if (!urls.has(url)) continue;
      const weight = weights.get(did)?.weight ?? 0.5;
      const entry = totals.get(url) ?? { sum: 0, count: 0 };
      entry.sum += weight;
      entry.count++;
      totals.set(url, entry);
    }
  }
  const scores = new Map<string, number>();
  for (const [url, { sum, count }] of totals) {
    scores.set(url, count ? sum / count : 0);
  }
  return scores;
}
