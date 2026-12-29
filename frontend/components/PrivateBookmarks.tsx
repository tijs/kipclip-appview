import { useEffect, useRef, useState } from "react";
import type { PrivateBookmark } from "../../shared/private-bookmarks.ts";
import { apiPost } from "../utils/api.ts";

const endpoint = "/api/private-bookmarks";
const button =
  "rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium disabled:opacity-50";
const primary =
  "rounded-lg bg-gray-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";
const input =
  "block w-full mt-1 rounded-lg border border-gray-300 bg-white p-2 text-base";
type Status = {
  connected: boolean;
  readOnly: boolean;
  bookmarks?: PrivateBookmark[];
};

export function PrivateBookmarks(
  { did, empty }: { key?: string; did: string; empty: boolean },
) {
  const [data, setData] = useState<Status | null>(null);
  const [hidden, setHidden] = useState(false);
  const [editing, setEditing] = useState<PrivateBookmark | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const sequence = useRef(0);

  async function run(action: string, item?: unknown) {
    const id = ++sequence.current;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await apiPost(endpoint, { did, action, item });
      const result = await response.json();
      if (id !== sequence.current) return;
      if (response.status === 404) {
        setEditing(null);
        setHidden(true);
        setData(null);
        return;
      }
      if (!response.ok) {
        if (action === "list" || response.status === 403) {
          setData(null);
          setEditing(null);
        }
        setError(result.error || "Could not load private bookmarks.");
        return;
      }
      if (result.url) {
        globalThis.location.assign(result.url);
        return;
      }
      if (result.saved) {
        setEditing(null);
        form.current?.reset();
        setData(null);
        await run("list");
        if (sequence.current === id + 1) {
          setMessage(
            action === "delete"
              ? "Bookmark deleted."
              : "Bookmark saved privately.",
          );
        }
        return;
      }
      if (!result.connected || action === "list") setEditing(null);
      setData(result);
    } catch {
      if (id === sequence.current) {
        setData(null);
        setEditing(null);
        setError(
          "Connection interrupted. Refresh to check your private bookmarks.",
        );
      }
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }

  useEffect(() => {
    void run("list");
    return () => {
      sequence.current++;
    };
  }, [did]);

  if (hidden) {
    return empty
      ? (
        <p className="text-gray-500 text-sm">
          No active experiments right now.
        </p>
      )
      : null;
  }
  if (!data && busy && !error) {
    return <p role="status">Checking private bookmarks…</p>;
  }

  function download() {
    const file = new Blob([JSON.stringify(data.bookmarks, null, 2)], {
      type: "application/json",
    });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = "private-bookmarks.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  return (
    <section className="space-y-4 rounded-xl border border-gray-200 p-5">
      <h3 className="text-xl font-semibold">Private bookmarks</h3>
      <p className="text-sm text-gray-600">
        Only you and authorised apps can read these links on your account
        provider. They stay out of public tags, feeds and automatic previews.
        Regular saves are still public.
      </p>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {message && <p role="status">{message}</p>}
      {data?.readOnly && <p>Private bookmarks are temporarily read-only.</p>}
      <div className="flex flex-wrap gap-2">
        {!data?.connected && !data?.readOnly && (
          <button
            type="button"
            className={primary}
            disabled={busy}
            onClick={() => void run("connect")}
          >
            Connect private bookmarks
          </button>
        )}
        {(data?.connected || error) && (
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => void run("list")}
          >
            Refresh
          </button>
        )}
        {data?.bookmarks?.length > 0 && (
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={download}
          >
            Export JSON
          </button>
        )}
        {(data?.connected || error) && (
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => void run("disconnect")}
          >
            Disconnect
          </button>
        )}
      </div>
      {data?.connected && !data.readOnly && (
        <form
          key={editing?.uri ?? "new"}
          ref={form}
          method="post"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const field = (name: string) =>
              String(values.get(name) ?? "").trim();
            void run(editing ? "edit" : "create", {
              ...editing,
              subject: field("subject"),
              title: field("title"),
              note: field("note"),
              tags: field("tags").split(",").map((tag) => tag.trim()).filter(
                Boolean,
              ),
            });
          }}
        >
          <fieldset disabled={busy} className="space-y-3 text-sm">
            <legend className="font-semibold">
              {editing ? "Edit private bookmark" : "Add a private bookmark"}
            </legend>
            <label className="block">
              URL<input
                name="subject"
                required
                type="url"
                maxLength={8192}
                className={input}
                defaultValue={editing?.subject}
              />
            </label>
            <label className="block">
              Title<input
                name="title"
                maxLength={1000}
                className={input}
                defaultValue={editing?.title}
              />
            </label>
            <label className="block">
              Tags (comma-separated)<input
                name="tags"
                className={input}
                defaultValue={editing?.tags.join(", ")}
              />
            </label>
            <label className="block">
              Note<textarea
                name="note"
                maxLength={10000}
                className={input}
                defaultValue={editing?.note}
              />
            </label>
            <button className={primary} type="submit">
              {editing ? "Save changes" : "Save privately"}
            </button>
            {editing && (
              <button
                type="button"
                className={button}
                onClick={() => setEditing(null)}
              >
                Cancel
              </button>
            )}
          </fieldset>
        </form>
      )}
      {data?.bookmarks?.length === 0 && <p>No private bookmarks yet.</p>}
      {data?.bookmarks?.map((bookmark) => (
        <article
          key={bookmark.uri}
          className="space-y-2 border-t border-gray-200 pt-4 break-words"
        >
          <a
            href={bookmark.subject}
            rel="noreferrer noopener"
            target="_blank"
            className="font-semibold underline"
          >
            {bookmark.title || bookmark.subject}
          </a>
          {bookmark.title && (
            <p className="text-sm text-gray-600">{bookmark.subject}</p>
          )}
          <p className="whitespace-pre-wrap">{bookmark.note}</p>
          <p className="text-sm text-gray-600">{bookmark.tags.join(" · ")}</p>
          {!data.readOnly && (
            <div className="flex gap-2">
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => {
                  setEditing(bookmark);
                  requestAnimationFrame(() =>
                    form.current?.querySelector("input")?.focus()
                  );
                }}
              >
                Edit
              </button>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => {
                  if (
                    globalThis.confirm(
                      "Delete this private bookmark and its note?",
                    )
                  ) void run("delete", bookmark);
                }}
              >
                Delete
              </button>
            </div>
          )}
        </article>
      ))}
    </section>
  );
}
