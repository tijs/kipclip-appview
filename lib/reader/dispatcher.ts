/** Durable reader intents. Only the network part runs outside a transaction. */
import { deleteBookmark, upsertBookmark } from "../../mirror/upserts.ts";
import {
  READER_API_VERSION,
  type ReaderActionRequest,
  type ReaderActionResponse,
  readerError,
  type ReaderPendingResponse,
} from "../../shared/reader-contract.ts";
import { tagIncludes } from "../../shared/tag-utils.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import { getHost } from "../../runtime/host.ts";
import { comailReaderEnabledFor } from "../comail.ts";
import { db, type DbExecutor } from "../db.ts";
import { getOAuth } from "../oauth-config.ts";
import { BOOKMARK_COLLECTION } from "../route-utils.ts";
import { ReaderActionError, type ReaderSession } from "./actions.ts";
import {
  claimReaderJob,
  completeReaderJob,
  enqueueReaderAction,
  failReaderJob,
  getReaderJob,
  MAX_ATTEMPTS,
  type ReaderJob,
  recoverStaleReaderJobs,
} from "./jobs.ts";
import {
  changed,
  performReaderAction,
  type ReaderSnapshot,
} from "./service.ts";
import { recordSignal } from "./store.ts";

// Pre-migration work has no expected revision. Never replay it against the current record.
export const READER_DISPATCH_SCHEMA_SQL = `
  ALTER TABLE reader_action_jobs ADD COLUMN snapshot TEXT;
  ALTER TABLE reader_action_jobs ADD COLUMN write_started INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE reader_action_jobs ADD COLUMN result TEXT;
  UPDATE reader_action_jobs SET status='failed',last_error='missing_revision'
    WHERE snapshot IS NULL AND status IN ('pending','running');
  CREATE UNIQUE INDEX IF NOT EXISTS idx_reader_active_target ON reader_action_jobs(did,rkey)
    WHERE status IN ('pending','running');
`;

function uri(did: string, rkey: string) {
  return `at://${did}/${BOOKMARK_COLLECTION}/${rkey}`;
}

/** Resolve the displayed CID and ranking from trusted local data before mutation. */
async function capture(
  tx: DbExecutor,
  did: string,
  input: ReaderActionRequest,
): Promise<ReaderSnapshot> {
  const [row] = (await tx.execute({
    sql:
      `SELECT b.subject,b.tags,COALESCE(NULLIF(a.title,''), b.enriched_title),COALESCE(NULLIF(p.reading_list_tag,''),'toread')
    FROM bookmarks b LEFT JOIN annotations a ON a.subject=b.uri AND a.did=b.did
    LEFT JOIN preferences p ON p.did=b.did WHERE b.uri=? AND b.did=? AND b.cid=?`,
    args: [uri(did, input.rkey), did, input.cid],
  })).rows;
  if (!row) changed();
  const url = String(row[0]),
    tags = JSON.parse(String(row[1])),
    tag = String(row[3]);
  const normalized = normalizeUrlForMatching(url);
  if (
    !normalized || !Array.isArray(tags) ||
    !tags.every((t) => typeof t === "string") || !tagIncludes(tags, tag)
  ) changed();
  const ranking = input.rankedAt
    ? (await tx.execute({
      sql:
        `SELECT article_title,raw_score,model_id,baseline_score FROM reader_rankings
    WHERE did=? AND article_url=? AND updated_at=? ORDER BY id DESC LIMIT 1`,
      args: [did, normalized, input.rankedAt],
    })).rows[0]
    : null;
  if (input.rankedAt && !ranking) changed();
  return {
    cid: input.cid,
    rating: input.rating,
    url,
    tags,
    tag,
    title: String(row[2] || ranking?.[0] || new URL(url).hostname).slice(
      0,
      500,
    ),
    baselineScore: typeof ranking?.[3] === "number" ? ranking[3] : null,
    score: ranking ? Number(ranking[1]) : null,
    modelVersion: ranking ? String(ranking[2]) : null,
    rankedAt: input.rankedAt ?? null,
  };
}

export async function submitReaderAction(
  did: string,
  input: ReaderActionRequest,
): Promise<number | ReaderActionResponse> {
  return await db.transaction(async (tx) => {
    const snapshot = await capture(tx, did, input);
    if (input.action === "open") {
      await recordSignal(tx, did, { ...snapshot, action: "open" });
      return {
        version: READER_API_VERSION,
        action: "open",
        success: true,
        bookmark: "kept",
        signalRecorded: true,
      };
    }
    return await enqueueReaderAction(tx, {
      did,
      rkey: input.rkey,
      collection: BOOKMARK_COLLECTION,
      action: input.action,
      snapshot,
    });
  });
}

/** Respect a newer TAP revision if it has already arrived during verification. */
async function commit(
  tx: DbExecutor,
  job: ReaderJob,
  after: Awaited<ReturnType<typeof performReaderAction>>,
) {
  const { did, rkey, snapshot } = job;
  if (!snapshot) changed();
  const target = uri(did, rkey);
  const [row] = (await tx.execute({
    sql:
      `SELECT cid,enriched_title,enriched_description,enriched_favicon,enriched_image FROM bookmarks WHERE uri=? AND did=?`,
    args: [target, did],
  })).rows;
  const response: ReaderActionResponse = {
    version: READER_API_VERSION,
    success: true,
    action: job.action,
    bookmark: after ? "updated" : "deleted",
    signalRecorded: true,
  };
  if (after) {
    response.tags = after.value.tags as string[];
    response.cid = after.cid;
  }
  // Claim completion inside the same transaction as both local effects.
  await completeReaderJob(tx, job, response);
  if (row?.[0] === snapshot.cid) {
    if (after) {
      await upsertBookmark({
        uri: target,
        did,
        rkey,
        cid: after.cid,
        subject: snapshot.url,
        tags: response.tags,
        createdAt: String(after.value.createdAt),
        enrichedTitle: row[1] as string | null,
        enrichedDescription: row[2] as string | null,
        enrichedFavicon: row[3] as string | null,
        enrichedImage: row[4] as string | null,
      }, tx);
    } else await deleteBookmark(target, did, tx);
  }
  await recordSignal(tx, did, {
    ...snapshot,
    action: job.action,
    at: job.createdAt,
  });
}

interface DispatchOptions {
  did?: string;
  id?: number;
  now?: string;
  sessionFor?: (did: string) => Promise<ReaderSession>;
  enabled?: (did: string) => boolean;
}

/** Claim one job. Inline requests and the timer compete for the same lease. */
export async function dispatchReaderJob({
  did,
  id,
  now,
  enabled = comailReaderEnabledFor,
  sessionFor = (did) => getOAuth().sessions.getOAuthSession(did),
}: DispatchOptions = {}): Promise<boolean> {
  const job = await claimReaderJob(db, { did, id, now });
  if (!job) return false;
  try {
    if (!enabled(job.did) || job.collection !== BOOKMARK_COLLECTION) {
      throw new ReaderActionError("unauthorized", "Reader disabled");
    }
    const session = await sessionFor(job.did);
    const after = await performReaderAction(session, job, async () => {
      if (job.attempts > MAX_ATTEMPTS) {
        throw new ReaderActionError("unavailable", "Write did not complete");
      }
      if (!enabled(job.did)) {
        throw new ReaderActionError("unauthorized", "Reader disabled");
      }
      const update = await db.execute({
        sql:
          `UPDATE reader_action_jobs SET write_started=1 WHERE id=? AND status='running' AND attempts=?`,
        args: [job.id, job.attempts],
      });
      if (!update.rowsAffected) changed();
      job.writeStarted = true;
    });
    await db.transaction((tx) => commit(tx, job, after));
  } catch (e) {
    await failReaderJob(
      db,
      job,
      e instanceof ReaderActionError ? e.code : "unavailable",
      { now },
    );
  }
  return true;
}

export async function readerJobResponse(
  did: string,
  id: number,
): Promise<Response> {
  const job = Number.isSafeInteger(id) && id > 0
    ? await getReaderJob(db, id)
    : null;
  if (!job || job.did !== did) {
    return Response.json(readerError("Not found"), { status: 404 });
  }
  if (job.status === "done" && job.result) return Response.json(job.result);
  if (job.status === "pending" || job.status === "running") {
    const pending: ReaderPendingResponse = {
      version: READER_API_VERSION,
      queued: true,
      action: job.action,
      jobId: id,
    };
    return Response.json(pending, {
      status: 202,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const conflict = job.lastError === "conflict";
  return Response.json(
    readerError(
      conflict
        ? "Bookmark changed. Refresh and try again."
        : "Reader action failed",
      job.lastError ?? "failed",
    ),
    { status: conflict ? 409 : 502 },
  );
}

export async function readerDispatchTick(options: DispatchOptions = {}) {
  await recoverStaleReaderJobs(db, { now: options.now });
  for (let i = 0; i < 10; i++) if (!await dispatchReaderJob(options)) break;
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startReaderDispatcher() {
  if (timer !== undefined || getHost().env.get("KIPCLIP_TESTING")) return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await readerDispatchTick();
    } catch {
      console.warn("[reader] retry tick failed");
    } finally {
      busy = false;
    }
  };
  timer = setInterval(tick, 30_000);
  void tick();
}
