import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AddTag } from "./AddTag.tsx";
import { EditTag } from "./EditTag.tsx";
import { useApp } from "../context/AppContext.tsx";
import { useDateFormat } from "../hooks/useDateFormat.ts";
import { encodeTagsForUrl } from "../../shared/utils.ts";
import { Button } from "./Button.tsx";

export function TagSidebar() {
  const {
    libraryTags: tags,
    tags: publicTags,
    selectedTags,
    toggleTag,
    clearFilters,
    loadTags: loadTagsFromContext,
    addTag,
    updateTag,
    deleteTag,
    recentTags,
    session,
  } = useApp();
  const formatDate = useDateFormat();

  // Data is pre-loaded by App.tsx via loadInitialData(), so no initial loading state
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingTag, setEditingTag] = useState<any>(null);
  useEffect(() => {
    setEditingTag(null);
    setShowAddModal(false);
  }, [session?.did]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // null collapses the field, while an empty string shows all tags.
  const [searchQuery, setSearchQuery] = useState<string | null>(null);
  const searchTrigger = useRef<HTMLButtonElement | null>(null);
  const searchOpen = searchQuery !== null && tags.length > 0;
  const searchLabel = searchOpen ? "Close tag search" : "Search tags";

  const trimmedQuery = (searchQuery ?? "").trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const filteredTags = useMemo(() => {
    if (!isSearching) return tags;
    return tags.filter((t) => t.value.toLowerCase().includes(trimmedQuery));
  }, [tags, trimmedQuery, isSearching]);

  // Resolve recent tag strings to live EnrichedTag objects, dropping any
  // entries whose tag was deleted from the user's library.
  const recentTagObjects = useMemo(() => {
    if (isSearching || recentTags.length === 0) return [];
    const byLower = new Map(tags.map((t) => [t.value.toLowerCase(), t]));
    const resolved: typeof tags = [];
    for (const v of recentTags) {
      const match = byLower.get(v.toLowerCase());
      if (match) resolved.push(match);
    }
    return resolved;
  }, [tags, recentTags, isSearching]);

  // Tags shown in the alphabetical list, excluding those already surfaced in
  // the Recent zone — avoids visual duplicates and (on mobile, where Recent
  // and the rest share a single <ul>) duplicate React keys.
  const restTags = useMemo(() => {
    if (recentTagObjects.length === 0) return filteredTags;
    const recentUris = new Set(recentTagObjects.map((t) => t.uri));
    return filteredTags.filter((t) => !recentUris.has(t.uri));
  }, [filteredTags, recentTagObjects]);

  // Manual refresh (for retry button)
  async function loadTags() {
    setRefreshing(true);
    setError(null);
    try {
      await loadTagsFromContext();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setRefreshing(false);
    }
  }

  function handleTagAdded(tag: any) {
    addTag(tag);
    setShowAddModal(false);
    toast("Tag created");
  }

  function handleTagUpdated(updatedTag: any) {
    updateTag(updatedTag);
    setEditingTag(null);
    toast("Tag updated");
  }

  function handleTagDeleted(tagUri: string) {
    deleteTag(tagUri);
    setEditingTag(null);
    toast("Tag deleted");
  }

  const canShare = [...selectedTags].every((name) =>
    publicTags.some((t) => t.value.toLowerCase() === name)
  );
  function handleShareFiltered() {
    if (!session || !canShare || selectedTags.size === 0) return;

    // Look up original-case tag values for the share URL
    const originalCaseTags = tags
      .filter((t) => selectedTags.has(t.value.toLowerCase()))
      .map((t) => t.value);
    const encodedTags = encodeTagsForUrl(originalCaseTags);
    globalThis.location.href = `/share/${session.did}/${encodedTags}`;
  }

  function closeSearch() {
    setSearchQuery(null);
    searchTrigger.current?.focus();
  }

  const searchToggle = tags.length > 0 && (
    <button
      type="button"
      aria-label={searchLabel}
      title={searchLabel}
      aria-expanded={searchOpen}
      className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-800 md:h-8 md:w-8"
      onClick={(event) => {
        searchTrigger.current = event.currentTarget;
        if (searchOpen) closeSearch();
        else setSearchQuery("");
      }}
    >
      <svg
        aria-hidden="true"
        className="w-5 h-5"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        viewBox="0 0 24 24"
      >
        <path
          d={searchOpen
            ? "M6 6l12 12M6 18L18 6"
            : "M21 21l-5-5M18 10.5a7.5 7.5 0 11-15 0 7.5 7.5 0 0115 0z"}
        />
      </svg>
    </button>
  );

  const searchField = searchOpen && (
    <input
      type="search"
      autoFocus
      value={searchQuery}
      onChange={(event) => setSearchQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          closeSearch();
        }
      }}
      placeholder="Search tags"
      aria-label="Search tags"
      className="w-full min-w-0 bg-transparent border-0 border-b border-gray-300 focus:border-coral outline-none py-1.5 text-base md:text-sm placeholder-gray-400"
    />
  );

  // Shared tag item renderer
  function renderTag(tag: any) {
    const isSelected = selectedTags.has(tag.value.toLowerCase());
    return (
      <li
        key={tag.uri}
        className={`group flex items-center justify-between gap-2 px-3 py-2 rounded-lg transition text-sm whitespace-nowrap flex-shrink-0 md:min-w-0 cursor-pointer ${
          isSelected ? "coral-selected" : "text-gray-700 hover:bg-gray-100"
        }`}
        title={`Created ${formatDate(tag.createdAt)}`}
        onClick={() => {
          toggleTag(tag.value);
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          {isSelected && (
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M5 13l4 4L19 7"
              />
            </svg>
          )}
          <span className="md:truncate">{tag.value}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setEditingTag(tag);
            }}
            className={`md:opacity-0 group-hover:opacity-100 focus:opacity-100 transition p-1 rounded flex-shrink-0 ${
              isSelected ? "hover:bg-gray-200/30" : "hover:bg-gray-200"
            }`}
            aria-label={`Edit tag ${tag.value}`}
            title="Edit tag"
          >
            <svg
              className={`w-4 h-4 ${
                isSelected ? "text-white" : "text-gray-600"
              }`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"
              />
            </svg>
          </button>
          {!tag.uri.startsWith("private-tag:") && (
            <button
              type="button"
              draggable="true"
              onClick={(e) => {
                e.stopPropagation();
              }}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer.effectAllowed = "copy";
                e.dataTransfer.setData("text/plain", tag.value);
                const listItem = (e.target as HTMLElement).closest("li");
                if (listItem) {
                  // Set the drag image to the entire tag card
                  e.dataTransfer.setDragImage(listItem, 20, 20);
                  listItem.style.opacity = "0.5";
                }
              }}
              onDragEnd={(e) => {
                e.stopPropagation();
                const listItem = (e.target as HTMLElement).closest("li");
                if (listItem) {
                  listItem.style.opacity = "1";
                }
              }}
              className={`opacity-0 group-hover:opacity-100 transition p-1 rounded cursor-grab active:cursor-grabbing flex-shrink-0 ${
                isSelected ? "hover:bg-gray-200/30" : "hover:bg-gray-200"
              }`}
              title="Drag to bookmark to tag it"
            >
              <svg
                className={`w-4 h-4 ${
                  isSelected ? "text-white" : "text-gray-600"
                }`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M4 8h16M4 16h16"
                />
              </svg>
            </button>
          )}
        </div>
      </li>
    );
  }

  return (
    <>
      {/* Mobile: Horizontal sticky bar */}
      <div
        style={{ backgroundColor: "var(--sidebar-bg)" }}
        className="md:hidden w-full sticky top-0 z-10 border-b border-gray-200"
      >
        <div className="flex flex-wrap items-center pl-3 py-2">
          <div className="flex items-center flex-shrink-0">
            <h2 className="text-sm font-bold text-gray-800">
              Tags
              <span className="font-normal text-gray-500 ml-1">
                ({tags.length})
              </span>
            </h2>
            {searchToggle}
          </div>
          {searchOpen && (
            <div className="min-w-0 flex-1 pr-3">{searchField}</div>
          )}
          <div
            className={`flex items-center gap-2 overflow-x-auto tag-scroll-fade pr-8 ${
              searchOpen ? "w-full" : "min-w-0 flex-1"
            }`}
          >
            {error
              ? (
                <div className="flex-1 text-xs text-red-600 flex-shrink-0">
                  {error}
                </div>
              )
              : tags.length === 0
              ? (
                <div className="flex-1 text-xs text-gray-500 flex-shrink-0">
                  No tags yet
                </div>
              )
              : isSearching && filteredTags.length === 0
              ? (
                <div className="flex-1 text-xs text-gray-500 flex-shrink-0">
                  No matches
                </div>
              )
              : (
                <ul className="flex gap-2 flex-shrink-0 items-center">
                  {!isSearching && recentTagObjects.map(renderTag)}
                  {!isSearching && recentTagObjects.length > 0 &&
                    restTags.length > 0 && (
                    <li
                      aria-hidden="true"
                      className="border-l border-gray-300 h-6 mx-1 flex-shrink-0"
                    />
                  )}
                  {restTags.map(renderTag)}
                </ul>
              )}
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="flex-shrink-0 ml-auto p-1.5 hover:bg-gray-100 rounded-lg transition text-gray-600 min-w-[44px] min-h-[44px] flex items-center justify-center"
              title="Create tag"
            >
              <svg
                className="w-5 h-5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 4v16m8-8H4"
                />
              </svg>
            </button>
          </div>
        </div>
        {/* Action row: appears when tags are selected */}
        {selectedTags.size > 0 && (
          <div className="flex items-center gap-2 px-3 py-2 border-t border-gray-100">
            <span className="text-xs text-gray-500 flex-shrink-0">
              {selectedTags.size} {selectedTags.size === 1 ? "tag" : "tags"}
              {" "}
              selected
            </span>
            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={clearFilters}
                className="px-3 py-1.5 text-xs bg-gray-200 hover:bg-gray-300 rounded-lg transition text-gray-700 font-medium"
                title="Clear all filters"
              >
                Clear
              </button>
              <button
                type="button"
                disabled={!canShare}
                onClick={handleShareFiltered}
                className="px-3 py-1.5 text-xs rounded-lg transition text-white font-medium flex items-center gap-1.5"
                style={{ backgroundColor: "var(--coral)" }}
                title="Open the shareable collection page"
              >
                <svg
                  className="w-3.5 h-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"
                  />
                </svg>
                Share collection
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Desktop: Vertical sidebar */}
      <aside
        style={{ backgroundColor: "var(--sidebar-bg)" }}
        className="hidden md:flex md:flex-col w-64 border-r border-gray-200 px-4 pt-8 pb-4"
      >
        <div className="mb-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-2xl font-bold text-gray-800">
              Tags
              <span className="text-sm font-normal text-gray-500 ml-3">
                {tags.length} {tags.length === 1 ? "tag" : "tags"}
              </span>
            </h2>
            {searchToggle}
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => setShowAddModal(true)}
            fullWidth
          >
            + Create Tag
          </Button>
        </div>

        {selectedTags.size > 0 && (
          <div className="mb-4 space-y-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={clearFilters}
              title="Clear all filters"
              fullWidth
            >
              Clear filters ({selectedTags.size})
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!canShare}
              onClick={handleShareFiltered}
              title="Open the shareable collection page"
              fullWidth
              leadingIcon={
                <svg
                  className="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"
                  />
                </svg>
              }
            >
              Share collection
            </Button>
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded text-xs mb-4">
            {error}
            <button
              type="button"
              onClick={() => loadTags()}
              disabled={refreshing}
              className="block mt-2 underline disabled:opacity-50"
            >
              {refreshing ? "Loading..." : "Try Again"}
            </button>
          </div>
        )}

        {searchOpen && <div className="mb-3">{searchField}</div>}

        <div className="flex-1 overflow-y-auto overflow-x-hidden">
          {tags.length === 0
            ? (
              <div className="text-center py-10 text-gray-500 text-sm">
                <p className="mb-2">No tags yet</p>
                <p className="text-xs">Create your first tag to get started</p>
              </div>
            )
            : isSearching && filteredTags.length === 0
            ? (
              <div className="text-center py-6 text-gray-500 text-xs">
                No tags match "{searchQuery?.trim()}"
              </div>
            )
            : (
              <>
                {recentTagObjects.length > 0 && (
                  <section className="mb-2">
                    <h3 className="text-[10px] font-semibold uppercase tracking-wider text-gray-400 px-3 mt-1 mb-2">
                      Recent
                    </h3>
                    <ul className="space-y-1">
                      {recentTagObjects.map(renderTag)}
                    </ul>
                  </section>
                )}
                {recentTagObjects.length > 0 && restTags.length > 0 && (
                  <div className="border-t border-gray-200 mx-3 my-3" />
                )}
                <ul className="space-y-1">{restTags.map(renderTag)}</ul>
              </>
            )}
        </div>
      </aside>

      {showAddModal && (
        <AddTag
          onClose={() => setShowAddModal(false)}
          onTagAdded={handleTagAdded}
        />
      )}

      {editingTag && (
        <EditTag
          tag={editingTag}
          onClose={() => setEditingTag(null)}
          onTagUpdated={handleTagUpdated}
          onTagDeleted={handleTagDeleted}
        />
      )}
    </>
  );
}
