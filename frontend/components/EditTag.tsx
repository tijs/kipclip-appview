import { tagIncludes, tagsEqual } from "../../shared/tag-utils.ts";
import {
  parseSearchQuery,
  toggleTagInQuery,
} from "../../shared/search-query.ts";
import { toast } from "sonner";
import { useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { EnrichedTag } from "../../shared/types.ts";
import { useApp } from "../context/AppContext.tsx";
import { apiFetch, apiGet } from "../utils/api.ts";
import { Button } from "./Button.tsx";

interface EditTagProps {
  tag: EnrichedTag;
  onClose: () => void;
  onTagUpdated: (tag: EnrichedTag) => void;
  onTagDeleted: (tagUri: string) => void;
}

export function EditTag(
  { tag, onClose, onTagUpdated, onTagDeleted }: EditTagProps,
) {
  const {
    loadBookmarks,
    personal,
    libraryTags,
    bookmarks,
    setBookmarkSearchQuery,
  } = useApp();
  const privateOnly = tag.uri.startsWith("private-tag:");
  const matches = useMemo(
    () => personal.bookmarks.filter((row) => tagIncludes(row.tags, tag.value)),
    [personal.bookmarks, tag.value],
  );
  const [pending, setPending] = useState<
    { to?: string; privateStarted?: boolean } | null
  >(null);
  const [progress, setProgress] = useState("");
  const [failures, setFailures] = useState<string[]>([]);
  const blocked = personal.loading ||
    ((privateOnly || matches.length > 0 || pending?.privateStarted) &&
      (!personal.connected || personal.readOnly));
  const failedSet = new Set(failures);
  function updateFilter(to?: string) {
    const known = libraryTags.map((t) => t.value);
    setBookmarkSearchQuery((query) => {
      const parsed = parseSearchQuery(query, known);
      for (const excluded of [false, true]) {
        const list = excluded ? parsed.excludedTags : parsed.tags;
        if (!tagIncludes(list, tag.value)) continue;
        query = toggleTagInQuery(query, tag.value, known, excluded);
        if (
          to && !tagIncludes(list.filter((t) => !tagsEqual(t, tag.value)), to)
        ) query = toggleTagInQuery(query, to, known, excluded);
      }
      return query;
    });
  }

  async function changePrivate(to?: string) {
    if (blocked) {
      throw Error("Connect private bookmarks before editing this tag.");
    }
    if (
      !pending && to && !tagsEqual(to, tag.value) &&
      libraryTags.some((t) => tagsEqual(t.value, to))
    ) {
      throw Error("A tag with this name already exists.");
    }
    const uris = matches.filter((row) =>
      row.tags.some((t) => tagsEqual(t, tag.value) && t !== to)
    ).map((row) => row.uri);
    if (!uris.length) return;
    setPending({ to, privateStarted: true });
    const failed = await personal.bulk(
      uris,
      to
        ? { action: "rename", from: tag.value, to }
        : { action: "remove-tags", tags: [tag.value] },
      (n) => setProgress(`${n} of ${uris.length} private bookmarks checked`),
    );
    setProgress("");
    if (failed.length) {
      setFailures(failed);
      throw Error(
        `${failed.length} private bookmark changes unconfirmed. Refresh if needed, then retry. Public bookmarks have not changed.`,
      );
    }
  }

  async function publicFailure(response: Response, to?: string) {
    const data = await response.json();
    if (data.failedUris) {
      setFailures(data.failedUris);
      setPending({ to, privateStarted: pending?.privateStarted });
      void refreshAfterChange();
    }
    throw Error(data.message || data.error || "Failed to change public tag");
  }

  const [value, setValue] = useState(tag.value);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Extract rkey from URI (format: at://did:plc:xxx/com.kipclip.tag/rkey)
  const rkey = tag.uri.split("/").pop()!;

  function writePublicTag(to?: string) {
    return apiFetch(`/api/tags/${rkey}`, {
      method: to ? "PUT" : "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Kipclip-Tag": tag.uri,
        "X-Kipclip-Cid": tag.cid,
      },
      body: to ? JSON.stringify({ value: to }) : undefined,
    });
  }

  async function refreshAfterChange() {
    try {
      await loadBookmarks();
    } catch {
      toast.error("Tag saved, but bookmarks could not refresh", {
        action: {
          label: "Retry refresh",
          onClick: () => void refreshAfterChange(),
        },
      });
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();

    if (isSubmitting || isDeleting || blocked || (pending && !pending.to)) {
      return;
    }
    if (!value.trim()) {
      setError("Tag value cannot be empty");
      return;
    }

    const newValue = value.trim();
    const hasChanged = newValue !== tag.value;

    if (!hasChanged) {
      // No change, just close
      onClose();
      return;
    }

    setIsSubmitting(true);
    setError(null);
    setFailures([]);

    try {
      await changePrivate(newValue);
      if (privateOnly) {
        updateFilter(newValue);
        toast("Private tag updated");
        onClose();
        return;
      }
      const response = await writePublicTag(newValue);
      if (!response.ok) return await publicFailure(response, newValue);
      updateFilter(newValue);
      const data = await response.json();

      if (data.tag) onTagUpdated(data.tag);
      // The mutation is committed; a refresh failure must not invite a repeat write.
      void refreshAfterChange();
    } catch (err: any) {
      setError(err.message);
      setIsSubmitting(false);
    }
  }

  async function handleDelete() {
    setIsDeleting(true);
    setError(null);
    setFailures([]);

    try {
      let count = 0;
      if (!privateOnly) {
        const usage = await apiGet(`/api/tags/${rkey}/usage`);
        if (!usage.ok) throw Error("Failed to check tag usage");
        count = (await usage.json()).count || 0;
      }
      const scope = matches.length
        ? `${count} public and ${matches.length} private bookmarks`
        : `${count} public bookmarks`;
      if (
        !confirm(
          `Delete tag "${tag.value}"? This removes the tag from ${scope}. The bookmarks will stay in your library.`,
        )
      ) {
        setIsDeleting(false);
        return;
      }
      await changePrivate();
      if (privateOnly) {
        updateFilter();
        toast("Private tag deleted");
        onClose();
        return;
      }
      const deleteResponse = await writePublicTag();
      if (!deleteResponse.ok) return await publicFailure(deleteResponse);
      updateFilter();
      onTagDeleted(tag.uri);
      if (count > 0) void refreshAfterChange();
    } catch (err: any) {
      setError(err.message);
      setIsDeleting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50"
      onClick={isSubmitting || isDeleting ? undefined : onClose}
    >
      <div
        className="bg-white rounded-lg shadow-xl max-w-md w-full p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-xl font-bold text-gray-800 mb-4">Edit Tag</h2>

        {personal.enabled && (
          <p className="text-sm mb-3">
            {privateOnly
              ? "This tag is private."
              : "This tag is public. Its new name will be visible to everyone."}
            {" "}
            {matches.length > 0 &&
              `Changes apply to ${matches.length} private bookmark${
                matches.length === 1 ? "" : "s"
              }, including hidden matches.`}{" "}
            {blocked && "Private editing is unavailable."}
          </p>
        )}
        <form onSubmit={handleSubmit}>
          <div className="mb-4">
            <label
              htmlFor="tag-value"
              className="block text-sm font-medium text-gray-700 mb-2"
            >
              Tag Value
            </label>
            <input
              id="tag-value"
              type="text"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-coral"
              placeholder="Enter tag value"
              maxLength={64}
              disabled={isSubmitting || isDeleting || !!pending}
              autoFocus
            />
            <p className="text-xs text-gray-500 mt-1">
              {value.length}/64 characters
            </p>
          </div>

          <p role="status">{progress}</p>
          {error && (
            <div className="mb-4 bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded text-sm">
              <span role="alert">{error}</span>
              {pending && (
                <p>
                  Changes already saved will be kept. Retry to finish the
                  remaining bookmarks.
                </p>
              )}
              {failures.length > 0 && (
                <ul className="max-h-24 overflow-auto">
                  {[...personal.bookmarks, ...bookmarks].filter((row) =>
                    failedSet.has(row.uri)
                  ).map((row) => (
                    <li key={row.uri}>{row.title || row.subject}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex gap-2 justify-between">
            <Button
              type="button"
              variant="danger"
              size="sm"
              onClick={handleDelete}
              loading={isDeleting}
              disabled={blocked || isSubmitting || !!pending?.to}
            >
              {isDeleting
                ? "Deleting..."
                : pending && !pending.to
                ? "Retry delete"
                : "Delete"}
            </Button>

            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={isSubmitting || isDeleting ? undefined : onClose}
                disabled={isSubmitting || isDeleting}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={isSubmitting}
                disabled={blocked || isDeleting || !value.trim() ||
                  (!!pending && !pending.to)}
              >
                {isSubmitting
                  ? "Saving..."
                  : pending?.to
                  ? "Retry rename"
                  : "Save"}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
