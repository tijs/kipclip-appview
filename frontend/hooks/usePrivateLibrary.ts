import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PrivateBookmark,
  PrivateBulkChange,
  PrivateBulkItem,
  PrivateBulkResult,
  PrivateFields,
} from "../../shared/private-bookmarks.ts";
import type { SessionInfo } from "../../shared/types.ts";
import { apiPost } from "../utils/api.ts";

export type Visibility = "all" | "public" | "private";
type Snapshot = {
  did: string;
  connected: boolean;
  readOnly: boolean;
  bookmarks: PrivateBookmark[];
  error?: string;
};
const empty: PrivateBookmark[] = [];

// Space data lives only in this owner's React state, never the public cache.
export function usePrivateLibrary(
  session: SessionInfo | null,
  onDefault: (did: string, value: "private" | "public") => void,
) {
  const did = session?.privateBookmarks ? session.did : undefined;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [filter, setFilter] = useState<Visibility>("all");
  const bulkActive = useRef(false);
  const generation = useRef(0);
  const current = did && snapshot?.did === did ? snapshot : undefined;
  const request = useCallback(
    async (
      action: string,
      item?:
        | PrivateFields
        | { items: PrivateBulkItem[]; change: PrivateBulkChange }
        | "private"
        | "public",
    ) => {
      if (!did) throw new Error("Private bookmarks are unavailable.");
      const response = await apiPost("/api/private-bookmarks", {
        did,
        action,
        item,
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Private bookmarks are unavailable.");
      }
      return result;
    },
    [did],
  );

  const refresh = useCallback(async () => {
    if (!did) return;
    const id = ++generation.current;
    try {
      const result = await request("list");
      if (id === generation.current) {
        setSnapshot({
          did,
          connected: result.connected,
          readOnly: result.readOnly,
          bookmarks: result.connected ? result.bookmarks : empty,
        });
      }
    } catch (error) {
      if (id === generation.current) {
        setSnapshot({
          did,
          connected: false,
          readOnly: true,
          bookmarks: empty,
          error: error instanceof Error
            ? error.message
            : "Refresh private bookmarks.",
        });
      }
    }
  }, [did, request]);

  useEffect(() => {
    setFilter("all");
    setSnapshot(undefined);
    void refresh();
    if (!did) return;
    const resume = () => {
      if (!bulkActive.current && document.visibilityState === "visible") {
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", resume);
    return () => {
      generation.current++;
      document.removeEventListener("visibilitychange", resume);
    };
  }, [did, refresh]);

  async function mutate(
    action: "create" | "edit" | "delete",
    item: PrivateFields,
  ) {
    if (bulkActive.current) {
      throw new Error("Wait for the bulk update to finish.");
    }
    if (!current?.connected || current.readOnly) {
      throw new Error("Connect private bookmarks to save privately.");
    }
    const id = ++generation.current;
    try {
      const result = await request(action, item);
      if (!result.saved) {
        throw new Error("Private bookmark could not be saved.");
      }
      if (id !== generation.current) return;
      const saved: PrivateBookmark | undefined = result.bookmark;
      const uri = action === "delete" ? result.removed : saved?.uri;
      if (!uri) return await refresh();
      setSnapshot((previous) => {
        if (!previous?.connected || previous.did !== did) return previous;
        const bookmarks = previous.bookmarks.filter((row) => row.uri !== uri);
        if (saved) bookmarks.unshift(saved);
        return { ...previous, bookmarks };
      });
    } catch (error) {
      if (id === generation.current) await refresh();
      throw error;
    }
  }
  async function bulk(
    uris: string[],
    change: PrivateBulkChange,
    progress?: (processed: number) => void,
  ): Promise<string[]> {
    if (!current?.connected || current.readOnly || bulkActive.current) {
      throw new Error("Private bookmarks are unavailable for editing.");
    }
    const selected = new Set(uris);
    const rows = current.bookmarks.filter((row) => selected.has(row.uri));
    const updated = new Map<string, PrivateBulkResult["updated"][number]>();
    const removed = new Set<string>();
    const id = ++generation.current;
    let stale = false;
    bulkActive.current = true;
    try {
      for (let i = 0; i < rows.length; i += 5) {
        if (id !== generation.current) break;
        const items = rows.slice(i, i + 5).map((
          { uri, cid, annotationCid },
        ) => ({ uri, cid, annotationCid }));
        const result: PrivateBulkResult = await request("bulk", {
          items,
          change,
        });
        if (result.stale) stale = true;
        for (const uri of result.removed) removed.add(uri);
        for (const row of result.updated) updated.set(row.uri, row);
        progress?.(i + items.length);
      }
      if (stale && id === generation.current) await refresh();
    } catch {
      // A transport failure can hide a committed batch. Reconcile before retry.
      if (id === generation.current) await refresh();
    } finally {
      bulkActive.current = false;
    }
    if (id === generation.current) {
      setSnapshot((previous) =>
        previous?.did === did && previous?.connected
          ? {
            ...previous,
            bookmarks: previous.bookmarks.filter((row) => !removed.has(row.uri))
              .map((row) =>
                updated.has(row.uri) ? { ...row, ...updated.get(row.uri) } : row
              ),
          }
          : previous
      );
    }
    return uris.filter((uri) => !removed.has(uri) && !updated.has(uri));
  }
  async function setDefault(value: "private" | "public") {
    if (!did) return;
    const result = await request("setDefault", value);
    if (result.bookmarkDefault !== value) {
      throw new Error("Could not confirm your default. Reload Kipclip.");
    }
    onDefault(did, value);
  }
  async function disconnect() {
    generation.current++;
    await request("disconnect");
    generation.current++;
    setSnapshot(undefined);
    setFilter("all");
    await refresh();
  }
  async function connect() {
    const { url } = await request("connect");
    globalThis.location.assign(url);
  }
  return {
    enabled: !!did,
    bookmarkDefault: did
      ? session?.bookmarkDefault ?? "public"
      : "public" as const,
    setDefault,
    connected: !!current?.connected,
    readOnly: current?.readOnly,
    loading: !!did && !current,
    error: current?.error,
    bookmarks: current?.bookmarks ?? empty,
    filter: did ? filter : "all" as const,
    setFilter,
    refresh,
    bulk,
    mutate,
    connect,
    disconnect,
  };
}
