/**
 * Turn a parsed newsletter mail into article candidates.
 *
 * Newsletters mix real articles with unsubscribe links, social links,
 * tracking pixels and images. This module extracts absolute http(s) links from
 * the HTML and text parts, normalizes them, drops obvious non-articles and
 * keeps the anchor text as a title hint.
 */
import { decode } from "html-entities";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";

export const MAX_CANDIDATES = 200;

/** Hosts and paths that are never article destinations. */
const NOISE_HOSTS = new Set([
  "twitter.com",
  "x.com",
  "facebook.com",
  "instagram.com",
  "threads.net",
  "linkedin.com",
  "youtube.com",
  "youtu.be",
  "github.com",
  "bsky.app",
  "t.me",
  "wa.me",
  "mailchi.mp",
]);

const NOISE_PATH =
  /unsubscribe|preferences|manage[-_]?subscription|opt[-_]?out|view[-_]?in[-_]?browser|list-manage|email-settings|profile[-_]?center/i;
const NOISE_EXT =
  /\.(png|jpe?g|gif|webp|svg|ico|css|js|woff2?|ttf|mp3|mp4|mov)(\?|$)/i;

export interface MailParts {
  text?: string;
  html?: string;
  subject?: string;
}

export interface Candidate {
  url: string;
  title: string;
}

function cleanTitle(value: string): string {
  return decode(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function acceptable(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (!host.includes(".") || parsed.username || parsed.password) return false;
    const path = decodeURIComponent(parsed.pathname);
    if (
      /(?:^|\/)(?:sign-?in|log-?in|account|reset|receipt|verify|auth|invoice|magic|confirm|activate|checkout|invite|redirect|click)(?:\/|$)/i
        .test(path)
    ) return false;
    if (
      [...parsed.searchParams.keys()].some((key) =>
        /token|secret|signature|session|auth|email|password|code|recipient|^key$|^sig$/i
          .test(key)
      )
    ) return false;
    if (NOISE_HOSTS.has(host)) return false;
    if (NOISE_PATH.test(parsed.pathname + parsed.search)) return false;
    if (NOISE_EXT.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract candidates from a mail, in first-seen order, deduplicated by
 * normalized URL. Relative links are resolved against `baseUrl` when given.
 */
export function extractCandidates(
  mail: MailParts,
  { baseUrl }: { baseUrl?: string } = {},
): Candidate[] {
  const found: { url: string; title: string }[] = [];
  const html = typeof mail.html === "string" ? mail.html : "";
  const anchor = /<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchor)) {
    found.push({ url: match[2], title: cleanTitle(match[3]) });
    if (found.length > MAX_CANDIDATES * 4) break;
  }
  const text = typeof mail.text === "string" ? mail.text : "";
  for (const match of text.matchAll(/https?:\/\/[^\s<>"')]+/g)) {
    found.push({ url: match[0], title: "" });
    if (found.length > MAX_CANDIDATES * 8) break;
  }

  const byUrl = new Map<string, Candidate>();
  for (const entry of found) {
    let url = decode(entry.url).trim();
    if (!url) continue;
    if (baseUrl) {
      try {
        url = new URL(url, baseUrl).toString();
      } catch {
        continue;
      }
    }
    if (!acceptable(url)) continue;
    const normalized = normalizeUrlForMatching(url);
    if (!normalized) continue;
    const existing = byUrl.get(normalized);
    if (existing) {
      if (!existing.title && entry.title) existing.title = entry.title;
      continue;
    }
    byUrl.set(normalized, { url: normalized, title: entry.title });
    if (byUrl.size >= MAX_CANDIDATES) break;
  }
  return [...byUrl.values()];
}
