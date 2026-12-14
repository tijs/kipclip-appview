/** Apply one immutable reader intent. No database lock is held during PDS I/O. */
import { tagIncludes, tagsEqual } from "../../shared/tag-utils.ts";
import {
  deleteBookmark,
  getRecord,
  ReaderActionError,
  type ReaderSession,
  type RecordState,
  removeBookmarkTag,
} from "./actions.ts";
import type { ReaderJob } from "./jobs.ts";

export interface ReaderSnapshot {
  baselineScore?: number | null;
  rating?: import("../../shared/reader-contract.ts").ReaderRating;
  cid: string;
  url: string;
  title: string;
  tag: string;
  tags: string[];
  score: number | null;
  modelVersion: string | null;
  rankedAt: string | null;
}

export function changed(): never {
  throw new ReaderActionError(
    "conflict",
    "Bookmark changed. Refresh and try again.",
  );
}

/**
 * A retry may find the write already applied, but only after durable write
 * intent. A different revision is never a new target for a destructive retry.
 */
export async function performReaderAction(
  session: ReaderSession,
  job: ReaderJob,
  beforeWrite: () => Promise<void>,
): Promise<RecordState | null> {
  const snapshot = job.snapshot;
  if (!snapshot || session.did !== job.did) changed();
  const { tag, tags, url, cid } = snapshot;
  if (!tagIncludes(tags, tag)) changed();
  const remaining = tags.filter((value) => !tagsEqual(value, tag));
  const deleting = remaining.length === 0;
  const ref = { rkey: job.rkey, collection: job.collection };
  const verifiedUpdate = (state: RecordState | null) => {
    if (
      !state || state.value.subject !== url ||
      JSON.stringify(state.value.tags) !== JSON.stringify(remaining)
    ) changed();
    return state;
  };
  const current = await getRecord(session, ref);
  if (!current || current.cid !== cid) {
    if (!job.writeStarted) changed();
    if (!deleting) return verifiedUpdate(current);
    if (current) changed();
    return null;
  }
  if (
    current.value.subject !== url ||
    JSON.stringify(current.value.tags) !== JSON.stringify(tags)
  ) changed();

  await beforeWrite();
  if (deleting) {
    await deleteBookmark(session, ref, current);
    return null;
  }
  const updated = await removeBookmarkTag(session, ref, tag, current);
  if (updated.status !== "updated") changed();
  return verifiedUpdate(updated.record);
}
