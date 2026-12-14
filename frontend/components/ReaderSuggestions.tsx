import { useEffect, useState } from "react";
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
export function ReaderSuggestions() {
  const [ratingItem, setRatingItem] = useState<Suggestion | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  useEffect(() => {
    if (ratingItem) return;
    let active = true;
    const load = () =>
      void apiGet(endpoint).then((r) => r.ok ? r.json() : null).then((data) => {
        if (active && data) setItems(data.items);
      }).catch(() => {});
    load();
    globalThis.addEventListener("focus", load);
    return () => {
      active = false;
      globalThis.removeEventListener("focus", load);
    };
  }, [ratingItem]);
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
        setItems((previous) => previous.filter((i) => i.url !== item.url));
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
        {items.slice(0, 5).map((item) => {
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
                  <div className="relative flex gap-2">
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
