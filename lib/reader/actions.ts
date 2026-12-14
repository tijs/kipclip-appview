/**
 * Verified Kipclip write-back for reader actions.
 *
 * Reader actions remove the configured reading-list tag, deleting a bookmark
 * only when no other tags remain. Every write is read back
 * before it is reported as done: the durable-state-first rule of the prototype
 * save jobs, without claiming a write that the PDS did not keep.
 *
 * Errors never echo PDS response text, which can contain private record data.
 */

import { tagIncludes, tagsEqual } from "../../shared/tag-utils.ts";

export interface ReaderSession {
  did: string;
  pdsUrl: string;
  makeRequest(
    method: string,
    url: string,
    init?: RequestInit,
  ): Promise<Response>;
}

export interface BookmarkRef {
  rkey: string;
  collection: string;
}

export type ReaderActionErrorCode =
  | "conflict"
  | "invalid"
  | "unavailable"
  | "unauthorized";

export class ReaderActionError extends Error {
  code: ReaderActionErrorCode;

  constructor(code: ReaderActionErrorCode, message: string) {
    super(message);
    this.name = "ReaderActionError";
    this.code = code;
  }
}

const PDS_TIMEOUT_MS = 15_000;
const RKEY_RE = /^[a-zA-Z0-9._~:-]{1,512}$/;
const NSID_RE = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z0-9][a-zA-Z0-9-]*)+$/;

function validate(ref: BookmarkRef): BookmarkRef {
  if (!RKEY_RE.test(ref.rkey ?? "")) {
    throw new ReaderActionError("invalid", "invalid record key");
  }
  if (!NSID_RE.test(ref.collection ?? "")) {
    throw new ReaderActionError("invalid", "invalid collection");
  }
  return ref;
}

export interface RecordState {
  cid: string;
  value: Record<string, unknown>;
}

function xrpc(
  session: ReaderSession,
  method: string,
  params: Record<string, string> = {},
): string {
  const url = new URL(`/xrpc/com.atproto.repo.${method}`, session.pdsUrl);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export async function getRecord(
  session: ReaderSession,
  ref: BookmarkRef,
): Promise<RecordState | null> {
  validate(ref);
  let response: Response;
  try {
    response = await session.makeRequest(
      "GET",
      xrpc(session, "getRecord", {
        repo: session.did,
        collection: ref.collection,
        rkey: ref.rkey,
      }),
      { signal: AbortSignal.timeout(PDS_TIMEOUT_MS) },
    );
  } catch {
    throw new ReaderActionError("unavailable", "bookmark could not be read");
  }
  if (response.status === 400 || response.status === 404) {
    const error = await response.json().catch(() => null);
    if (error?.error === "RecordNotFound") return null;
  }
  if (response.status === 401 || response.status === 403) {
    throw new ReaderActionError(
      "unauthorized",
      "bookmark access was not granted",
    );
  }
  if (!response.ok) {
    throw new ReaderActionError("unavailable", "bookmark could not be read");
  }
  const body = await response.json().catch(() => null);
  if (
    !body || typeof body.cid !== "string" || !body.value ||
    typeof body.value !== "object"
  ) {
    throw new ReaderActionError("invalid", "bookmark record was invalid");
  }
  return { cid: body.cid, value: body.value };
}

async function write(
  session: ReaderSession,
  method: string,
  body: Record<string, unknown>,
): Promise<void> {
  let response: Response;
  try {
    response = await session.makeRequest("POST", xrpc(session, method), {
      signal: AbortSignal.timeout(PDS_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ReaderActionError("unavailable", "bookmark write failed");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ReaderActionError(
      "unauthorized",
      "bookmark write was not granted",
    );
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    if (error?.error === "InvalidSwap") {
      throw new ReaderActionError(
        "conflict",
        "Bookmark changed. Refresh and try again.",
      );
    }
    throw new ReaderActionError("unavailable", "bookmark write failed");
  }
}

export type RemoveTagResult =
  | { status: "missing" | "unchanged" | "deleted" }
  | { status: "updated"; record: RecordState };

/**
 * Remove one tag from a bookmark, deleting the record if it was the only tag,
 * and verify the result by reading it back.
 */
export async function removeBookmarkTag(
  session: ReaderSession,
  ref: BookmarkRef,
  tag = "toread",
  verified?: RecordState,
): Promise<RemoveTagResult> {
  validate(ref);
  if (!tag || typeof tag !== "string") {
    throw new ReaderActionError("invalid", "invalid tag");
  }
  const current = verified ?? await getRecord(session, ref);
  if (!current) return { status: "missing" };
  const tags = current.value.tags;
  if (
    !Array.isArray(tags) || !tags.every((entry) => typeof entry === "string")
  ) {
    throw new ReaderActionError("invalid", "bookmark tags were invalid");
  }
  if (!tagIncludes(tags, tag)) return { status: "unchanged" };

  const remaining = tags.filter((entry) => !tagsEqual(entry, tag));
  if (!remaining.length) return await deleteBookmark(session, ref, current);
  await write(session, "putRecord", {
    repo: session.did,
    collection: ref.collection,
    rkey: ref.rkey,
    record: { ...current.value, tags: remaining },
    swapRecord: current.cid,
  });
  const after = await getRecord(session, ref);
  const afterTags = after?.value.tags;
  if (
    !Array.isArray(afterTags) ||
    !afterTags.every((value) => typeof value === "string") ||
    tagIncludes(afterTags, tag)
  ) {
    throw new ReaderActionError(
      "unavailable",
      "tag removal could not be verified",
    );
  }
  return { status: "updated", record: after };
}

/** Delete a bookmark and verify it is gone. */
export async function deleteBookmark(
  session: ReaderSession,
  ref: BookmarkRef,
  verified?: RecordState,
): Promise<{ status: "missing" | "deleted" }> {
  validate(ref);
  const current = verified ?? await getRecord(session, ref);
  if (!current) return { status: "missing" };
  await write(session, "deleteRecord", {
    swapRecord: current.cid,
    repo: session.did,
    collection: ref.collection,
    rkey: ref.rkey,
  });
  if (await getRecord(session, ref)) {
    throw new ReaderActionError(
      "unavailable",
      "bookmark deletion could not be verified",
    );
  }
  return { status: "deleted" };
}

export interface SaveBookmarkInput {
  rkey?: string;
  subject: string;
  tags: string[];
  createdAt?: string;
}

export interface SavedBookmark {
  status: "created";
  rkey: string;
  uri: string;
  cid: string;
  value: Record<string, unknown>;
}

function cleanTags(tags: string[]): string[] {
  if (!Array.isArray(tags)) {
    throw new ReaderActionError("invalid", "invalid tags");
  }
  const cleaned = tags
    .filter((tag): tag is string => typeof tag === "string")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0 && tag.length <= 64);
  return [...new Set(cleaned)];
}

/**
 * Create a bookmark and verify it by reading it back.
 *
 * The record is durable on the PDS before this returns; a mirror update or
 * annotation write is the caller's job and must never be reported as the save.
 */
export async function saveBookmark(
  session: ReaderSession,
  collection: string,
  input: SaveBookmarkInput,
): Promise<SavedBookmark> {
  if (!NSID_RE.test(collection ?? "")) {
    throw new ReaderActionError("invalid", "invalid collection");
  }
  if (input.rkey !== undefined) validate({ collection, rkey: input.rkey });
  let parsed: URL;
  try {
    parsed = new URL(input.subject);
  } catch {
    throw new ReaderActionError("invalid", "invalid url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ReaderActionError("invalid", "invalid url");
  }
  const tags = cleanTags(input.tags);
  const createdAt = input.createdAt ?? new Date().toISOString();
  let response: Response;
  try {
    response = await session.makeRequest(
      "POST",
      xrpc(session, "createRecord"),
      {
        signal: AbortSignal.timeout(PDS_TIMEOUT_MS),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: session.did,
          collection,
          rkey: input.rkey,
          record: { subject: input.subject, createdAt, tags },
        }),
      },
    );
  } catch {
    throw new ReaderActionError("unavailable", "bookmark save failed");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ReaderActionError(
      "unauthorized",
      "bookmark write was not granted",
    );
  }
  if (!response.ok) {
    throw new ReaderActionError("unavailable", "bookmark save failed");
  }
  const body = await response.json().catch(() => null);
  const uri = body && typeof body.uri === "string" ? body.uri : "";
  const cid = body && typeof body.cid === "string" ? body.cid : "";
  const rkey = uri.split("/").pop() ?? "";
  if (
    !rkey || !cid || (input.rkey !== undefined && rkey !== input.rkey) ||
    uri !== `at://${session.did}/${collection}/${rkey}`
  ) {
    throw new ReaderActionError(
      "invalid",
      "bookmark save response was invalid",
    );
  }
  const readback = await getRecord(session, { rkey, collection });
  const readTags = readback?.value.tags;
  if (
    !readback || readback.value.subject !== input.subject ||
    !Array.isArray(readTags) ||
    !tags.every((tag) => readTags.includes(tag))
  ) {
    throw new ReaderActionError(
      "unavailable",
      "bookmark save could not be verified",
    );
  }
  return {
    status: "created",
    rkey,
    uri,
    cid,
    value: readback.value,
  };
}

/** Add one tag to an existing bookmark and verify it by reading it back. */
export async function addBookmarkTag(
  session: ReaderSession,
  ref: BookmarkRef,
  tag: string,
  expectedCid?: string,
): Promise<{ status: "missing" | "unchanged" | "updated" }> {
  validate(ref);
  if (!tag || typeof tag !== "string") {
    throw new ReaderActionError("invalid", "invalid tag");
  }
  const current = await getRecord(session, ref);
  if (!current) return { status: "missing" };
  const tags = current.value.tags ?? [];
  if (
    !Array.isArray(tags) || !tags.every((entry) => typeof entry === "string")
  ) {
    throw new ReaderActionError("invalid", "bookmark tags were invalid");
  }
  if (expectedCid && expectedCid !== current.cid) {
    throw new ReaderActionError("conflict", "Bookmark changed");
  }
  if (tagIncludes(tags, tag)) return { status: "unchanged" };
  await write(session, "putRecord", {
    repo: session.did,
    collection: ref.collection,
    rkey: ref.rkey,
    record: { ...current.value, tags: [...tags, tag] },
    swapRecord: current.cid,
  });
  const after = await getRecord(session, ref);
  const afterTags = after?.value.tags;
  if (!Array.isArray(afterTags) || !afterTags.includes(tag)) {
    throw new ReaderActionError(
      "unavailable",
      "tag addition could not be verified",
    );
  }
  return { status: "updated" };
}
