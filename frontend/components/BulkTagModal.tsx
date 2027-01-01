/**
 * Modal for bulk tag operations (add or remove tags from selected bookmarks).
 */

import { useState } from "react";
import { TagInput } from "./TagInput.tsx";
import { Tag } from "./Tag.tsx";
import type { EnrichedBookmark, EnrichedTag } from "../../shared/types.ts";

interface BulkTagModalProps {
  mode: "add" | "remove";
  selectedBookmarks: EnrichedBookmark[];
  availableTags: EnrichedTag[];
  onSubmit: (tags: string[]) => void;
  onClose: () => void;
}

export function BulkTagModal({
  mode,
  selectedBookmarks,
  availableTags,
  onSubmit,
  onClose,
}: BulkTagModalProps) {
  const [selectedTags, setSelectedTags] = useState<string[]>([]);

  const privateCount =
    selectedBookmarks.filter((row) => row.visibility === "private").length;
  // For remove mode, only show tags that exist on ALL selected bookmarks
  const intersectionTags = mode === "remove"
    ? getIntersectionTags(selectedBookmarks)
    : [];

  function handleSubmit() {
    if (selectedTags.length === 0) return;
    onSubmit(selectedTags);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl shadow-xl w-full max-w-md mx-4 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-semibold text-gray-800 mb-1">
          {mode === "add" ? "Add Tags" : "Remove Tags"}
        </h3>
        <p className="text-sm text-gray-500 mb-4">
          {mode === "add"
            ? `Add tags to ${selectedBookmarks.length} selected bookmark${
              selectedBookmarks.length === 1 ? "" : "s"
            }`
            : `Remove tags from ${selectedBookmarks.length} selected bookmark${
              selectedBookmarks.length === 1 ? "" : "s"
            }`}
        </p>

        {privateCount > 0 && (
          <p className="text-sm mb-3">
            {privateCount === selectedBookmarks.length
              ? "Only private bookmarks will change."
              : `${
                selectedBookmarks.length - privateCount
              } public and ${privateCount} private bookmarks. Tags on public bookmarks are visible to everyone.`}
          </p>
        )}
        {mode === "add"
          ? (
            <TagInput
              tags={selectedTags}
              onTagsChange={setSelectedTags}
              availableTags={availableTags}
              remember={privateCount === 0}
              compact
            />
          )
          : (
            <div>
              {intersectionTags.length === 0
                ? (
                  <p className="text-sm text-gray-500 italic">
                    No tags are shared across all selected bookmarks.
                  </p>
                )
                : (
                  <div className="flex flex-wrap gap-2">
                    {intersectionTags.map((tag) => {
                      const isSelected = selectedTags.includes(tag);
                      return (
                        <Tag
                          key={tag}
                          variant={isSelected ? "destructive" : "outlined"}
                          removable={isSelected}
                          onClick={() => {
                            setSelectedTags((prev) =>
                              prev.includes(tag)
                                ? prev.filter((t) => t !== tag)
                                : [...prev, tag]
                            );
                          }}
                        >
                          {tag}
                        </Tag>
                      );
                    })}
                  </div>
                )}
            </div>
          )}

        <div className="flex justify-end gap-3 mt-6">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={selectedTags.length === 0}
            className={`px-4 py-2 text-sm text-white rounded-lg ${
              selectedTags.length === 0
                ? "bg-gray-300 cursor-not-allowed"
                : mode === "add"
                ? "coral-selected"
                : "bg-red-600 hover:bg-red-700"
            }`}
          >
            {mode === "add" ? "Add Tags" : "Remove Tags"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Get tags that appear on ALL selected bookmarks (case-insensitive). */
function getIntersectionTags(bookmarks: EnrichedBookmark[]): string[] {
  if (bookmarks.length === 0) return [];
  // Start with the first bookmark's tags
  let intersection = [...(bookmarks[0].tags || [])];
  for (let i = 1; i < bookmarks.length; i++) {
    const tagsLower = new Set(
      (bookmarks[i].tags || []).map((t) => t.toLowerCase()),
    );
    intersection = intersection.filter((t) => tagsLower.has(t.toLowerCase()));
  }
  return intersection.sort();
}
