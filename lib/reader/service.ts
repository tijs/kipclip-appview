/**
 * One reader action, end to end: verified Kipclip write, mirror update and a
 * durable learning signal.
 *
 * Kept as a plain function over injected dependencies so it is testable
 * without HTTP, and so the route stays thin.
 */
import type { DbExecutor } from "../db.ts";
import {
  type BookmarkRef,
  deleteBookmark,
  getRecord,
  ReaderActionError,
  type ReaderSession,
  removeBookmarkTag,
} from "./actions.ts";
import type { ReaderAction } from "./ranking.ts";
import { recordSignal } from "./store.ts";

export const READER_ACTIONS = ["open", "read", "skip", "less"] as const;

/** How the mirror should change after a PDS write. */
export type MirrorChange =
  | { deleted: true }
  | { deleted: false; cid: string; value: Record<string, unknown> };

export interface ReaderDeps {
  db: DbExecutor;
  session: ReaderSession;
  did: string;
  collection: string;
  syncMirror: (change: MirrorChange) => Promise<void>;
  now?: () => string;
}

export interface ReaderActionInput {
  rkey: string;
  action: ReaderAction;
}

export interface ReaderActionResult {
  action: ReaderAction;
  bookmark: "missing" | "kept" | "updated" | "deleted";
  signalRecorded: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Apply one action.
 *
 * `open` records only an impression. `read` removes the `toread` tag. `skip`
 * and `less` delete the bookmark (different signals: skip is neutral, less is
 * negative). The mirror is updated only after the verified PDS write.
 */
export async function performReaderAction(
  deps: ReaderDeps,
  { rkey, action }: ReaderActionInput,
): Promise<ReaderActionResult> {
  if (!READER_ACTIONS.includes(action)) {
    throw new ReaderActionError("invalid", "invalid action");
  }
  const ref: BookmarkRef = { rkey, collection: deps.collection };
  const before = await getRecord(deps.session, ref);
  if (!before) return { action, bookmark: "missing", signalRecorded: false };

  const url = text(before.value.subject);
  const enriched = before.value.$enriched;
  const title = text(
    enriched && typeof enriched === "object"
      ? (enriched as Record<string, unknown>).title
      : undefined,
  ) || text(before.value.title);

  let bookmark: ReaderActionResult["bookmark"] = "kept";
  if (action === "read") {
    const result = await removeBookmarkTag(deps.session, ref);
    if (result.status === "deleted") {
      bookmark = "deleted";
      await deps.syncMirror({ deleted: true });
    } else if (result.status === "updated") {
      bookmark = "updated";
      const after = await getRecord(deps.session, ref);
      if (after) {
        await deps.syncMirror({
          deleted: false,
          cid: after.cid,
          value: after.value,
        });
      }
    }
  } else if (action === "skip" || action === "less") {
    const result = await deleteBookmark(deps.session, ref);
    if (result.status === "deleted") {
      bookmark = "deleted";
      await deps.syncMirror({ deleted: true });
    }
  }

  let signalRecorded = false;
  if (url) {
    await recordSignal(deps.db, deps.did, {
      url,
      title,
      action,
      at: deps.now?.(),
    });
    signalRecorded = true;
  }
  return { action, bookmark, signalRecorded };
}
