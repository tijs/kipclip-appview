import { useApp } from "../context/AppContext.tsx";
import { normalizeUrlForMatching } from "../../shared/url-utils.ts";
import { useSaveVisibility, VisibilityField } from "./VisibilityField.tsx";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  CheckDuplicatesResponse,
  EnrichedBookmark,
} from "../../shared/types.ts";
import { DuplicateWarning } from "./DuplicateWarning.tsx";
import { TagInput } from "./TagInput.tsx";
import { DomainTagSuggestions } from "./DomainTagSuggestions.tsx";
import { Button } from "./Button.tsx";
import { BookmarkTitleInput } from "./BookmarkTitleInput.tsx";
import { buildLoginRedirectUrl } from "../../shared/login-redirect.ts";

export function Save() {
  const { personal, libraryTags, session, tags: availableTags } = useApp();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { privateSave, setPrivateSave, publicOverride } = useSaveVisibility();
  const [note, setNote] = useState("");
  const blocked = privateSave && (!personal.connected || personal.readOnly);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [tags, setTags] = useState<string[]>([]);

  const [duplicates, setDuplicates] = useState<EnrichedBookmark[] | null>(null);

  useEffect(() => {
    // Get URL from query params
    const params = new URLSearchParams(globalThis.location.search);
    const urlParam = params.get("url");
    if (urlParam) {
      setUrl(urlParam);
    }
  }, []);

  async function checkDuplicates(
    urlToCheck: string,
  ): Promise<EnrichedBookmark[]> {
    try {
      const response = await fetch("/api/bookmarks/check-duplicates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ url: urlToCheck }),
      });
      if (response.ok) {
        const data: CheckDuplicatesResponse = await response.json();
        return data.duplicates;
      }
    } catch {
      // Duplicate check is advisory — never block saving
    }
    return [];
  }

  async function saveBookmark() {
    setSaving(true);
    setError(null);

    try {
      if (privateSave) {
        await personal.mutate("create", {
          subject: url.trim(),
          title: title.trim(),
          tags,
          note: note.trim(),
        });
        setSaved(true);
        return;
      }
      const response = await fetch("/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          url: url.trim(),
          title: title.trim(),
          tags,
          ...publicOverride,
        }),
      });

      // If session expired, redirect to login with current page
      if (response.status === 401) {
        try {
          const errorData = await response.json();
          console.warn("Authentication error during save:", errorData);
        } catch {
          // Ignore JSON parse errors
        }

        const loginUrl = buildLoginRedirectUrl(
          globalThis.location.pathname,
          globalThis.location.search,
        );
        globalThis.location.href = loginUrl;
        return;
      }

      if (!response.ok) {
        const data = await response.json();
        console.error("Failed to save bookmark:", data);
        throw new Error(data.message || data.error || "Failed to add bookmark");
      }

      setSaved(true);
    } catch (err: any) {
      setError(err.message);
      setSaving(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!url.trim() || blocked) return;

    setSaving(true);
    setError(null);

    const matches = privateSave
      ? personal.bookmarks.filter((row) =>
        normalizeUrlForMatching(row.subject) ===
          normalizeUrlForMatching(url.trim())
      )
      : await checkDuplicates(url.trim());
    if (matches.length > 0) {
      setDuplicates(matches);
      setSaving(false);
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

  function handleClose() {
    globalThis.close();
  }

  if (!session) {
    const loginUrl = buildLoginRedirectUrl(
      globalThis.location.pathname,
      globalThis.location.search,
    );
    return (
      <div
        className="flex items-center justify-center min-h-screen p-4"
        style={{
          background: "linear-gradient(135deg, var(--cream) 0%, #e8f4f5 100%)",
        }}
      >
        <div className="bg-white rounded-lg max-w-md w-full p-8 shadow-lg text-center">
          <div className="mb-6">
            <img
              src="/static/images/kip-vignette.png"
              alt="Kip logo"
              className="w-16 h-16 mx-auto mb-4"
            />
            <h1 className="text-2xl font-bold text-gray-800 mb-2">
              Sign in required
            </h1>
            <p className="text-gray-600">
              Sign in to save bookmarks to kipclip
            </p>
          </div>

          <Button href={loginUrl} variant="primary" fullWidth>
            Sign in
          </Button>
        </div>
      </div>
    );
  }

  if (saved) {
    return (
      <div
        className="flex items-center justify-center min-h-screen p-4"
        style={{
          background: "linear-gradient(135deg, var(--cream) 0%, #e8f4f5 100%)",
        }}
      >
        <div className="bg-white rounded-lg max-w-md w-full p-8 shadow-lg text-center">
          <div className="mb-6">
            <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
              <svg
                className="w-8 h-8 text-green-600"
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
            </div>
            <h2 className="text-2xl font-bold text-gray-800 mb-2">
              Bookmark Saved!
            </h2>
            <p className="text-gray-600 mb-6">
              Your bookmark has been saved to kipclip
            </p>
          </div>

          <div className="space-y-3">
            <Button
              type="button"
              variant="secondary"
              onClick={handleClose}
              fullWidth
            >
              Close Window
            </Button>
            <Button href="/" variant="primary" fullWidth>
              View All Bookmarks
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex items-center justify-center min-h-screen p-4"
      style={{
        background: "linear-gradient(135deg, var(--cream) 0%, #e8f4f5 100%)",
      }}
    >
      <div className="bg-white rounded-lg max-w-md w-full p-6 shadow-lg">
        <div className="flex items-center justify-between mb-6">
          <div className="flex items-center gap-2">
            <img
              src="/static/images/kip-vignette.png"
              alt="Kip logo"
              className="w-8 h-8"
            />
            <h2 className="text-xl font-bold text-gray-800">Save Bookmark</h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="text-gray-400 hover:text-gray-600 text-2xl"
            disabled={saving}
          >
            ×
          </button>
        </div>

        <div className="mb-4 text-sm text-gray-600">
          Signed in as <span className="font-medium">@{session.handle}</span>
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
              loading={saving}
            />
          )
          : (
            <form onSubmit={handleSave} className="space-y-4">
              <VisibilityField
                privateSave={privateSave}
                change={setPrivateSave}
                disabled={saving}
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
                  disabled={saving}
                  autoFocus
                  required
                />
              </div>

              <BookmarkTitleInput
                privateSave={privateSave}
                value={title}
                onChange={setTitle}
                disabled={saving}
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
                  disabled={saving}
                  compact
                />
                {!privateSave && (
                  <DomainTagSuggestions
                    url={url}
                    selected={tags}
                    available={availableTags}
                    onChange={setTags}
                    disabled={saving}
                  />
                )}
                {privateSave && (
                  <label className="block mt-3 text-sm">
                    Note (optional)<textarea
                      className="block w-full border rounded-lg p-2 mt-1"
                      value={note}
                      maxLength={10000}
                      disabled={saving}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </label>
                )}
                <p className="text-xs text-gray-500 mt-1.5">
                  Press{" "}
                  <kbd className="px-1.5 py-0.5 bg-gray-100 rounded font-mono">
                    Enter
                  </kbd>{" "}
                  to add a new tag
                </p>
              </div>

              <Button
                type="submit"
                variant="primary"
                loading={saving}
                disabled={!url.trim() || blocked}
                fullWidth
              >
                {saving
                  ? "Saving..."
                  : privateSave
                  ? "Save privately"
                  : "Save Bookmark"}
              </Button>
            </form>
          )}
      </div>
    </div>
  );
}
