/**
 * The follow graph for the social signal.
 *
 * Follow records are public atproto data in the user's repo, so they are read
 * from their PDS without touching private state.
 */
import { currentPdsUrl } from "../current-pds.ts";
import { isValidDid, paginateListRecordsPublic } from "../pds-public.ts";

export const FOLLOW_COLLECTION = "app.bsky.graph.follow";
export const MAX_FOLLOWS = 1_000;

export interface ListFollowsOptions {
  pdsUrl?: string;
  paginate?: typeof paginateListRecordsPublic;
  maxPages?: number;
}

/** Unique, validated DIDs this account follows, sorted and bounded. */
export async function listFollowedDids(
  did: string,
  {
    pdsUrl,
    paginate = paginateListRecordsPublic,
    maxPages = 10,
  }: ListFollowsOptions = {},
): Promise<string[]> {
  if (!isValidDid(did)) throw new TypeError("invalid did");
  const pds = pdsUrl ?? await currentPdsUrl(did);
  const records = await paginate(pds, did, FOLLOW_COLLECTION, { maxPages });
  const followed = new Set<string>();
  for (const record of records) {
    const subject = record?.value?.subject;
    if (typeof subject === "string" && isValidDid(subject)) {
      followed.add(subject);
    }
    if (followed.size >= MAX_FOLLOWS) break;
  }
  return [...followed].sort();
}
