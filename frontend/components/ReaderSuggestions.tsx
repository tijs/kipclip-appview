import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../utils/api.ts";
import { toast } from "sonner";

type Suggestion = { id: number; title: string; url: string; rankedAt: string };
const endpoint = "/api/reader/suggestions";
export function ReaderSuggestions() {
  const [items, setItems] = useState<Suggestion[]>([]);
  useEffect(() => {
    let active = true;
    apiGet(endpoint).then((r) => r.ok ? r.json() : null).then((data) => {
      if (active && data) setItems(data.items);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  async function act(item: Suggestion, action: string) {
    try {
      const response = await apiPost(endpoint, {
        id: item.id,
        rankedAt: item.rankedAt,
        action,
      });
      if (!response.ok) throw new Error();
      if (action !== "open") {
        setItems((previous) => previous.filter((i) => i.id !== item.id));
      }
    } catch {
      toast.error("Could not save your feedback. Refresh and try again.");
    }
  }
  if (!items.length) return null;
  return (
    <section className="p-4 mb-5 rounded-lg border bg-white max-w-3xl mx-auto">
      <h2 className="font-bold text-lg">Private suggestions</h2>
      <p className="text-sm text-gray-600">
        These newsletter links are private. Feedback here never changes your
        public bookmarks.
      </p>
      {items.slice(0, 5).map((item) => (
        <div key={item.id} className="py-3 border-b">
          <a
            href={item.url}
            className="font-medium underline break-words"
            target="_blank"
            rel="noopener noreferrer"
            onClick={() =>
              void act(item, "open")}
          >
            {item.title || new URL(item.url).hostname}
          </a>
          <p className="text-sm text-gray-500">{new URL(item.url).hostname}</p>
          <div className="flex gap-4 text-sm pt-2">
            {[["read", "Read"], ["skip", "Skip"], ["less", "Less like this"]]
              .map(([value, label]) => (
                <button
                  type="button"
                  key={value}
                  onClick={() => void act(item, value)}
                >
                  {label}
                </button>
              ))}
          </div>
        </div>
      ))}
    </section>
  );
}
