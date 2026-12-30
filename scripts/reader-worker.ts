/** One scheduled, consent-bound ranking batch. Defaults to private shadow mode. */
import "../runtime/deno/install.ts";
import { bookmarkDefault } from "../lib/private-bookmarks/defaults.ts";
import { READER_MODEL } from "../lib/reader/progress.ts";
import { getOAuth, initOAuth } from "../lib/oauth-config.ts";
import { comailReaderEnabledFor, comailSpaceType } from "../lib/comail.ts";
import { mailSession } from "../lib/comail/auth.ts";
import { mailbox } from "../lib/comail/schema.ts";
import { buildSpaceUri, openSpaceReader } from "../lib/space-reader.ts";
import {
  type MailReader,
  MESSAGE_COLLECTION,
  readMailbox,
} from "../lib/comail/messages.ts";
import { newsletterCandidates } from "../lib/comail/candidates.ts";
import { db, type DbExecutor } from "../lib/db.ts";
import { createLlamaScorer } from "../lib/reader/llm.ts";
import { embed } from "../lib/reader/embed.ts";
import {
  type RankingCandidate,
  rankReaderCandidates,
} from "../lib/reader/worker.ts";
import { applyAutoSaveGate, gatePrecision } from "../lib/reader/autosave.ts";
import {
  fitIsotonic,
  MIN_CALIBRATION_SAMPLES,
} from "../lib/reader/calibration.ts";
import {
  getReaderPreferences,
  latestLabels,
  listSignals,
} from "../lib/reader/store.ts";
import { listLatestRankings, saveRanking } from "../lib/reader/rankings.ts";
import {
  bookmarkBatch,
  claimPilot,
  pilot,
  requireLease,
  staleSuggestions,
  verifiedArticle,
} from "../lib/reader/pilot.ts";
import { publishArticle } from "../lib/reader/publication.ts";
import { BOOKMARK_COLLECTION } from "../lib/route-utils.ts";
import { getMirrorPreferences, listAllBookmarks } from "../mirror/queries.ts";
import { normalizeUrlForMatching } from "../shared/url-utils.ts";

const server = "http://127.0.0.1:8093";
const modelId = READER_MODEL;
const live = !Deno.args.includes("--shadow") && Deno.args.includes("--live") &&
  Deno.env.get("READER_PUBLIC_SAVES") === "enabled";
const approved = new Set(
  (Deno.env.get("READER_VERIFIED_ARTICLES") ?? "").split(/\s+/),
);
async function run(did: string, token: string) {
  const deadline = AbortSignal.timeout(21 * 60_000);
  const config = await pilot(db, did);
  if (!config) return;
  const check = async (tx: DbExecutor = db) => {
    if (!comailReaderEnabledFor(did)) throw new Error("Reader disabled");
    await requireLease(tx, did, token);
  };
  // Every batch write is fenced against stop, disconnect, erasure and stale workers.
  const fenced: DbExecutor = {
    execute: (q) =>
      db.transaction(async (tx) => {
        await check(tx);
        return tx.execute(q);
      }),
    batch: (q) =>
      db.transaction(async (tx) => {
        await check(tx);
        await tx.batch(q);
      }),
  };
  await check();
  const health = await fetch(server + "/health", {
    signal: AbortSignal.timeout(60000),
  });
  await health.body?.cancel();
  if (!health.ok) throw new Error("Reader inference unavailable");
  const tag = (await getMirrorPreferences(did))?.readingListTag || "toread";
  const bookmarks = await listAllBookmarks(did);
  const existing = new Set(
    bookmarks.map((b) => normalizeUrlForMatching(b.subject)),
  );
  const labels = await latestLabels(db, did);
  const candidates = new Map<string, RankingCandidate>();
  const prior = await listLatestRankings(db, did);
  const fresh = bookmarks.filter((b) =>
    b.tags?.some((t) => t.toLowerCase() === tag.toLowerCase())
  ).map((b) => ({ ...b, url: normalizeUrlForMatching(b.subject) })).filter(
    (b) => b.url,
  );
  const offset = config.bookmarkOffset < fresh.length
    ? config.bookmarkOffset
    : 0;
  const nextOffset = offset + 12 >= fresh.length ? 0 : offset + 12;
  for (const b of bookmarkBatch(fresh, prior, offset)) {
    const url = b.url!;
    candidates.set(url, {
      id: url,
      url,
      title: b.title || new URL(url).hostname,
      excerpt: b.description || b.title || "",
      source: new URL(url).hostname,
    });
  }
  const processed: string[] = [];
  let cursor = config.cursor;
  let mails = 0;
  const headerVerified = new Set<string>();
  const fromMail = new Map<
    string,
    import("../lib/comail/candidates.ts").Candidate
  >();
  if (config.senders.length) {
    const prefs = await getReaderPreferences(db, did);
    if (
      prefs?.spaceType !== comailSpaceType() || prefs?.spaceAuthority !== did ||
      !prefs?.spaceSkey || prefs.spaceType !== "email.atmos.mailbox"
    ) throw new Error("Check Comail connection");
    const session = await mailSession(did);
    if (!session) throw new Error("Reconnect Comail");
    const uri = buildSpaceUri(did, prefs.spaceType, prefs.spaceSkey);
    const reader = openSpaceReader(
      mailbox,
      uri as Parameters<typeof openSpaceReader>[1],
      session,
    );
    // One page never exceeds the 40 MiB batch budget (four 10 MiB blobs).
    await check();
    const page = await reader.list(MESSAGE_COLLECTION, {
      body: undefined,
      repo: did as `did:${string}:${string}`,
      cursor: cursor ?? undefined,
      limit: 4,
      signal: AbortSignal.timeout(30000),
    });
    const source: MailReader = {
      async *listAll() {
        for (const item of page.records) {
          await check();
          if (!item.rkey) continue;
          if (
            (await db.execute({
              sql:
                "SELECT 1 FROM reader_processed WHERE did=? AND generation=? AND message_key=?",
              args: [did, config.generation, item.rkey],
            })).rows.length
          ) continue;
          yield item;
        }
      },
      getBlob: (opts) => (reader as unknown as MailReader).getBlob(opts),
    };
    const result = await readMailbox(source, did, { limit: 4 });
    if (result.skipped || result.failed || result.truncated) {
      console.warn("Reader mailbox page", {
        skipped: result.skipped,
        failed: result.failed,
        truncated: result.truncated,
      });
    }
    if (result.truncated || result.failed) {
      throw new Error("Incomplete mailbox page");
    }
    cursor = page.cursor && page.cursor !== cursor ? page.cursor : null;
    mails = result.messages.length;
    for (const mail of result.messages) {
      // Skipped records remain eligible when the mailbox scan wraps around.
      processed.push(mail.rkey);
      for (
        const article of await newsletterCandidates(mail, config.senders)
      ) {
        const { url, title } = article;
        if (mail.newsletter) headerVerified.add(url);
        if (existing.has(url) || labels.has(url) || fromMail.has(url)) continue;
        fromMail.set(url, article);
        candidates.set(url, {
          id: url,
          url,
          title: title || mail.subject || new URL(url).hostname,
          excerpt: article.description || [mail.subject, title].join(" — "),
          source: new URL(url).hostname,
        });
      }
    }
  }
  const refresh = new Set<string>();
  if (config.senders.length) {
    for (const { url, title, excerpt } of await staleSuggestions(db, did)) {
      if (candidates.has(url) || existing.has(url) || labels.has(url)) continue;
      refresh.add(url);
      candidates.set(url, {
        id: url,
        url,
        title,
        excerpt,
        source: new URL(url).hostname,
      });
    }
  }
  const scoringAt = new Date().toISOString();
  const signals = await listSignals(db, did, { limit: "all" });
  const samples = signals.filter((s) =>
    s.rating && s.modelVersion === modelId && s.score !== null &&
    (s.label === "positive" || s.label === "negative")
  ).map((s) => ({ score: s.score!, outcome: s.label === "positive" ? 1 : 0 }));
  const calibration = fitIsotonic(samples);
  const scorer = createLlamaScorer({ server, model: modelId });
  const ranked = await rankReaderCandidates(db, did, [...candidates.values()], {
    scorer: {
      modelId,
      score: async (prompt) => {
        await check();
        return scorer.score(prompt);
      },
    },
    embedder: embed,
    calibration,
    signal: deadline,
    maxItems: 824,
    now: () => scoringAt,
    persist: async (input) => {
      // Preserve the timestamp of an unchanged decision for open reader tabs.
      const previous = prior.get(input.url);
      if (
        !refresh.has(input.url) && previous?.promptKey === input.promptKey &&
        previous.modelId === modelId &&
        previous.baselineScore === input.baselineScore &&
        previous.calibrated === input.calibrated
      ) return;
      await saveRanking(fenced, did, input);
    },
  });
  if (ranked.some((r) => r.error) || ranked.length !== candidates.size) {
    throw new Error("Incomplete ranking batch");
  }
  // Only update still-pending rows. A vote during inference must never
  // recreate a dismissed suggestion or turn it into a publication candidate.
  for (const item of ranked.filter((r) => refresh.has(r.url))) {
    await fenced.execute({
      sql: `UPDATE reader_suggestions SET ranking_id=(
        SELECT id FROM reader_rankings WHERE did=? AND article_url=? AND model_id=? AND prompt_key=?
      ) WHERE did=? AND article_url=?`,
      args: [did, item.url, modelId, item.promptKey, did, item.url],
    });
  }
  const suggestions = ranked.filter((r) => fromMail.has(r.url));
  const saveable = suggestions.filter((r) => headerVerified.has(r.url));
  for (const item of suggestions) {
    const card = fromMail.get(item.url)!;
    await fenced.execute({
      sql:
        `INSERT OR REPLACE INTO reader_suggestions(did,article_url,ranking_id,preview_title,description,image)
     SELECT r.did,r.article_url,r.id,?,?,? FROM reader_rankings r WHERE r.did=? AND r.article_url=? AND r.model_id=? AND r.prompt_key=? AND NOT EXISTS (SELECT 1 FROM reader_discoveries d WHERE d.did=r.did AND d.article_url=r.article_url AND d.saved_at IS NOT NULL)`,
      args: [
        card.title || null,
        card.description || null,
        card.image || null,
        did,
        item.url,
        modelId,
        item.promptKey,
      ],
    });
  }
  const gate = { calibration, modelId, cutoff: 0.8, share: 0.1, band: 0.15 };
  const shadow = await applyAutoSaveGate(fenced, did, saveable, {
    ...gate,
    shadow: true,
  });
  const precision = await gatePrecision(db, did, { modelId });
  if (
    live && config.publicSave && samples.length >= MIN_CALIBRATION_SAMPLES &&
    precision.targetMet && await bookmarkDefault(did) === "public"
  ) {
    const session = await getOAuth().sessions.getOAuthSession(did);
    if (session.did !== did) throw new Error("Session mismatch");
    const safe = shadow.decisions.filter((d) =>
      verifiedArticle(d.url, approved)
    );
    const selected = new Set(safe.map((d) => d.url));
    const result = await applyAutoSaveGate(
      fenced,
      did,
      saveable.filter((r) => selected.has(r.url)),
      {
        ...gate,
        share: 0,
        shadow: false,
        save: async (item) => {
          await publishArticle(
            fenced,
            session,
            BOOKMARK_COLLECTION,
            item.url,
            tag,
            approved,
            async () => {
              await check();
              if ((await latestLabels(db, did)).has(item.url)) {
                throw new Error("Already seen");
              }
            },
          );
        },
      },
    );
    if (result.failed) throw new Error("Publication reconciliation pending");
  }
  const stats = {
    mails,
    scored: ranked.length,
    suggested: suggestions.length,
    samples: samples.length,
    precision,
  };
  await fenced.batch([
    ...processed.map((key) => ({
      sql:
        "INSERT OR IGNORE INTO reader_processed(did,generation,message_key) VALUES(?,?,?)",
      args: [did, config.generation, key],
    })),
    {
      sql:
        "UPDATE reader_runs SET cursor=?,bookmark_offset=?,last_success=?,stats=? WHERE did=? AND lease=?",
      args: [
        cursor,
        nextOffset,
        new Date().toISOString(),
        JSON.stringify(stats),
        did,
        token,
      ],
    },
  ]);
  console.log(JSON.stringify(stats));
}
export async function runScheduledBatch() {
  let failed = false;
  for (
    const [id]
      of (await db.execute({ sql: "SELECT did FROM reader_runs", args: [] }))
        .rows
  ) {
    const did = String(id);
    if (!comailReaderEnabledFor(did)) continue;
    const token = await claimPilot(db, did);
    if (!token) continue;
    try {
      await run(did, token);
    } catch {
      failed = true;
      console.error("Reader batch failed. Cursor retained.");
    } finally {
      await db.execute({
        sql:
          "UPDATE reader_runs SET lease=NULL,expires=0 WHERE did=? AND lease=?",
        args: [did, token],
      });
    }
  }
  return !failed;
}
if (import.meta.main) {
  if (
    !Deno.env.get("DATABASE_URL")?.startsWith("file:/") ||
    !Deno.env.get("BASE_URL")
  ) throw new Error("Explicit application database and origin required");
  initOAuth(new URL(Deno.env.get("BASE_URL")!));

  if (!await runScheduledBatch()) Deno.exitCode = 1;
}
