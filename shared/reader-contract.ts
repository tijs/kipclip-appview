/**
 * Versioned news reader API contract, shared by the web app and the iOS app.
 *
 * The iOS client is a thin consumer of these shapes, so every field is
 * optional-tolerant: new fields may be added within a version, but existing
 * fields never change meaning without a version bump.
 */

export const READER_API_VERSION = 1;

export type ReaderActionName = "open" | "read" | "skip" | "less";

export type ReaderSignalLabel =
  | "positive"
  | "negative"
  | "neutral"
  | "impression";

export interface ReaderListItem {
  /** Bookmark record key. */
  id: string;
  url: string;
  title: string;
  source: string;
  createdAt: string;
  /** Raw ranker score, when a ranking exists. */
  score: number | null;
  /** Calibrated probability, when a calibration exists. */
  calibrated: number | null;
  /** Latest non-impression signal for this URL. */
  label: Exclude<ReaderSignalLabel, "impression"> | null;
}

export interface ReaderListResponse {
  version: number;
  items: ReaderListItem[];
  cursor: string | null;
}

export interface ReaderDetailResponse {
  version: number;
  item: ReaderListItem;
  /** Extracted article text, bounded. */
  text: string;
  /** Sanitized image URL, when available. */
  image: string | null;
  /** The page to open in a new tab. */
  originalUrl: string;
  /** One-line model explanation, when a ranking exists. */
  explanation: string | null;
}

export interface ReaderActionRequest {
  rkey: string;
  action: ReaderActionName;
}

export interface ReaderActionResponse {
  version: number;
  success: true;
  action: ReaderActionName;
  bookmark: "missing" | "kept" | "updated" | "deleted";
  signalRecorded: boolean;
}

export interface ReaderErrorResponse {
  version: number;
  error: string;
  code?: string;
}

const RKEY_RE = /^[a-zA-Z0-9._~:-]{1,512}$/;
export const READER_ACTION_NAMES: readonly ReaderActionName[] = [
  "open",
  "read",
  "skip",
  "less",
];

/** Validate an untrusted action request body; null when invalid. */
export function validateReaderActionRequest(
  value: unknown,
): ReaderActionRequest | null {
  if (!value || typeof value !== "object") return null;
  const { rkey, action } = value as Record<string, unknown>;
  if (typeof rkey !== "string" || !RKEY_RE.test(rkey)) return null;
  if (
    typeof action !== "string" ||
    !(READER_ACTION_NAMES as readonly string[]).includes(action)
  ) return null;
  return { rkey, action: action as ReaderActionName };
}

/** Error body with the contract version included. */
export function readerError(error: string, code?: string): ReaderErrorResponse {
  return { version: READER_API_VERSION, error, ...(code ? { code } : {}) };
}
