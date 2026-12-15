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
  description?: string;
  image?: string;
}

function cleanTitle(value: string): string {
  return decode(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim()
    .slice(0, 300);
}

// Use only the landscape image inside a digest's linked article card.
// Newsletter logos, tracking pixels and avatars outside it are unrelated.
function articleImage(beforeHeading: string) {
  const img = beforeHeading.match(/<img\b[^>]*>/i)?.[0];
  const src = img?.match(/\ssrc\s*=\s*(["'])(.*?)\1/i)?.[2];
  if (
    !img || !src || src.length > 2000 ||
    /\b(?:width|height)\s*[:=]\s*["']?[01](?:px)?(?:["';\s>]|$)/i.test(img)
  ) return;
  try {
    const url = new URL(decode(src));
    if (
      url.protocol !== "https:" || url.port || url.username || url.password ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal|sill\.social)$/i.test(
        url.hostname,
      ) ||
      !/(?:\.(?:jpe?g|png|webp|avif)|@jpeg)$/i.test(url.pathname) ||
      /pixel|beacon|tracking|unsubscribe/i.test(url.pathname) ||
      [...url.searchParams.keys()].some((k) =>
        /email|recipient|token|session|secret|auth|^utm_/i.test(k)
      )
    ) return;
    return url.href;
  } catch {
    return;
  }
}

function linkedArticle(url: string, inner: string): Candidate {
  const heading = /<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i.exec(inner);
  if (!heading) return { url, title: cleanTitle(inner) };
  const title = cleanTitle(heading[1]);
  const after = inner.slice(heading.index + heading[0].length);
  const summary = after.match(/^\s*<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1];
  const description = summary && !/<span\b/i.test(summary)
    ? cleanTitle(summary)
    : "";
  const image = articleImage(inner.slice(0, heading.index));
  return {
    url,
    title,
    ...(description && description !== title ? { description } : {}),
    ...(image ? { image } : {}),
  };
}

// Quote only the sentence containing an inline link. Bound the search on
// both sides and do not cross paragraph, table or hidden content boundaries.
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
function inlineExcerpt(html: string, match: RegExpMatchArray, title: string) {
  const start = match.index!;
  const end = start + match[0].length;
  const before = html.slice(Math.max(0, start - 4096), start);
  const after = html.slice(end, end + 4096);
  const open = before.toLowerCase().lastIndexOf("<p");
  const close = after.search(/<\/p>/i);
  if (open < 0 || close < 0) return;
  const block = before.slice(open);
  if (!/^<p\b[^<>]*>/i.test(block)) return;
  const left = block.replace(/^<p\b[^<>]*>/i, "");
  const right = after.slice(0, close);
  const marker = "\uFFFC";
  const paragraph = left + marker + right;
  if (
    /\bhidden\b|display\s*:\s*none|visibility\s*:\s*hidden/i.test(
      block + match[0] + right,
    ) ||
    /<(?!\/?(?:a|em|strong|b|i|span|u|br)\b)/i
      .test(paragraph)
  ) return;
  const text = decode(paragraph.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ");
  if (text.indexOf(marker) !== text.lastIndexOf(marker)) return;
  const sentence = sentences.segment(text).containing(text.indexOf(marker))
    ?.segment.trim();
  if (
    !sentence || sentence.length < 18 || sentence.length + title.length > 300
  ) return;
  const excerpt = sentence.replace(marker, () => title);
  if (
    /@|https?:|www\.|unsubscribe|password|verification code|manage preferences/i
      .test(excerpt)
  ) return;
  return "“" + excerpt + "”";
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
  { baseUrl, inlineContext = false }: {
    baseUrl?: string;
    inlineContext?: boolean;
  } = {},
): Candidate[] {
  const found: Candidate[] = [];
  const html = typeof mail.html === "string" ? mail.html : "";
  const anchor = /<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchor)) {
    const article = linkedArticle(match[2], match[3]);
    if (
      inlineContext && article.title && !article.description &&
      !/<h[1-4]\b/i.test(match[3])
    ) {
      const excerpt = inlineExcerpt(html, match, article.title);
      if (excerpt) article.description = excerpt;
    }
    found.push(article);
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
    byUrl.set(normalized, { ...entry, url: normalized });
    if (byUrl.size >= MAX_CANDIDATES) break;
  }
  return [...byUrl.values()];
}

// Some newsletter providers wrap even account links in a redirect. Only
// recover embedded destinations locally. Never visit a tracking URL.
function substackTracker(host: string) {
  return /^email(?:\.[a-z0-9-]+)?\.substack\.com$/i.test(host);
}

async function destination(url: URL): Promise<URL | null> {
  if (!substackTracker(url.hostname)) return url;
  const encoded = /^\/c\/([\w-]{1,8192})$/.exec(url.pathname)?.[1];
  if (!encoded) return null;
  try {
    const bytes = Uint8Array.fromBase64(encoded, { alphabet: "base64url" });
    const stream = new Blob([bytes]).stream().pipeThrough(
      new DecompressionStream("deflate"),
    );
    let length = 0;
    const decoder = new TextDecoder();
    let data = "";
    for await (const chunk of stream) {
      length += chunk.length;
      if (length > 16384) return null;
      data += decoder.decode(chunk, { stream: true });
    }
    const link = new URLSearchParams(data + decoder.decode()).get("l");
    if (!link) return null;
    const target = new URL(link);
    if (
      target.protocol !== "https:" || substackTracker(target.hostname) ||
      !acceptable(target.href)
    ) return null;
    return target;
  } catch {
    return null;
  }
}

type SourceMail = Pick<
  import("./messages.ts").ParsedMail,
  "from" | "subject" | "newsletter" | "text" | "html"
>;

export async function newsletterCandidates(
  mail: SourceMail,
  senders: string[],
) {
  const sender = mail.from?.address.toLowerCase();
  if (!sender || !senders.includes(sender)) return [];
  // Sill also sends account changes from its digest address.
  const digest = sender === "noreply@e.sill.social" &&
    /^Your Sill (Daily|Weekly) Digest$/i.test(mail.subject.trim()) &&
    /https:\/\/sill\.social\/digest\b/i.test(mail.html + "\n" + mail.text);
  if (!mail.newsletter && !digest) return [];
  const articles = new Map<string, Candidate>();
  // Sill nests a gift anchor inside the article anchor. Unwrap just that
  // label before matching links so its closing tag cannot cut off the card.
  const html = digest
    ? mail.html.replace(
      /<a\b[^<>]*>\s*\(gift link\)\s*<\/a>(?=\s*<\/p>\s*<h[1-4]\b)/gi,
      "(gift link)",
    )
    : mail.html;
  for (
    const entry of extractCandidates({ html, text: mail.text }, {
      inlineContext: !digest,
    })
  ) {
    const target = await destination(new URL(entry.url));
    if (!target) continue;
    const host = target.hostname.replace(/^www\./, "");
    if (
      host === "sill.social" &&
      /^\/(digest|links|settings)(\/|$)/i.test(target.pathname)
    ) continue;
    if (
      (host === "substack.com" || host.endsWith(".substack.com")) &&
      /^\/(?:$|(?:action|app|signup|subscribe|survey|settings)(?:\/|$))/i.test(
        target.pathname,
      )
    ) continue;
    const url = normalizeUrlForMatching(target.href);
    if (url && !articles.has(url)) {
      const article = { ...entry, url };
      if (!digest) delete article.image;
      articles.set(url, article);
    }
  }
  return [...articles.values()];
}
