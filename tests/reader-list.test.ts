/**
 * Tests for reader list ordering.
 */
import { assertEquals } from "@std/assert";
import { buildReaderList, parseReaderCursor } from "../lib/reader/list.ts";
import type { StoredRanking } from "../lib/reader/rankings.ts";

function bookmark(id: string, createdAt: string, tags = ["toread"]) {
  return {
    cid: id,
    uri: `at://did:plc:list/${id}`,
    subject: `https://${id}.test/article`,
    createdAt,
    tags,
    title: `title ${id}`,
  };
}

function ranking(id: string, calibrated: number, raw = calibrated * 100) {
  return [`https://${id}.test/article`, {
    url: `https://${id}.test/article`,
    title: `ranked ${id}`,
    modelId: "m",
    promptKey: "k",
    rawScore: raw,
    calibrated,
    reason: "",
    updatedAt: "2026-01-01T00:00:00Z",
  }] as const;
}

Deno.test("ranked items come first by calibrated score", () => {
  const rankings = new Map<string, StoredRanking>([
    ranking("a", 0.2),
    ranking("c", 0.9),
  ]);
  const page = buildReaderList({
    bookmarks: [
      bookmark("a", "2026-01-01T00:00:00Z"),
      bookmark("b", "2026-01-03T00:00:00Z"),
      bookmark("c", "2026-01-02T00:00:00Z"),
    ],
    rankings,
  });
  assertEquals(page.items.map((item) => item.id), ["c", "a", "b"]);
  assertEquals(page.items[0].calibrated, 0.9);
  assertEquals(page.items[2].calibrated, null);
});

Deno.test("the list is filtered to the reading-list tag", () => {
  const page = buildReaderList({
    bookmarks: [
      bookmark("a", "2026-01-01T00:00:00Z"),
      bookmark("b", "2026-01-02T00:00:00Z", ["other"]),
    ],
  });
  assertEquals(page.items.map((item) => item.id), ["a"]);
});

Deno.test("new sort ignores rankings and pages by offset", () => {
  const rankings = new Map<string, StoredRanking>([ranking("a", 0.9)]);
  const page = buildReaderList({
    bookmarks: [
      bookmark("a", "2026-01-01T00:00:00Z"),
      bookmark("b", "2026-01-02T00:00:00Z"),
      bookmark("c", "2026-01-03T00:00:00Z"),
    ],
    rankings,
    sort: "new",
    offset: 1,
    limit: 1,
  });
  assertEquals(page.items.map((item) => item.id), ["b"]);
  assertEquals(page.nextOffset, 2);
});

Deno.test("cursors are plain non-negative offsets", () => {
  assertEquals(parseReaderCursor(null), 0);
  assertEquals(parseReaderCursor("12"), 12);
  assertEquals(parseReaderCursor("-2"), 0);
  assertEquals(parseReaderCursor("nope"), 0);
});

Deno.test("reader list returns the bookmark preview with its revision", () => {
  const b = {
    ...bookmark("card", "2026-01-01T00:00:00Z"),
    description: "  Original summary  ",
    image: "https://cdn.test/story.jpg",
  };
  const [item] = buildReaderList({ bookmarks: [b] }).items;
  assertEquals([item.cid, item.description, item.image], [
    b.cid,
    "Original summary",
    b.image,
  ]);
});
