import { useInitialPrivateSave, VisibilityField } from "./VisibilityField.tsx";
import { useApp } from "../context/AppContext.tsx";
import { useEffect, useRef, useState } from "react";
import { apiGet, apiPost } from "../utils/api.ts";
import type { ReaderRating } from "../../shared/reader-contract.ts";
import { ReaderCardContent, readerCardStyle } from "./ReaderCardContent.tsx";
import { ReaderRatingDialog } from "./ReaderRatingDialog.tsx";
import { toast } from "sonner";

type Suggestion = {
  id: number;
  title: string;
  url: string;
  rankedAt: string;
  description?: string;
  image?: string;
};
const endpoint = "/api/reader/suggestions";
const visibleCount = 5;

// Keep the highest ranked five, filling vacated slots without moving other cards.
function refill(previous: Suggestion[], ranked: Suggestion[]) {
  const top = ranked.slice(0, visibleCount);
  const slots = previous.slice(0, top.length).map((old) =>
    top.find((item) => item.url === old.url)
  );
  const incoming = top.filter((item) => !slots.includes(item));
  return [
    ...slots.map((item) => item ?? incoming.shift()!),
    ...incoming,
    ...ranked.slice(visibleCount),
  ];
}

export function ReaderSuggestions() {
  const { preferences, addBookmark, personal, session } = useApp();
  const defaultPrivate = useInitialPrivateSave();
  const [privateSave, setPrivateSave] = useState(false);
  const blocked = privateSave && (!personal.connected || personal.readOnly);
  const [saving, setSaving] = useState(false);
  const [saveItem, setSaveItem] = useState<Suggestion | null>(null);
  const [saveError, setSaveError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const tag = preferences.readingListTag || "toread";
  useEffect(() => {
    const el = dialog.current;
    if (!saveItem || !el) return;
    el.showModal();
    return () => el.close();
  }, [saveItem]);
  async function save() {
    if (!saveItem || pending.current || blocked) return;
    pending.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const response = await apiPost(endpoint + "/save", {
        id: saveItem.id,
        rankedAt: saveItem.rankedAt,
        url: saveItem.url,
        tag,
        ...(personal.enabled
          ? {
            visibility: privateSave ? "private" : "public",
            did: session?.did,
          }
          : {}),
        confirmPublic: !privateSave,
      });
      if (privateSave && response.status === 403) {
        setSaveError(
          "Private saving is unavailable. Check your connection and try again.",
        );
        await personal.refresh();
        return;
      }
      if (response.status === 409) {
        setSaveError(
          "This suggestion or reading list has changed. Close and refresh before trying again.",
        );
        return;
      }
      if (!response.ok) throw Error();
      const result = await response.json();
      if (privateSave) {
        if (!result.saved || result.visibility !== "private") throw Error();
        await personal.refresh();
        if (personal.filter === "public") personal.setFilter("all");
      } else {
        if (!result.bookmark?.uri?.startsWith("at://")) throw Error();
        addBookmark(result.bookmark);
        if (personal.filter === "private") personal.setFilter("all");
      }
      consume(saveItem.url);
      setSaveItem(null);
      toast("Saved to your reading list");
    } catch {
      setSaveError("Could not verify the save. You can try again safely.");
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  const [ratingItem, setRatingItem] = useState<Suggestion | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  const request = useRef(0);
  const underfilled = useRef(true);
  useEffect(() => {
    underfilled.current = items.length < visibleCount;
  }, [items.length]);
  const [revision, setRevision] = useState(0);
  function consume(url: string) {
    // Invalidate any focus refresh that started before the write completed.
    request.current++;
    setItems((previous) =>
      refill(previous, previous.filter((i) => i.url !== url))
    );
    setRevision((value) => value + 1);
  }
  useEffect(() => {
    if (ratingItem || saveItem) return;
    const load = async () => {
      if (document.hidden) return;
      const id = ++request.current;
      try {
        const response = await apiGet(endpoint);
        if (!response.ok) return;
        const { items: ranked } = await response.json();
        if (id === request.current && Array.isArray(ranked)) {
          setItems((previous) => refill(previous, ranked));
        }
      } catch {
        // Keep the buffered suggestions until the next refresh.
      }
    };
    void load();
    // Check for new batches only while a slot is empty.
    const timer = setInterval(() => {
      if (underfilled.current) void load();
    }, 60_000);
    globalThis.addEventListener("focus", load);
    document.addEventListener("visibilitychange", load);
    return () => {
      request.current++;
      clearInterval(timer);
      globalThis.removeEventListener("focus", load);
      document.removeEventListener("visibilitychange", load);
    };
  }, [ratingItem, saveItem, revision]);
  async function act(item: Suggestion, action: string, rating?: ReaderRating) {
    try {
      const response = await apiPost(endpoint, {
        id: item.id,
        rankedAt: item.rankedAt,
        action,
        rating,
      });
      if (!response.ok) throw new Error();
      if (action !== "open") {
        consume(item.url);
      }
      return true;
    } catch {
      toast.error("Could not save your feedback. Refresh and try again.");
      return false;
    }
  }
  if (!items.length) return null;
  return (
    <section
      aria-label="Private suggestions"
      className="mb-8 w-full max-w-3xl mx-auto"
    >
      <h2 className="font-bold text-lg text-gray-900">Private suggestions</h2>
      <p className="text-sm text-gray-600 mt-1 mb-4">
        From your newsletters. Read and Skip leave your bookmarks unchanged.
      </p>
      <div className="space-y-4">
        {items.slice(0, visibleCount).map((item) => {
          const domain = new URL(item.url).hostname.replace(/^www\./, "");
          const title = item.title || domain;
          return (
            <article key={item.id} className={readerCardStyle}>
              <ReaderCardContent
                domain={domain}
                title={title}
                description={item.description}
                image={item.image}
                href={item.url}
                onOpen={() => void act(item, "open")}
                actions={
                  <div className="relative flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="px-2 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 rounded-lg"
                      onClick={() => {
                        setSaveError("");
                        setPrivateSave(defaultPrivate);
                        setSaveItem(item);
                      }}
                    >
                      Save for later
                    </button>
                    <button
                      type="button"
                      className="px-4 py-2 text-sm font-medium text-gray-700 rounded-lg border border-gray-300 hover:bg-gray-50"
                      onClick={() => void act(item, "skip")}
                    >
                      Skip
                    </button>
                    <button
                      type="button"
                      className="px-4 py-2 text-sm font-medium text-green-700 rounded-lg border border-green-600 hover:bg-green-50"
                      onClick={() => setRatingItem(item)}
                    >
                      Read
                    </button>
                  </div>
                }
              />
            </article>
          );
        })}
      </div>
      {saveItem && (
        <dialog
          ref={dialog}
          aria-labelledby="reader-save-title"
          aria-describedby="reader-save-description"
          className="fixed inset-0 m-auto max-md:mb-0 w-full max-w-md rounded-t-2xl md:rounded-2xl bg-white text-gray-900 shadow-xl backdrop:bg-black/40"
          onCancel={(e) => {
            e.preventDefault();
            if (!saving) setSaveItem(null);
          }}
          onClick={(e) => {
            if (!saving && e.target === e.currentTarget) setSaveItem(null);
          }}
        >
          <div className="p-5 space-y-4">
            <h3 id="reader-save-title" className="font-semibold text-lg">
              Save to your reading list?
            </h3>
            <VisibilityField
              privateSave={privateSave}
              disabled={saving}
              change={(value) => {
                setPrivateSave(value);
                setSaveError("");
              }}
            />
            <p id="reader-save-description" className="text-sm text-gray-700">
              {privateSave
                ? (
                  <>
                    Kipclip will save this link with the <strong>{tag}</strong>
                    {" "}
                    tag in your private Space.
                  </>
                )
                : (
                  <>
                    This URL and the <strong>{tag}</strong>{" "}
                    tag will be public on your AT Protocol account. Your
                    newsletter and ratings stay private.
                  </>
                )}
            </p>
            <p
              dir="ltr"
              className="break-all max-h-40 overflow-auto rounded-lg bg-gray-50 p-3 text-sm"
            >
              {saveItem.url}
            </p>
            {saveError && (
              <p role="alert" className="text-red-700 text-sm">{saveError}</p>
            )}
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={saving}
                className="px-4 py-3 text-sm"
                onClick={() => setSaveItem(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving || blocked}
                className="px-4 py-3 rounded-lg bg-gray-900 text-white text-sm font-medium disabled:opacity-50"
                onClick={save}
              >
                {saving
                  ? "Saving…"
                  : privateSave
                  ? "Save privately"
                  : "Save public bookmark"}
              </button>
            </div>
          </div>
        </dialog>
      )}
      {ratingItem && (
        <ReaderRatingDialog
          title={ratingItem.title || ratingItem.url}
          onUndo={() => setRatingItem(null)}
          onFinish={async (rating) => {
            const success = await act(ratingItem, "read", rating);
            setRatingItem(null);
            return success;
          }}
        />
      )}
    </section>
  );
}
