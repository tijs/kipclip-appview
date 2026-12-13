/**
 * Tests for the social data path: follows, public bookmarks and assembly.
 */
import { assertEquals, assertRejects } from "@std/assert";
import type { paginateListRecordsPublic } from "../lib/pds-public.ts";
import { listFollowedDids } from "../lib/social/follows.ts";
import { listPublicBookmarkUrls } from "../lib/social/bookmarks.ts";
import { buildSocialSignal } from "../lib/social/signal.ts";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const PDS = "https://pds.example.com";
const OTHER = "did:plc:zyxwvutsrqponmlkjihgfedc";

function paginateReturning(records: unknown[]) {
  const calls: { pds: string; did: string; collection: string }[] = [];
  const paginate = ((pds: string, did: string, collection: string) => {
    calls.push({ pds, did, collection });
    return Promise.resolve(records);
  }) as unknown as typeof paginateListRecordsPublic;
  return { paginate, calls };
}

Deno.test("follows are validated, deduplicated and bounded", async () => {
  const { paginate, calls } = paginateReturning([
    { value: { subject: OTHER } },
    { value: { subject: OTHER } },
    { value: { subject: "not-a-did" } },
    { value: {} },
  ]);
  const followed = await listFollowedDids(DID, { pdsUrl: PDS, paginate });
  assertEquals(followed, [OTHER]);
  assertEquals(calls, [{
    pds: PDS,
    did: DID,
    collection: "app.bsky.graph.follow",
  }]);
});

Deno.test("follows reject an invalid did before any request", async () => {
  const { paginate } = paginateReturning([]);
  await assertRejects(
    () => listFollowedDids("--flag", { pdsUrl: PDS, paginate }),
    TypeError,
  );
});

Deno.test("public bookmark URLs are normalized and deduplicated", async () => {
  const { paginate, calls } = paginateReturning([
    { value: { subject: "https://a.test/article?utm_source=x" } },
    { value: { subject: "https://a.test/article" } },
    { value: { subject: "not a url" } },
    { value: { subject: "https://b.test/" } },
  ]);
  const urls = await listPublicBookmarkUrls(OTHER, { pdsUrl: PDS, paginate });
  assertEquals([...urls], ["https://a.test/article", "https://b.test/"]);
  assertEquals(calls[0].collection, "community.lexicon.bookmarks.bookmark");
});

Deno.test("the social signal tolerates a failing account and weights agreement", async () => {
  const seen: string[] = [];
  let active = 0;
  let peak = 0;
  const signal = await buildSocialSignal({
    ourLabels: new Map([
      ["https://a.test/", "positive"],
      ["https://b.test/", "positive"],
      ["https://c.test/", "positive"],
    ]),
    followedDids: [OTHER, "did:plc:broken", "did:plc:third"],
    candidates: ["https://a.test/", "https://z.test/"],
    concurrency: 2,
    loadBookmarks: async (did) => {
      seen.push(did);
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      if (did === "did:plc:broken") throw new Error("private detail");
      return new Set(["https://a.test/", "https://b.test/", "https://c.test/"]);
    },
  });
  assertEquals(signal.failed, 1);
  assertEquals(signal.savedByDid.size, 2);
  assertEquals(peak <= 2, true);
  assertEquals(seen.sort(), [OTHER, "did:plc:broken", "did:plc:third"].sort());
  assertEquals(signal.weights.get(OTHER)?.weight, 0.8);
  assertEquals(signal.scores.get("https://a.test/"), 0.8);
  assertEquals(signal.scores.has("https://z.test/"), false);
});
