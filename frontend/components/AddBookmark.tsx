import { useSaveVisibility, VisibilityField } from "./VisibilityField.tsx";
import { useState } from "react";
import type { FormEvent } from "react";
import type { EnrichedBookmark, EnrichedTag } from "../../shared/types.ts";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import { useApp } from "../context/AppContext.tsx";
import { apiPost } from "../utils/api.ts";
import { DuplicateWarning } from "./DuplicateWarning.tsx";
import { TagInput } from "./TagInput.tsx";
import { DomainTagSuggestions } from "./DomainTagSuggestions.tsx";
import { Button } from "./Button.tsx";
import { BookmarkTitleInput } from "./BookmarkTitleInput.tsx";

interface AddBookmarkProps {
  onClose: () => void;
  onBookmarkAdded: (bookmark: EnrichedBookmark) => void;
  availableTags: EnrichedTag[];
  onTagsChanged?: () => void;
}

export function AddBookmark({
  onClose,
  onBookmarkAdded,
  availableTags,
  onTagsChanged,
}: AddBookmarkProps) {
  const { bookmarks, personal, libraryTags } = useApp();
  const { privateSave, setPrivateSave, publicOverride } = useSaveVisibility();
  const [note, setNote] = useState("");
  const blocked = privateSave && (!personal.connected || personal.readOnly);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicates, setDuplicates] = useState<EnrichedBookmark[] | null>(null);

  function findDuplicates(inputUrl: string): EnrichedBookmark[] {
    const inputBase = normalizeUrlForMatching(inputUrl);
    if (!inputBase) return [];
    return (privateSave ? personal.bookmarks : bookmarks).filter((b) =>
      normalizeUrlForMatching(b.subject) === inputBase
    );
  }

  async function saveBookmark() {
    setLoading(true);
    setError(null);

    try {
      if (privateSave) {
        await personal.mutate("create", {
          subject: url.trim(),
          title: title.trim(),
          tags,
          note: note.trim(),
        });
        if (personal.filter === "public") personal.setFilter("all");
        onClose();
        return;
      }
      const response = await apiPost("/api/bookmarks", {
        ...publicOverride,
        url: url.trim(),
        title: title.trim(),
        tags,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || "Failed to add bookmark");
      }

      const data = await response.json();
      if (tags.length > 0 && onTagsChanged) {
        onTagsChanged();
      }
      onBookmarkAdded(data.bookmark);
    } catch (err: any) {
      setError(err.message);
      setLoading(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!url.trim() || blocked) return;

    const matches = findDuplicates(url.trim());
    if (matches.length > 0) {
      setDuplicates(matches);
      return;
    }

    await saveBookmark();
  }

  function handleCancelDuplicate() {
    setDuplicates(null);
  }

  async function handleSaveAnyway() {
    await saveBookmark();
  }

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
      <div className="bg-white rounded-lg max-w-md w-full max-h-full overflow-y-auto p-6 fade-in">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-xl font-bold text-gray-800">Add Bookmark</h3>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 text-2xl"
            disabled={loading}
          >
            ×
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mb-4 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm"
          >
            {error}
          </div>
        )}

        {duplicates
          ? (
            <DuplicateWarning
              duplicates={duplicates}
              onCancel={handleCancelDuplicate}
              onContinue={handleSaveAnyway}
              loading={loading}
            />
          )
          : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <VisibilityField
                privateSave={privateSave}
                change={setPrivateSave}
                disabled={loading}
              />
              <div>
                <label
                  htmlFor="url"
                  className="block text-sm font-medium text-gray-700 mb-2"
                >
                  URL
                </label>
                <input
                  type="url"
                  id="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com"
                  className="w-full px-4 py-3 rounded-lg border border-gray-300 focus:ring-2 focus:ring-coral focus:border-transparent outline-none transition"
                  disabled={loading}
                  autoFocus
                  required
                />
              </div>

              <BookmarkTitleInput
                privateSave={privateSave}
                value={title}
                onChange={setTitle}
                disabled={loading}
              />

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Tags (optional)
                </label>
                <TagInput
                  remember={!privateSave}
                  tags={tags}
                  onTagsChange={setTags}
                  availableTags={privateSave ? libraryTags : availableTags}
                  disabled={loading}
                  compact
                />
                {!privateSave && (
                  <DomainTagSuggestions
                    url={url}
                    selected={tags}
                    available={availableTags}
                    onChange={setTags}
                    disabled={loading}
                  />
                )}
                {privateSave && (
                  <label className="block mt-3 text-sm">
                    Note (optional)<textarea
                      className="block w-full border rounded-lg p-2 mt-1"
                      value={note}
                      maxLength={10000}
                      disabled={loading}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </label>
                )}
              </div>

              <div className="flex gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={onClose}
                  disabled={loading}
                  fullWidth
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  loading={loading}
                  disabled={!url.trim() || blocked}
                  fullWidth
                >
                  {loading
                    ? "Adding..."
                    : privateSave
                    ? "Save privately"
                    : "Add Bookmark"}
                </Button>
              </div>
            </form>
          )}
      </div>
    </div>
  );
}
