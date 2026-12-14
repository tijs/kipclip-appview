/**
 * Ordering for the reader list.
 *
 * Kipclip remains the source of truth: the list is the user's reading-list
 * bookmarks, joined by normalized URL to cached rankings and the latest
 * learning signal. Ranked items come first by calibrated probability; items
 * without a ranking keep their newest-first order.
 */
import type { ReaderListItem } from "../../shared/reader-contract.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import type { StoredRanking } from "./rankings.ts";
import type { SignalLabel } from "./store.ts";

export const DEFAULT_READER_LIMIT = 50;
export const MAX_READER_LIMIT = 500;

export interface ListBookmark {
  uri: string;
  cid: string;
  subject: string;
  createdAt: string;
  tags?: string[];
  title?: string;
  description?: string;
  image?: string;
}

export interface ReaderListOptions {
  bookmarks: ListBookmark[];
  rankings?: Map<string, StoredRanking>;
  labels?: Map<string, Exclude<SignalLabel, "impression">>;
  readingListTag?: string;
  sort?: "rank" | "new";
  offset?: number;
  limit?: number;
}

export interface ReaderListPage {
  items: ReaderListItem[];
  nextOffset: number | null;
}

function sourceOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function rkeyOf(uri: string): string {
  return uri.split("/").pop() ?? "";
}

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return DEFAULT_READER_LIMIT;
  return Math.max(1, Math.min(Math.trunc(limit!), MAX_READER_LIMIT));
}

/** Build one page of the reader list from already-loaded data. */
export function buildReaderList({
  bookmarks,
  rankings = new Map(),
  labels = new Map(),
  readingListTag = "toread",
  sort = "rank",
  offset = 0,
  limit,
}: ReaderListOptions): ReaderListPage {
  const tag = readingListTag.toLowerCase();
  const start = Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;
  const pageSize = clampLimit(limit);
  const items = bookmarks
    .filter((bookmark) =>
      Array.isArray(bookmark.tags) &&
      bookmark.tags.some((entry) => entry.toLowerCase() === tag)
    )
    .map((bookmark): ReaderListItem => {
      const url = normalizeUrlForMatching(bookmark.subject);
      const ranking = rankings.get(url);
      const id = rkeyOf(bookmark.uri);
      return {
        id,
        cid: bookmark.cid,
        url: bookmark.subject,
        title: bookmark.title || ranking?.title || sourceOf(bookmark.subject),
        description: bookmark.description?.trim() || undefined,
        image: bookmark.image || undefined,
        source: sourceOf(bookmark.subject),
        createdAt: bookmark.createdAt,
        rankedAt: ranking?.updatedAt ?? null,
        score: ranking?.rawScore ?? null,
        calibrated: ranking?.calibrated ?? null,
        label: labels.get(url) ?? null,
      };
    })
    .sort((a, b) => {
      if (sort === "new") {
        return b.createdAt.localeCompare(a.createdAt) ||
          a.id.localeCompare(b.id);
      }
      const aRank = a.calibrated ?? (a.score === null ? null : a.score / 100);
      const bRank = b.calibrated ?? (b.score === null ? null : b.score / 100);
      if (aRank !== null && bRank !== null && aRank !== bRank) {
        return bRank - aRank;
      }
      if (
        aRank === bRank && a.score !== null && b.score !== null &&
        a.score !== b.score
      ) return b.score - a.score;
      if (aRank !== null && bRank === null) return -1;
      if (aRank === null && bRank !== null) return 1;
      return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
    });
  const page = items.slice(start, start + pageSize);
  const nextOffset = start + page.length < items.length
    ? start + page.length
    : null;
  return { items: page, nextOffset };
}

/** Parse the opaque cursor (a plain offset) from a query string. */
export function parseReaderCursor(value: string | null): number {
  if (!value) return 0;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}
