import type { ImportedBookmark } from "../../shared/types.ts";
import { getHost } from "../../runtime/host.ts";
import { parsePageText } from "../enrichment.ts";
import {
  buildSpaceUri,
  DEFAULT_TIMEOUT_MS,
  parseSpaceRecordUri,
  type SpaceSession,
} from "../space-reader.ts";
import { ANNOTATION_COLLECTION, BOOKMARK_COLLECTION } from "../route-utils.ts";
import { generateTidForTimestamp } from "../tid.ts";
import type {
  PrivateBookmark,
  PrivateBulkChange,
  PrivateBulkItem,
  PrivateBulkResult,
  PrivateFields,
} from "../../shared/private-bookmarks.ts";

import {
  deduplicateTagsCaseInsensitive,
  tagIncludes,
  tagsEqual,
} from "../../shared/tag-utils.ts";

export const spaceType = "com.kipclip.bookmarks";
export const spaceKey = "personal";
const pageSize = 100;
const policy = "com.atproto.personalspace.policy";
const tid = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

export class PrivateError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// Enrich only at save time. Never enqueue private URLs in the public preview
// worker, log fetch failures or persist remote image and favicon URLs.
async function privatePageText(subject: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const html = await Promise.race([
      getHost().pageHead(new URL(subject), controller.signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, 4000);
      }),
    ]);
    if (html) return parsePageText(html);
  } catch {
    // An unreachable page must not prevent a bookmark from being saved.
  } finally {
    clearTimeout(timer);
  }
  return {};
}

function checkFields(data: PrivateFields) {
  if (
    !data || typeof data.subject !== "string" || data.subject.length > 8192 ||
    !URL.canParse(data.subject) ||
    !["http:", "https:"].includes(new URL(data.subject).protocol) ||
    !Array.isArray(data.tags) || data.tags.length > 100 ||
    data.tags.some((tag) =>
      typeof tag !== "string" || !tag.trim() || tag.length > 64
    ) ||
    (data.description !== undefined &&
      (typeof data.description !== "string" ||
        data.description.length > 10000)) ||
    typeof data.title !== "string" || data.title.length > 1000 ||
    typeof data.note !== "string" || data.note.length > 10000
  ) {
    throw new PrivateError(400, "Check the link, title, note and tags.");
  }
}

// Validate the full file before committing any batch. A private bulk import
// uses the file's metadata without crawling an entire browsing history.
export function checkPrivateImport(row: ImportedBookmark) {
  checkFields({
    subject: row.url,
    title: row.title ?? "",
    description: row.description,
    tags: row.tags,
    note: "",
  });
  if (
    row.createdAt !== undefined &&
    (typeof row.createdAt !== "string" ||
      !Number.isFinite(Date.parse(row.createdAt)))
  ) {
    throw new PrivateError(400, "Check the dates in the import file.");
  }
}

interface Row {
  rkey: string;
  collection: string;
  cid: string;
  value: Record<string, unknown>;
}

export class PersonalLibrary {
  readonly space: string;
  constructor(private owner: SpaceSession) {
    this.space = buildSpaceUri(owner.did, spaceType, spaceKey);
  }

  // The authorised owner reads their own repo directly. No public repo fallback.
  private async request(
    method: string,
    params: Record<string, string>,
    body?: unknown,
    expectedError?: string,
  ) {
    const url = new URL("/xrpc/com.atproto.space." + method, this.owner.pdsUrl);
    url.search = new URLSearchParams(params).toString();
    const res = await this.owner.makeRequest(
      body ? "POST" : "GET",
      url.href,
      body
        ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
        : undefined,
    );
    if (res.status === 401 || res.status === 403) {
      throw new PrivateError(403, "Reconnect private bookmarks to continue.");
    }
    const result = await res.json();
    if (!res.ok) {
      if (
        res.status === 400 && expectedError && result.error === expectedError
      ) return null;
      if (
        result.error === "RecordNotFound" ||
        result.error === "RecordAlreadyExists"
      ) {
        throw new PrivateError(
          409,
          "The bookmark changed. Refresh and try again.",
        );
      }
      throw new PrivateError(
        502,
        "Your account provider could not complete the private request.",
      );
    }
    if (!result || typeof result !== "object") {
      throw new Error("Invalid Space response");
    }
    return result;
  }

  private async verifySpace(create: boolean) {
    const params = { space: this.space };
    let info = await this.request(
      "getSpace",
      params,
      undefined,
      "SpaceNotFound",
    );
    if (!info && create) {
      await this.request("createSpace", {}, {
        spaceType,
        skey: spaceKey,
        policy: { $type: policy },
      }, "SpaceAlreadyExists");
      info = await this.request("getSpace", params);
    }
    if (!info) return false;
    if (info.space !== this.space || info.policy?.$type !== policy) {
      throw new PrivateError(
        409,
        "This Space is not owner-only. Private bookmarks are unavailable.",
      );
    }
    return true;
  }

  private uri(collection: string, key: string) {
    return [this.space, this.owner.did, collection, key].join("/");
  }

  // Bound each round trip even when OAuth refresh ignores AbortSignal.
  // A slow but progressing library can take many round trips.
  private async timedRead<T>(request: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new PrivateError(
            504,
            "Private library timed out. Refresh to try again.",
          ),
        );
      }, DEFAULT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([request, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async list(): Promise<PrivateBookmark[]> {
    if (!await this.timedRead(this.verifySpace(false))) return [];
    const bookmarks = new Map<string, Row>();
    const annotations = new Map<string, Row>();
    const cursors = new Set<string>();
    let cursor = "";
    do {
      const page = await this.timedRead(this.request("listRecords", {
        space: this.space,
        repo: this.owner.did,
        limit: String(pageSize),
        ...(cursor ? { cursor } : {}),
      }));
      if (!Array.isArray(page.records)) throw new Error("Invalid page");
      for (const row of page.records as Row[]) {
        if (
          row.collection !== BOOKMARK_COLLECTION &&
          row.collection !== ANNOTATION_COLLECTION
        ) continue;
        const rows = row.collection === BOOKMARK_COLLECTION
          ? bookmarks
          : annotations;
        if (
          !tid.test(row.rkey) || !row.cid || !row.value || rows.has(row.rkey)
        ) throw new Error("Invalid record");
        rows.set(row.rkey, row);
      }
      cursor = page.cursor ?? "";
      if (
        typeof cursor !== "string" ||
        (cursor && (!page.records.length || cursors.has(cursor)))
      ) {
        throw new PrivateError(
          502,
          "Incomplete private library. No partial results were loaded.",
        );
      }
      cursors.add(cursor);
    } while (cursor);
    return Array.from(bookmarks.values(), (row) => {
      return this.toBookmark(row, annotations.get(row.rkey));
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private toBookmark(row: Row, annotation?: Row): PrivateBookmark {
    const uri = this.uri(BOOKMARK_COLLECTION, row.rkey);
    if (annotation && annotation.value.subject !== uri) {
      throw new Error("Invalid annotation");
    }
    const item = {
      uri,
      cid: row.cid,
      annotationCid: annotation?.cid ?? null,
      subject: row.value.subject as string,
      createdAt: row.value.createdAt as string,
      tags: (row.value.tags ?? []) as string[],
      description: annotation?.value.description as string | undefined,
      title: (annotation?.value.title ?? "") as string,
      note: (annotation?.value.note ?? "") as string,
    };
    checkFields(item);
    if (typeof item.createdAt !== "string") throw new Error("Invalid date");
    return item;
  }

  // Read back just the committed pair, including the provider's new CIDs.
  async readSaved(rkey: string, annotated: boolean) {
    const read = async (collection: string): Promise<Row> => {
      const row = await this.timedRead(this.request("getRecord", {
        space: this.space,
        repo: this.owner.did,
        collection,
        rkey,
      }));
      if (row.uri !== this.uri(collection, rkey) || !row.cid || !row.value) {
        throw new Error("Invalid saved record");
      }
      return { ...row, rkey, collection };
    };
    const bookmark = await read(BOOKMARK_COLLECTION);
    return this.toBookmark(
      bookmark,
      annotated ? await read(ANNOTATION_COLLECTION) : undefined,
    );
  }

  // Five pairs fit one atomic Space write. A stale selection must never
  // overwrite newer tags or remove a newer note.
  async bulk(
    items: PrivateBulkItem[],
    change: PrivateBulkChange,
  ): Promise<PrivateBulkResult> {
    const validTag = (tag: string) =>
      typeof tag === "string" && tag.trim() && tag.length <= 64;
    if (
      !Array.isArray(items) || !items.length || items.length > 5 ||
      new Set(items.map((item) => item?.uri)).size !== items.length ||
      !change ||
      (change.action !== "delete" &&
        !(change.action === "rename"
          ? validTag(change.from) && validTag(change.to)
          : ["add-tags", "remove-tags"].includes(change.action) &&
            Array.isArray(change.tags) &&
            change.tags.length && change.tags.length <= 100 &&
            change.tags.every(validTag)))
    ) {
      throw new PrivateError(400, "Invalid private selection.");
    }
    const refs = items.map((item) => {
      const key = parseSpaceRecordUri(item?.uri)?.rkey;
      if (
        !key || !tid.test(key) ||
        this.uri(BOOKMARK_COLLECTION, key) !== item.uri || !item.cid
      ) {
        throw new PrivateError(400, "Invalid private bookmark.");
      }
      return { ...item, rkey: key };
    });
    if (!await this.verifySpace(false)) {
      throw new PrivateError(409, "Private Space is missing.");
    }
    const target = { space: this.space, repo: this.owner.did };
    const read = (rkey: string, collection: string) =>
      this.timedRead(
        this.request(
          "getRecord",
          { ...target, collection, rkey },
          undefined,
          "RecordNotFound",
        ),
      );
    const writes = [];
    const result: PrivateBulkResult = { removed: [], updated: [] };
    const changed = [];
    // Bound independent reads to the five rows in this batch.
    const records = await Promise.all(refs.map(async (ref) => ({
      ...ref,
      record: await read(ref.rkey, BOOKMARK_COLLECTION),
      annotation: change.action === "delete"
        ? await read(ref.rkey, ANNOTATION_COLLECTION)
        : null,
    })));
    for (
      const { uri, cid, annotationCid, rkey, record, annotation } of records
    ) {
      if (!record || record.uri !== uri || record.cid !== cid) {
        result.stale = true;
        continue;
      }
      if (change.action === "delete") {
        if (
          (annotation?.cid ?? null) !== annotationCid ||
          (annotation &&
            (annotation.uri !== this.uri(ANNOTATION_COLLECTION, rkey) ||
              annotation.value.subject !== uri))
        ) {
          result.stale = true;
          continue;
        }
        for (
          const collection of annotation
            ? [BOOKMARK_COLLECTION, ANNOTATION_COLLECTION]
            : [BOOKMARK_COLLECTION]
        ) {
          writes.push({
            $type: "com.atproto.space.applyWrites#delete",
            collection,
            rkey,
          });
        }
        result.removed.push(uri);
        continue;
      }
      const current: string[] = record.value.tags ?? [];
      const tags = deduplicateTagsCaseInsensitive(
        change.action === "rename"
          ? current.map((t) => tagsEqual(t, change.from) ? change.to : t)
          : change.action === "add-tags"
          ? [...current, ...change.tags]
          : current.filter((t) => !tagIncludes(change.tags, t)),
      );
      if (tags.length > 100) continue;
      if (JSON.stringify(tags) === JSON.stringify(current)) {
        result.updated.push({ uri, cid, tags });
        continue;
      }
      writes.push({
        $type: "com.atproto.space.applyWrites#update",
        collection: BOOKMARK_COLLECTION,
        rkey,
        value: { ...record.value, tags },
      });
      changed.push({ uri, rkey, tags, subject: record.value.subject });
    }
    if (writes.length) {
      await this.request("applyWrites", {}, { ...target, writes });
    }
    const savedRows = await Promise.all(
      changed.map((row) => read(row.rkey, BOOKMARK_COLLECTION)),
    );
    changed.forEach(({ uri, tags, subject }, index) => {
      const saved = savedRows[index];
      if (
        !saved?.cid || saved.uri !== uri || saved.value.subject !== subject ||
        JSON.stringify(saved.value.tags ?? []) !== JSON.stringify(tags)
      ) {
        result.stale = true;
        return;
      }
      result.updated.push({ uri, cid: saved.cid, tags });
    });
    return result;
  }

  // At most five pairs per atomic Space write. Dates and record keys were
  // fixed at prepare time so a lost response can be reconciled safely.
  async importChunk(
    rows: (ImportedBookmark & { rkey: string })[],
    recover: boolean,
    beforeWrite: () => Promise<void>,
    checkpoint: (count: number) => Promise<void>,
  ) {
    if (!await this.verifySpace(true)) {
      throw new PrivateError(409, "Cannot import into this Space.");
    }
    for (let i = 0; i < rows.length; i += 5) {
      await beforeWrite();
      const batch = rows.slice(i, i + 5);
      // Only the first outstanding write could have lost its response.
      await this.importBatch(batch, recover && i === 0);
      if (i + batch.length < rows.length) await checkpoint(i + batch.length);
    }
  }

  private async importBatch(
    rows: (ImportedBookmark & { rkey: string })[],
    recover: boolean,
  ) {
    const target = { space: this.space, repo: this.owner.did };
    const writes = [];
    for (const row of rows) {
      const { url: subject, tags, rkey, createdAt } = row;
      const title = row.title ?? "", description = row.description;
      checkPrivateImport(row);
      if (!tid.test(rkey) || !createdAt) {
        throw new PrivateError(400, "Invalid import date.");
      }
      const record = { $type: BOOKMARK_COLLECTION, subject, tags, createdAt };
      const annotation = {
        $type: ANNOTATION_COLLECTION,
        subject: this.uri(BOOKMARK_COLLECTION, rkey),
        title,
        description,
        createdAt,
      };
      for (
        const value of title || description ? [record, annotation] : [record]
      ) {
        const collection = value.$type;
        if (recover) {
          const existing = await this.request(
            "getRecord",
            { ...target, collection, rkey },
            undefined,
            "RecordNotFound",
          );
          if (existing) {
            if (
              existing.uri !== this.uri(collection, rkey) ||
              !Object.entries(value).every(([key, v]) =>
                v === undefined ||
                JSON.stringify(existing.value[key]) === JSON.stringify(v)
              )
            ) {
              throw new PrivateError(
                409,
                "An imported bookmark changed. Import stopped to protect your edits.",
              );
            }
            continue;
          }
        }
        writes.push({
          $type: "com.atproto.space.applyWrites#create",
          collection,
          rkey,
          value,
        });
      }
    }
    if (writes.length) {
      await this.request("applyWrites", {}, { ...target, writes });
    }
  }

  mutate(
    action: "create",
    item: PrivateFields,
  ): Promise<{ rkey: string; annotated: boolean }>;
  mutate(
    action: "edit" | "delete",
    item: PrivateBookmark,
  ): Promise<{ rkey: string; annotated: boolean }>;
  async mutate(
    action: "create" | "edit" | "delete",
    item: PrivateFields & Partial<PrivateBookmark>,
  ) {
    if (action !== "delete") checkFields(item);
    const now = new Date();
    const ref = parseSpaceRecordUri(item?.uri);
    const rkey = action === "create" ? generateTidForTimestamp(now) : ref?.rkey;
    if (
      !rkey || !tid.test(rkey) ||
      (action !== "create" && item.uri !== this.uri(BOOKMARK_COLLECTION, rkey))
    ) throw new PrivateError(400, "Invalid private bookmark.");
    if (!await this.verifySpace(action === "create")) {
      throw new PrivateError(409, "Private Space is missing.");
    }
    const target = { space: this.space, repo: this.owner.did };
    let bookmark, annotation;
    if (action !== "create") {
      const read = (collection: string) =>
        this.request(
          "getRecord",
          { ...target, collection, rkey },
          undefined,
          "RecordNotFound",
        );
      bookmark = await read(BOOKMARK_COLLECTION);
      annotation = await read(ANNOTATION_COLLECTION);
      if (
        !bookmark || bookmark.uri !== item.uri || bookmark.cid !== item.cid ||
        (annotation?.cid ?? null) !== item.annotationCid ||
        (annotation && annotation.value.subject !== item.uri)
      ) {
        throw new PrivateError(
          409,
          "This bookmark changed. Refresh before editing.",
        );
      }
    }
    const createdAt = bookmark?.value.createdAt ?? now.toISOString();
    const operation = (collection: string, kind: string, value?: unknown) => ({
      $type: "com.atproto.space.applyWrites#" + kind,
      collection,
      rkey,
      value,
    });
    const writes = [];
    if (action === "delete") {
      writes.push(operation(BOOKMARK_COLLECTION, "delete"));
      if (annotation) writes.push(operation(ANNOTATION_COLLECTION, "delete"));
    } else {
      writes.push(
        operation(BOOKMARK_COLLECTION, bookmark ? "update" : "create", {
          ...bookmark?.value,
          $type: BOOKMARK_COLLECTION,
          subject: item.subject,
          createdAt,
          tags: item.tags,
        }),
      );
      const changedUrl = !bookmark || bookmark.value.subject !== item.subject;
      const preview = changedUrl ? await privatePageText(item.subject) : {};
      const title = item.title || preview.title || "";
      const description = changedUrl
        ? preview.description
        : item.description ?? annotation?.value.description;
      if (title || description || item.note || annotation) {
        writes.push(
          operation(ANNOTATION_COLLECTION, annotation ? "update" : "create", {
            ...annotation?.value,
            $type: ANNOTATION_COLLECTION,
            subject: this.uri(BOOKMARK_COLLECTION, rkey),
            createdAt: annotation?.value.createdAt ?? createdAt,
            title,
            description,
            note: item.note,
          }),
        );
      }
    }
    await this.request("applyWrites", {}, { ...target, writes });
    return { rkey, annotated: writes.length > 1 };
  }
}
