import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PrivateBookmark,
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
export function usePrivateLibrary(session: SessionInfo | null) {
  const did = session?.privateBookmarks ? session.did : undefined;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [filter, setFilter] = useState<Visibility>("all");
  const generation = useRef(0);
  const current = did && snapshot?.did === did ? snapshot : undefined;
  const request = useCallback(async (action: string, item?: PrivateFields) => {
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
  }, [did]);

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
      if (document.visibilityState === "visible") void refresh();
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
    if (!current?.connected || current.readOnly) {
      throw new Error("Connect private bookmarks to save privately.");
    }
    const id = ++generation.current;
    try {
      const result = await request(action, item);
      if (!result.saved) {
        throw new Error("Private bookmark could not be saved.");
      }
      if (id === generation.current) await refresh();
    } catch (error) {
      if (id === generation.current) await refresh();
      throw error;
    }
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
    connected: !!current?.connected,
    readOnly: current?.readOnly,
    loading: !!did && !current,
    error: current?.error,
    bookmarks: current?.bookmarks ?? empty,
    filter: did ? filter : "all" as const,
    setFilter,
    refresh,
    mutate,
    connect,
    disconnect,
  };
}
