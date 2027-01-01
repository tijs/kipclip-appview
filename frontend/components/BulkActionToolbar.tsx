/**
 * Floating toolbar for bulk bookmark operations.
 * Appears at the bottom of the viewport when bookmarks are selected.
 */

import { useApp } from "../context/AppContext.tsx";
import type { PrivateBulkChange } from "../../shared/private-bookmarks.ts";
import { useMemo, useState } from "react";
import { BulkTagModal } from "./BulkTagModal.tsx";
import { apiPost } from "../utils/api.ts";
import type {
  BulkOperationResponse,
  EnrichedBookmark,
  EnrichedTag,
} from "../../shared/types.ts";

interface BulkActionToolbarProps {
  selectedCount: number;
  totalCount: number;
  selectedUris: Set<string>;
  bookmarks: EnrichedBookmark[];
  availableTags: EnrichedTag[];
  onSelectAll: () => void;
  onDeselectAll: () => void;
  onComplete: (
    deletedUris: string[],
    updatedBookmarks: EnrichedBookmark[],
  ) => void;
  onPartialFailure: (
    deletedUris: string[],
    updatedBookmarks: EnrichedBookmark[],
    failedUris: string[],
  ) => void;
}

export function BulkActionToolbar({
  selectedCount,
  totalCount,
  selectedUris,
  bookmarks,
  availableTags,
  onSelectAll,
  onDeselectAll,
  onComplete,
  onPartialFailure,
}: BulkActionToolbarProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tagModal, setTagModal] = useState<"add" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { personal, libraryTags } = useApp();
  const [progress, setProgress] = useState(0);
  const [retry, setRetry] = useState<
    | {
      change: Exclude<PrivateBulkChange, { action: "rename" }>;
      uris: string[];
    }
    | null
  >(null);
  const { selectedBookmarks, privateUris, publicUris } = useMemo(() => {
    const selectedBookmarks = bookmarks.filter((b) => selectedUris.has(b.uri));
    const privateUris = selectedBookmarks.filter((b) =>
      b.visibility === "private"
    ).map((b) => b.uri);
    const publicUris = selectedBookmarks.filter((b) =>
      b.visibility !== "private"
    )
      .map((b) => b.uri);
    return { selectedBookmarks, privateUris, publicUris };
  }, [bookmarks, selectedUris]);
  const missing = selectedBookmarks.length !== selectedCount;
  const blocked = missing || (privateUris.length > 0 &&
    (!personal.connected || personal.readOnly));
  const canRetry = retry && retry.uris.length === selectedCount &&
    retry.uris.every((uri) => selectedUris.has(uri));
  const allSelected = selectedCount === totalCount;

  async function run(change: Exclude<PrivateBulkChange, { action: "rename" }>) {
    if (blocked || isLoading) {
      return;
    }
    setIsLoading(true);
    setError(null);
    setProgress(0);
    setConfirmDelete(false);
    setTagModal(null);
    const deleted: string[] = [];
    const updated: EnrichedBookmark[] = [];
    const failed = new Set(selectedUris);
    try {
      if (publicUris.length) {
        const response = await apiPost("/api/bookmarks/bulk", {
          ...change,
          uris: publicUris,
        });
        const data: BulkOperationResponse = await response.json();
        if (response.ok) {
          const allowed = new Set(publicUris);
          for (const uri of data.deletedUris ?? []) {
            if (allowed.has(uri)) {
              deleted.push(uri);
              failed.delete(uri);
            }
          }
          for (const row of data.bookmarks ?? []) {
            if (allowed.has(row.uri)) {
              updated.push(row);
              failed.delete(row.uri);
            }
          }
        }
        setProgress(publicUris.length);
      }
      if (privateUris.length) {
        const missed = new Set(
          await personal.bulk(
            privateUris,
            change,
            (n) => setProgress(publicUris.length + n),
          ),
        );
        for (const uri of privateUris) if (!missed.has(uri)) failed.delete(uri);
      }
    } catch {
      // Unconfirmed operations stay selected. Never send them to the other store.
    } finally {
      setIsLoading(false);
      if (failed.size) {
        setError(
          `${
            selectedCount - failed.size
          } completed, ${failed.size} unconfirmed. Check the selected bookmarks before retrying.`,
        );
        setRetry({ change, uris: [...failed] });
        onPartialFailure(deleted, updated, [...failed]);
      } else {
        onComplete(deleted, updated);
      }
    }
  }

  return (
    <>
      <div
        className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 bg-white rounded-xl shadow-lg border border-gray-200 px-4 py-3 flex items-center gap-2 sm:gap-3 flex-wrap max-w-[calc(100vw-2rem)] animate-slide-up"
        role="toolbar"
        aria-label="Bulk actions"
      >
        {/* Selection count */}
        <span
          className="text-sm font-medium text-gray-700 whitespace-nowrap"
          aria-live="polite"
        >
          {isLoading
            ? `${progress} of ${selectedCount}`
            : privateUris.length
            ? `${publicUris.length} public, ${privateUris.length} private`
            : `${selectedCount} selected`}
        </span>

        <div className="w-px h-6 bg-gray-200 hidden sm:block" />

        {/* Select all / Deselect all */}
        <button
          type="button"
          onClick={allSelected || missing ? onDeselectAll : onSelectAll}
          className="text-sm whitespace-nowrap"
          style={{ color: "var(--coral)" }}
          disabled={isLoading}
        >
          {allSelected || missing ? "Deselect All" : "Select All"}
        </button>

        <div className="w-px h-6 bg-gray-200 hidden sm:block" />

        {/* Action buttons */}
        <button
          type="button"
          onClick={() => setTagModal("add")}
          className="text-sm text-gray-700 hover:text-gray-900 whitespace-nowrap"
          disabled={isLoading || blocked}
        >
          Add Tag
        </button>
        <button
          type="button"
          onClick={() => setTagModal("remove")}
          className="text-sm text-gray-700 hover:text-gray-900 whitespace-nowrap"
          disabled={isLoading || blocked}
        >
          Remove Tag
        </button>

        {confirmDelete
          ? (
            <div className="flex items-center gap-2">
              <span className="text-sm text-red-600 whitespace-nowrap">
                Delete {selectedCount}?
              </span>
              <button
                type="button"
                onClick={() => run({ action: "delete" })}
                className="px-2 py-1 text-xs text-white bg-red-600 rounded hover:bg-red-700"
                disabled={isLoading || blocked}
              >
                {isLoading ? "..." : "Yes"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="px-2 py-1 text-xs text-gray-600 bg-gray-100 rounded hover:bg-gray-200"
                disabled={isLoading || blocked}
              >
                No
              </button>
            </div>
          )
          : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="text-sm text-red-600 hover:text-red-800 whitespace-nowrap"
              disabled={isLoading || blocked}
            >
              Delete
            </button>
          )}

        {isLoading && (
          <div
            className="spinner w-4 h-4"
            style={{
              borderColor: "var(--coral) transparent transparent transparent",
            }}
          />
        )}

        {blocked && (
          <span role="alert">
            {missing
              ? "Some bookmarks are no longer available. Select again."
              : "Private bookmarks are read-only. Deselect them to continue."}
          </span>
        )}
        {canRetry && error && (
          <>
            <div className="w-px h-6 bg-gray-200 hidden sm:block" />
            <div role="alert" className="text-sm text-red-600">
              {error}
              <ul className="max-h-24 overflow-auto">
                {selectedBookmarks.map((row) => (
                  <li key={row.uri}>
                    {row.visibility === "private" ? "Private" : "Public"} ·{" "}
                    {row.title || row.subject}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="underline"
                disabled={isLoading || blocked}
                onClick={() => run(retry.change)}
              >
                Retry failed
              </button>
            </div>
          </>
        )}
      </div>

      {/* Tag modals */}
      {tagModal && (
        <BulkTagModal
          mode={tagModal}
          selectedBookmarks={selectedBookmarks}
          availableTags={publicUris.length ? availableTags : libraryTags}
          onSubmit={(tags) =>
            run({
              action: tagModal === "add" ? "add-tags" : "remove-tags",
              tags,
            })}
          onClose={() => setTagModal(null)}
        />
      )}
    </>
  );
}
