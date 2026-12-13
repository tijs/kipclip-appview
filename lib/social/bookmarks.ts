/**
 * Public bookmark sets for followed accounts.
 *
 * Bookmarks are public on AT Protocol, so this reads them from each account's
 * PDS without auth. URLs are normalized so they match the reader's labels.
 */
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import { currentPdsUrl } from "../current-pds.ts";
import { isValidDid, paginateListRecordsPublic } from "../pds-public.ts";

export const PUBLIC_BOOKMARK_COLLECTION =
  "community.lexicon.bookmarks.bookmark";
export const MAX_BOOKMARKS_PER_ACCOUNT = 5_000;

export interface ListPublicBookmarksOptions {
  pdsUrl?: string;
  paginate?: typeof paginateListRecordsPublic;
  maxPages?: number;
}

/** Normalized bookmark URLs for one account, bounded. */
export async function listPublicBookmarkUrls(
  did: string,
  {
    pdsUrl,
    paginate = paginateListRecordsPublic,
    maxPages = 10,
  }: ListPublicBookmarksOptions = {},
): Promise<Set<string>> {
  if (!isValidDid(did)) throw new TypeError("invalid did");
  const pds = pdsUrl ?? await currentPdsUrl(did);
  const records = await paginate(pds, did, PUBLIC_BOOKMARK_COLLECTION, {
    maxPages,
  });
  const urls = new Set<string>();
  for (const record of records) {
    const url = normalizeUrlForMatching(record?.value?.subject);
    if (url) urls.add(url);
    if (urls.size >= MAX_BOOKMARKS_PER_ACCOUNT) break;
  }
  return urls;
}
