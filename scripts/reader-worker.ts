/**
 * Rank new newsletter candidates and run the auto-save gate.
 *
 *   deno run -A --env-file=.env scripts/reader-worker.ts \
 *     --did did:plc:... --server http://127.0.0.1:8093 --mode shadow
 *
 * Shadow mode only logs would-save decisions and prints precision. Live mode
 * additionally writes through the verified bookmark save path. Nothing is
 * deployed; this is an operator script.
 */
import "../runtime/deno/install.ts";
import { getOAuth, initOAuth } from "../lib/oauth-config.ts";
import { comailSpaceType } from "../lib/comail.ts";
import { buildSpaceUri, openSpaceReader } from "../lib/space-reader.ts";
import { type MailReader, readMailbox } from "../lib/comail/messages.ts";
import { extractCandidates } from "../lib/comail/candidates.ts";
import { db } from "../lib/db.ts";
import { createLlamaScorer } from "../lib/reader/llm.ts";
import { type Embedder } from "../lib/reader/ranking.ts";
import {
  rankReaderCandidates,
  signalsToExampleRows,
} from "../lib/reader/worker.ts";
import { applyAutoSaveGate, gatePrecision } from "../lib/reader/autosave.ts";
import {
  fitIsotonic,
  MIN_CALIBRATION_SAMPLES,
} from "../lib/reader/calibration.ts";
import { latestLabels, listSignals } from "../lib/reader/store.ts";
import {
  addBookmarkTag,
  type ReaderSession,
  saveBookmark,
} from "../lib/reader/actions.ts";
import { BOOKMARK_COLLECTION } from "../lib/route-utils.ts";
import { listAllBookmarks } from "../mirror/queries.ts";
import { upsertBookmark } from "../mirror/upserts.ts";
import { normalizeUrlForMatching } from "../shared/url-utils.ts";

function arg(name: string): string | undefined {
  const index = Deno.args.indexOf(`--${name}`);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

function flag(name: string): boolean {
  return Deno.args.includes(`--${name}`);
}

const did = arg("did") ?? Deno.env.get("COMAIL_READER_DID") ?? "";
const server = arg("server") ?? "http://127.0.0.1:8093";
const model = arg("model") ?? "qwen3-1.7b";
const mode = arg("mode") === "live" ? "live" : "shadow";
const cutoff = Number(
  arg("cutoff") ?? Deno.env.get("READER_GATE_CUTOFF") ?? 0.8,
);
const share = Number(arg("share") ?? Deno.env.get("READER_GATE_SHARE") ?? 0.1);
const band = Number(arg("band") ?? 0.15);
const limit = Math.max(1, Math.min(Number(arg("limit") ?? 20), 100));
const base = Deno.env.get("BASE_URL");
const spaceType = comailSpaceType();
if (!did) throw new Error("--did is required");
if (!base) throw new Error("BASE_URL is required");
if (!spaceType) throw new Error("COMAIL_SPACE_TYPE is required");

// The Comail Lexicon schemas are generated artifacts, kept out of the
// repository. An operator supplies them next to this script (see
// scripts/space-probe.ts); a clean checkout fails here with a clear message.
const schemaModule =
  new URL("./comail-lexicons/generated/email.ts", import.meta.url).href;
let atmos: any;
try {
  atmos = (await import(schemaModule)).atmos;
} catch {
  throw new Error(
    "Comail Lexicon schemas are missing; generate scripts/comail-lexicons first",
  );
}

const parsedSpace = arg("space")
  ? (() => {
    const parts = arg("space")!.slice("at:space/".length).split("/");
    return parts.length === 3
      ? { authority: parts[0], spaceType: parts[1], skey: parts[2] }
      : null;
  })()
  : null;
const spaceUri = parsedSpace
  ? buildSpaceUri(
    parsedSpace.authority,
    parsedSpace.spaceType,
    parsedSpace.skey,
  )
  : buildSpaceUri(
    Deno.env.get("COMAIL_SPACE_AUTHORITY") ?? did,
    spaceType,
    Deno.env.get("COMAIL_SPACE_SKEY") ?? "primary",
  );

initOAuth(new URL(base));
const session = await getOAuth().sessions.getOAuthSession(did);
const reader = openSpaceReader(
  atmos.mailbox,
  spaceUri as Parameters<typeof openSpaceReader>[1],
  session,
);
const mailbox = await readMailbox(reader as unknown as MailReader, did, {
  limit,
});

const candidates = new Map<
  string,
  { id: string; url: string; title: string; excerpt: string; source: string }
>();
for (const mail of mailbox.messages) {
  for (const candidate of extractCandidates(mail)) {
    if (candidates.has(candidate.url)) continue;
    const host = (() => {
      try {
        return new URL(candidate.url).hostname.replace(/^www\./, "");
      } catch {
        return "";
      }
    })();
    candidates.set(candidate.url, {
      id: candidate.url,
      url: candidate.url,
      title: candidate.title || mail.subject,
      excerpt: [mail.subject, candidate.title].filter(Boolean).join(" — ")
        .slice(0, 2_000),
      source: host,
    });
  }
}

const signals = await listSignals(db, did);
const samples = signals
  .filter((signal) =>
    typeof signal.score === "number" &&
    (signal.label === "positive" || signal.label === "negative")
  )
  .map((signal) => ({
    score: signal.score as number,
    outcome: signal.label === "positive" ? 1 : 0,
  }));
const calibration = fitIsotonic(samples);
if (
  mode === "live" && samples.length < MIN_CALIBRATION_SAMPLES && !flag("force")
) {
  throw new Error(
    `live mode needs ${MIN_CALIBRATION_SAMPLES} scored labels (have ${samples.length}); use --mode shadow or --force`,
  );
}

const embed: Embedder = (text) => {
  const vector = new Array<number>(256).fill(0);
  for (const token of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    vector[hash % vector.length] += 1;
  }
  return vector;
};

const ranked = await rankReaderCandidates(db, did, [...candidates.values()], {
  scorer: createLlamaScorer({ server, model }),
  embedder: embed,
  calibration,
});
const scored = ranked.filter((entry) => entry.rawScore !== null);
console.log(JSON.stringify({
  mode,
  mails: mailbox.messages.length,
  candidates: candidates.size,
  scored: scored.length,
  invalid: ranked.filter((entry) => entry.error === "invalid").length,
  unavailable: ranked.filter((entry) => entry.error === "unavailable").length,
  labelledSamples: samples.length,
  examples: signalsToExampleRows(signals).length,
}));

const existing = new Map(
  (await listAllBookmarks(did)).map((bookmark) => [
    normalizeUrlForMatching(bookmark.subject),
    bookmark,
  ]),
);
const labels = await latestLabels(db, did);
const saveable = scored.filter((entry) => {
  const url = normalizeUrlForMatching(entry.url);
  if (existing.has(url)) return false;
  const label = labels.get(url);
  return label !== "neutral" && label !== "negative";
});

const result = await applyAutoSaveGate(
  db,
  did,
  saveable.map((entry) => ({
    url: entry.url,
    title: entry.title,
    rawScore: entry.rawScore,
  })),
  {
    calibration,
    cutoff,
    share,
    band,
    shadow: mode === "shadow",
    modelId: model,
    save: async (candidate) => {
      const saved = await saveBookmark(
        session as unknown as ReaderSession,
        BOOKMARK_COLLECTION,
        { subject: candidate.url, tags: ["toread"] },
      );
      await upsertBookmark({
        uri: saved.uri,
        did,
        rkey: saved.rkey,
        cid: saved.cid,
        subject: candidate.url,
        createdAt: String(saved.value.createdAt ?? new Date().toISOString()),
        tags: ["toread"],
        enrichedTitle: candidate.title || null,
      });
      existing.set(normalizeUrlForMatching(candidate.url), {
        uri: saved.uri,
      } as never);
    },
  },
);
console.log(JSON.stringify({
  mode,
  saved: result.saved,
  explored: result.explored,
  failed: result.failed,
}));
const precision = await gatePrecision(db, did);
console.log(JSON.stringify({ precision }));
