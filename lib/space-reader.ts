/**
 * Reading Comail mail from a private AT Protocol Space.
 *
 * Spaces are access-controlled atproto repositories: any app with access can
 * read their records. Access comes from an OAuth grant plus a delegation
 * token issued by the user's PDS, so this module never handles passwords or
 * app-specific credentials.
 *
 * This module has two layers:
 *
 * - pure helpers for Space URIs, OAuth scopes and bounding record values,
 *   tested without network access;
 * - a thin reader wrapper around `@atproto/lex-space` with pagination,
 *   record and time bounds, and bounded error reporting.
 *
 * The space schema (Comail's space type Lexicon) is supplied by the caller:
 * this module does not assume Comail's collections.
 */
import { SpaceReader } from "@atproto/lex-space";

export const DEFAULT_PAGE_LIMIT = 50;
export const DEFAULT_MAX_RECORDS = 500;
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Bounds for one record value kept in memory. */
export const MAX_VALUE_STRING = 200_000;
export const MAX_VALUE_ARRAY = 200;
export const MAX_VALUE_KEYS = 100;
export const MAX_VALUE_DEPTH = 8;

const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/;
const NSID_RE = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z0-9][a-zA-Z0-9-]*)+$/;
const SKEY_RE = /^[a-zA-Z0-9._~:-]{1,512}$/;

export type SpaceErrorCode =
  | "unavailable"
  | "unauthorized"
  | "timeout"
  | "aborted"
  | "invalid";

export class SpaceReadError extends Error {
  code: SpaceErrorCode;

  constructor(code: SpaceErrorCode, message: string) {
    super(message);
    this.name = "SpaceReadError";
    this.code = code;
  }
}

/** The parts of an `at:space/...` URI. */
export interface SpaceRefParts {
  authority: string;
  spaceType: string;
  skey: string;
}

/** The parts of a record URI inside a Space. */
export interface SpaceRecordRefParts extends SpaceRefParts {
  author: string;
  collection: string;
  rkey: string;
}

function isDid(value: unknown): value is string {
  return typeof value === "string" && DID_RE.test(value);
}

function isNsid(value: unknown): value is string {
  return typeof value === "string" && NSID_RE.test(value);
}

function isSkey(value: unknown): value is string {
  return typeof value === "string" && SKEY_RE.test(value);
}

/** Build an `at:space/...` URI from validated parts. */
export function buildSpaceUri(
  authority: string,
  spaceType: string,
  skey: string,
): string {
  if (!isDid(authority)) {
    throw new SpaceReadError("invalid", "invalid space authority");
  }
  if (!isNsid(spaceType)) {
    throw new SpaceReadError("invalid", "invalid space type");
  }
  if (!isSkey(skey)) throw new SpaceReadError("invalid", "invalid space key");
  return `at:space/${authority}/${spaceType}/${skey}`;
}

/** Parse an `at:space/...` URI, or return null when malformed. */
export function parseSpaceUri(uri: unknown): SpaceRefParts | null {
  if (typeof uri !== "string" || !uri.startsWith("at:space/")) return null;
  const parts = uri.slice("at:space/".length).split("/");
  if (parts.length !== 3) return null;
  const [authority, spaceType, skey] = parts;
  if (!isDid(authority) || !isNsid(spaceType) || !isSkey(skey)) return null;
  return { authority, spaceType, skey };
}

/** Parse a record URI inside a Space, or return null when malformed. */
export function parseSpaceRecordUri(uri: unknown): SpaceRecordRefParts | null {
  if (typeof uri !== "string" || !uri.startsWith("at:space/")) return null;
  const parts = uri.slice("at:space/".length).split("/");
  if (parts.length !== 6) return null;
  const [authority, spaceType, skey, author, collection, rkey] = parts;
  if (
    !isDid(authority) || !isNsid(spaceType) || !isSkey(skey) ||
    !isDid(author) || !isNsid(collection) || !isSkey(rkey)
  ) return null;
  return { authority, spaceType, skey, author, collection, rkey };
}

/**
 * OAuth scope granting read access to a space type.
 *
 * `authority` is `"self"` for the user's own spaces, `"*"` for every space
 * the user is a member of, or a specific DID.
 */
export function spaceReadScope(spaceType: string, authority = "*"): string {
  if (!isNsid(spaceType)) {
    throw new SpaceReadError("invalid", "invalid space type");
  }
  if (authority !== "*" && authority !== "self" && !isDid(authority)) {
    throw new SpaceReadError("invalid", "invalid space authority");
  }
  return `space:${spaceType}?authority=${authority}&action=read`;
}

/** Recursively bound an arbitrary record value to a JSON-safe object. */
export function boundedValue(value: unknown): Record<string, unknown> | null {
  const seen = new WeakSet<object>();
  const walk = (item: unknown, depth: number): unknown => {
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : null;
    if (typeof item === "string") {
      return item.length > MAX_VALUE_STRING
        ? item.slice(0, MAX_VALUE_STRING)
        : item;
    }
    if (depth >= MAX_VALUE_DEPTH) return null;
    if (Array.isArray(item)) {
      return item.slice(0, MAX_VALUE_ARRAY).map((entry) =>
        walk(entry, depth + 1)
      );
    }
    if (typeof item === "object") {
      if (seen.has(item as object)) return null;
      seen.add(item as object);
      const out: Record<string, unknown> = {};
      for (
        const [key, entry] of Object.entries(item as Record<string, unknown>)
          .slice(0, MAX_VALUE_KEYS)
      ) {
        out[key] = walk(entry, depth + 1);
      }
      return out;
    }
    return null;
  };
  const result = walk(value, 0);
  return result && typeof result === "object" && !Array.isArray(result)
    ? result as Record<string, unknown>
    : null;
}

/** The authenticated session fields this module needs. */
export interface SpaceSession {
  did: string;
  pdsUrl: string;
  makeRequest(
    method: string,
    url: string,
    init?: RequestInit,
  ): Promise<Response>;
}

/** One listed record, structurally compatible with the SDK's item type. */
export interface SpaceRecordItem {
  repo?: string;
  collection?: string;
  rkey?: string;
  cid?: unknown;
  valid?: boolean;
  value?: unknown;
  error?: unknown;
}

/** A bounded, validated record. */
export interface SpaceRecord {
  repo: string;
  collection: string;
  rkey: string;
  valid: boolean;
  value: Record<string, unknown> | null;
}

/** The subset of the SDK reader this module relies on. */
export interface SpaceRecordSource {
  listAll(
    collection: string,
    options: { repo: string; limit?: number; signal?: AbortSignal },
  ): AsyncGenerator<SpaceRecordItem>;
}

type DelegationTokenProvider = (
  space: { toString(): string },
  options: { signal?: AbortSignal },
) => Promise<string | undefined>;

/**
 * Delegation token from the user's PDS, using the existing OAuth session.
 * Requires the session to hold a read grant on the space.
 */
export function delegationTokenProviderForSession(
  session: SpaceSession,
): DelegationTokenProvider {
  return async (space, { signal } = {}) => {
    const url = new URL(
      "/xrpc/com.atproto.space.getDelegationToken",
      session.pdsUrl,
    );
    url.searchParams.set("space", space.toString());
    let response: Response;
    try {
      response = await session.makeRequest("GET", url.toString(), { signal });
    } catch (error) {
      throw mapSpaceError(error);
    }
    if (response.status === 401 || response.status === 403) {
      throw new SpaceReadError("unauthorized", "space access was not granted");
    }
    if (!response.ok) {
      throw new SpaceReadError(
        "unavailable",
        `delegation token request failed (${response.status})`,
      );
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body.token !== "string" || !body.token) {
      throw new SpaceReadError(
        "invalid",
        "delegation token response was invalid",
      );
    }
    return body.token;
  };
}

/**
 * Open a Space reader for the given session.
 *
 * `schema` is the space type Lexicon's main definition. `space` is an
 * `at:space/...` URI (or authority/key reference). The optional `fetchImpl`
 * should refuse private and loopback addresses in production.
 */
export function openSpaceReader(
  schema: Parameters<typeof SpaceReader.openSpace>[0],
  space: Parameters<typeof SpaceReader.openSpace>[1],
  session: SpaceSession,
  fetchImpl?: typeof globalThis.fetch,
): SpaceReader {
  return SpaceReader.openSpace(schema, space, {
    delegationTokenProvider: delegationTokenProviderForSession(session),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

function mapSpaceError(error: unknown): SpaceReadError {
  if (error instanceof SpaceReadError) return error;
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") {
    return new SpaceReadError("timeout", "space read timed out");
  }
  if (name === "AbortError") {
    return new SpaceReadError("aborted", "space read was aborted");
  }
  return new SpaceReadError("unavailable", "space read failed");
}

function toSpaceRecord(item: SpaceRecordItem): SpaceRecord | null {
  if (!item || typeof item !== "object") return null;
  const { repo, collection, rkey } = item;
  if (!isDid(repo) || !isNsid(collection) || !isSkey(rkey)) return null;
  return {
    repo,
    collection,
    rkey,
    valid: item.valid === true,
    value: boundedValue(item.value),
  };
}

export interface ListSpaceRecordsOptions {
  repo: string;
  collection: string;
  maxRecords?: number;
  pageLimit?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ListSpaceRecordsResult {
  records: SpaceRecord[];
  truncated: boolean;
}

/**
 * Iterate one collection of a repo in a Space with hard bounds.
 *
 * Stops after `maxRecords`, aborts after `timeoutMs`, and never retains more
 * than the bounded record value. Malformed entries are dropped.
 */
export async function listSpaceRecords(
  source: SpaceRecordSource,
  {
    repo,
    collection,
    maxRecords = DEFAULT_MAX_RECORDS,
    pageLimit = DEFAULT_PAGE_LIMIT,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  }: ListSpaceRecordsOptions,
): Promise<ListSpaceRecordsResult> {
  if (!isDid(repo)) throw new SpaceReadError("invalid", "invalid repo");
  if (!isNsid(collection)) {
    throw new SpaceReadError("invalid", "invalid collection");
  }
  const max = Math.max(
    1,
    Math.min(Math.trunc(maxRecords), DEFAULT_MAX_RECORDS * 10),
  );
  const limit = Math.max(1, Math.min(Math.trunc(pageLimit), 100));
  const deadline = AbortSignal.timeout(Math.max(1, timeoutMs));
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const records: SpaceRecord[] = [];
  try {
    for await (
      const item of source.listAll(collection, {
        repo,
        limit,
        signal: combined,
      })
    ) {
      if (records.length >= max) return { records, truncated: true };
      const record = toSpaceRecord(item);
      if (record) records.push(record);
    }
  } catch (error) {
    throw mapSpaceError(error);
  }
  return { records, truncated: false };
}
