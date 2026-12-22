/**
 * Reading Comail mail from the mailbox Space.
 *
 * Message content is immutable RFC 5322 bytes in a permissioned blob; this
 * module lists message records, fetches a bounded blob and parses it into a
 * small, bounded mail view. Nothing here writes, and nothing retains
 * attachments: only their count is kept.
 *
 * The reader is structural (listAll + getBlob), so tests use a fake and the
 * real implementation is the `@atproto/lex-space` SpaceReader.
 */
import PostalMime from "postal-mime";

export const MESSAGE_COLLECTION = "email.atmos.message";
/** The mailbox lexicon's own blob limit (10 MiB). */
export const MAX_RAW_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 500_000;
export const MAX_HTML_CHARS = 1_000_000;
export const MAX_SUBJECT_CHARS = 500;
export const DEFAULT_MESSAGE_LIMIT = 20;
export const MAX_MESSAGE_LIMIT = 100;
export const DEFAULT_TOTAL_BYTES = 40 * 1024 * 1024;

export type MailErrorCode =
  | "invalid"
  | "unavailable"
  | "oversized"
  | "unauthorized";

export class MailError extends Error {
  code: MailErrorCode;

  constructor(code: MailErrorCode, message: string) {
    super(message);
    this.name = "MailError";
    this.code = code;
  }
}

/** One listed message record, structurally compatible with the SDK item. */
export interface MessageItem {
  rkey?: string;
  valid?: boolean;
  value?: unknown;
}

/** The subset of the Space reader used for mail. */
export interface MailReader {
  listAll(
    collection: string,
    options: { repo: string; limit?: number; signal?: AbortSignal },
  ): AsyncGenerator<MessageItem>;
  getBlob(
    options: { repo: string; cid: string; signal?: AbortSignal },
  ): Promise<{ body: Uint8Array }>;
}

export interface MessageMeta {
  rkey: string;
  cid: string;
  size: number;
  sha256: string;
  initialMailbox: string;
  deliveredAt: string;
}

export interface ParsedMail {
  rkey: string;
  subject: string;
  from: { name: string; address: string } | null;
  date: string | null;
  messageId: string | null;
  text: string;
  html: string;
  attachments: number;
  newsletter: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function bounded(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

const CID_RE = /^(b[a-z2-7]{20,}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/;

/**
 * CID from a blob ref: a plain string, `{$link}`, a `{"/": "..."}` object or a
 * CID instance (whose `toString()` is the canonical string).
 */
export function blobCid(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const ref = value.ref;
  if (typeof ref === "string" && ref) return ref;
  if (isRecord(ref)) {
    const link = ref.$link ?? ref["/"];
    if (typeof link === "string" && link) return link;
    const text = String(ref);
    if (CID_RE.test(text)) return text;
  }
  return null;
}

/** Validate one listed message record; null when it is not usable. */
export function messageMeta(item: MessageItem): MessageMeta | null {
  if (!item || typeof item.rkey !== "string" || !item.rkey) return null;
  if (!item.valid || !isRecord(item.value)) return null;
  const value = item.value;
  const cid = blobCid(value.raw);
  if (!cid) return null;
  const size = value.size;
  if (
    typeof size !== "number" || !Number.isInteger(size) || size <= 0 ||
    size > MAX_RAW_BYTES
  ) return null;
  const sha256 = typeof value.sha256 === "string" ? value.sha256 : "";
  return {
    rkey: item.rkey,
    cid,
    size,
    sha256: /^[0-9a-f]{64}$/.test(sha256) ? sha256 : "",
    initialMailbox: bounded(value.initialMailbox, 255),
    deliveredAt: bounded(value.deliveredAt, 64),
  };
}

/** Fetch one raw message blob, bounded by the declared and actual size. */
export async function fetchRawMessage(
  reader: MailReader,
  repo: string,
  meta: MessageMeta,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (meta.size > MAX_RAW_BYTES) {
    throw new MailError("oversized", "message exceeded the size limit");
  }
  let result: { body: Uint8Array };
  try {
    signal?.throwIfAborted();
    let rejectAbort: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const abort = () => rejectAbort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      result = await Promise.race([
        reader.getBlob({ repo, cid: meta.cid, signal }),
        aborted,
      ]);
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError") {
      throw new MailError("unavailable", "message fetch timed out");
    }
    throw new MailError("unavailable", "message could not be fetched");
  }
  const body = result?.body;
  if (!(body instanceof Uint8Array) || !body.length) {
    throw new MailError("invalid", "message blob was empty");
  }
  if (body.length > MAX_RAW_BYTES) {
    throw new MailError("oversized", "message exceeded the size limit");
  }
  return body;
}

function toArrayBuffer(raw: Uint8Array): ArrayBuffer {
  return raw.buffer.slice(
    raw.byteOffset,
    raw.byteOffset + raw.byteLength,
  ) as ArrayBuffer;
}

/** Parse RFC 5322 bytes into a bounded mail view. */
export async function parseMail(
  raw: Uint8Array,
  rkey: string,
): Promise<ParsedMail> {
  let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    parsed = await PostalMime.parse(toArrayBuffer(raw));
  } catch {
    throw new MailError("invalid", "message could not be parsed");
  }
  const from = parsed.from;
  const text = bounded(parsed.text, MAX_TEXT_CHARS);
  const html = bounded(parsed.html, MAX_HTML_CHARS);
  if (!from && !parsed.subject && !text && !html) {
    throw new MailError("invalid", "message could not be parsed");
  }
  if (
    !from && !parsed.subject &&
    (text.includes("\u0000") || html.includes("\u0000"))
  ) {
    throw new MailError("invalid", "message could not be parsed");
  }
  return {
    rkey,
    subject: bounded(parsed.subject, MAX_SUBJECT_CHARS),
    from: from && typeof from.address === "string"
      ? { name: bounded(from.name, 200), address: bounded(from.address, 320) }
      : null,
    date: bounded(parsed.date, 64) || null,
    messageId: bounded(parsed.messageId, 998) || null,
    // Replace stray NULs without joining adjacent fragments of a URL.
    text: text.replaceAll("\u0000", "\uFFFD"),
    html: html.replaceAll("\u0000", "\uFFFD"),
    newsletter: parsed.headers.some((h) =>
      ["list-id", "list-unsubscribe"].includes(h.key.toLowerCase())
    ),
    attachments: Array.isArray(parsed.attachments)
      ? parsed.attachments.length
      : 0,
  };
}

export interface ReadMailboxOptions {
  limit?: number;
  maxTotalBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadMailboxResult {
  messages: ParsedMail[];
  skipped: number;
  failed: number;
  truncated: boolean;
}

/**
 * Read up to `limit` messages within a byte budget and time bound.
 *
 * Skip invalid records and malformed messages. Count retrieval failures
 * separately so the worker can retain its cursor for transient errors.
 */
export async function readMailbox(
  reader: MailReader,
  repo: string,
  {
    limit = DEFAULT_MESSAGE_LIMIT,
    maxTotalBytes = DEFAULT_TOTAL_BYTES,
    timeoutMs = 60_000,
    signal,
  }: ReadMailboxOptions = {},
): Promise<ReadMailboxResult> {
  const wanted = Math.max(1, Math.min(Math.trunc(limit), MAX_MESSAGE_LIMIT));
  const budget = Math.max(1, maxTotalBytes);
  const deadline = AbortSignal.timeout(Math.max(1, timeoutMs));
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const messages: ParsedMail[] = [];
  let skipped = 0;
  let failed = 0;
  let bytes = 0;
  let truncated = false;
  try {
    for await (
      const item of reader.listAll(MESSAGE_COLLECTION, {
        repo,
        signal: combined,
      })
    ) {
      if (messages.length >= wanted) {
        truncated = true;
        break;
      }
      const meta = messageMeta(item);
      if (!meta) {
        skipped++;
        continue;
      }
      if (bytes + meta.size > budget) {
        truncated = true;
        break;
      }
      try {
        const raw = await fetchRawMessage(reader, repo, meta, combined);
        if (bytes + raw.length > budget) {
          truncated = true;
          break;
        }
        bytes += raw.length;
        messages.push(await parseMail(raw, meta.rkey));
      } catch (error) {
        combined.throwIfAborted();
        if (!(error instanceof MailError)) throw error;
        if (error.code === "invalid" || error.code === "oversized") skipped++;
        else failed++;
      }
    }
  } catch (error) {
    if (error instanceof MailError) throw error;
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new MailError("unavailable", "mailbox read timed out");
    }
    throw new MailError("unavailable", "mailbox could not be read");
  }
  return { messages, skipped, failed, truncated };
}
