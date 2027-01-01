import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useApp } from "../context/AppContext.tsx";
import {
  DATE_FORMATS,
  type DateFormatOption,
} from "../../shared/date-format.ts";
import { apiGet, apiPost } from "../utils/api.ts";
import { ExportBookmarks } from "./ExportBookmarks.tsx";
import { ImportBookmarks } from "./ImportBookmarks.tsx";
import { PageShell } from "./PageShell.tsx";
import { SettingsSupporter } from "./SettingsSupporter.tsx";
import { DomainTagSettings } from "./DomainTagSettings.tsx";
import { PrivateBookmarks } from "./PrivateBookmarks.tsx";
import { ComailSettings } from "./ComailSettings.tsx";
import { LearningDataSettings } from "./LearningDataSettings.tsx";
import type { MergeTagDuplicatesResponse } from "../../shared/types.ts";

type SettingsTab = "general" | "import" | "supporter" | "lab";

function tabFromHash(hash: string | undefined): SettingsTab {
  if (hash === "#import") return "import";
  if (hash === "#supporter") return "supporter";
  if (hash === "#lab") return "lab";
  return "general";
}

export function Settings() {
  const { session, settings, preferences, updateSettings, updatePreferences } =
    useApp();
  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    tabFromHash(globalThis.location?.hash)
  );
  const [hasData, setHasData] = useState(false);
  const [labEnabled, setLabEnabled] = useState(false);
  const [readingListTag, setReadingListTag] = useState(
    preferences.readingListTag,
  );
  const [instapaperEnabled, setInstapaperEnabled] = useState(
    settings.instapaperEnabled,
  );
  const [instapaperUsername, setInstapaperUsername] = useState(
    settings.instapaperUsername || "",
  );
  const [instapaperPassword, setInstapaperPassword] = useState("");
  const [dateFormat, setDateFormatState] = useState<DateFormatOption>(
    preferences.dateFormat as DateFormatOption,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeResult, setMergeResult] = useState<
    MergeTagDuplicatesResponse | null
  >(null);
  const [mergeError, setMergeError] = useState<string | null>(null);

  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [savingPreferences, setSavingPreferences] = useState(false);
  const preferenceSaveId = useRef(0);
  const lastPreferenceUpdate = useRef<Parameters<typeof updatePreferences>[0]>(
    {},
  );
  async function savePreferences(
    updates: Parameters<typeof updatePreferences>[0],
  ) {
    const id = ++preferenceSaveId.current;
    lastPreferenceUpdate.current = updates;
    setPreferenceError(null);
    setSavingPreferences(true);
    try {
      await updatePreferences(updates);
    } catch (error) {
      if (id === preferenceSaveId.current) {
        setPreferenceError(
          error instanceof Error ? error.message : "Preferences were not saved",
        );
      }
    } finally {
      if (id === preferenceSaveId.current) setSavingPreferences(false);
    }
  }

  // Sync local state when settings/preferences from context change
  useEffect(() => {
    setReadingListTag(preferences.readingListTag);
    setDateFormatState(preferences.dateFormat as DateFormatOption);
    setInstapaperEnabled(settings.instapaperEnabled);
    setInstapaperUsername(settings.instapaperUsername || "");
  }, [
    preferences.readingListTag,
    preferences.dateFormat,
    settings.instapaperEnabled,
    settings.instapaperUsername,
  ]);

  // The tab is universal. Only enrolled accounts can start experiments.
  useEffect(() => {
    let cancelled = false;
    apiGet("/api/comail/status")
      .then((response) => response.ok ? response.json() : null)
      .then((body) => {
        if (cancelled) return;
        setHasData(body?.hasData === true);
        setLabEnabled(body?.enabled === true);
      })
      .catch(() => {
        // Leave the lab hidden when the flag cannot be determined.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Update URL hash when tab changes
  useEffect(() => {
    const hash = activeTab === "general" ? "" : `#${activeTab}`;
    if (globalThis.location.hash !== hash) {
      globalThis.history.replaceState(null, "", `/settings${hash}`);
    }
  }, [activeTab]);

  async function handleMergeDuplicates() {
    setMerging(true);
    setMergeResult(null);
    setMergeError(null);
    try {
      const res = await apiPost("/api/tags/merge-duplicates");
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to merge duplicates");
      }
      const result: MergeTagDuplicatesResponse = await res.json();
      setMergeResult(result);
    } catch (err: any) {
      setMergeError(err.message || "Failed to merge duplicates");
    } finally {
      setMerging(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(false);
    setSaving(true);

    try {
      const updates: any = {
        instapaperEnabled,
      };

      // Only send credentials if Instapaper is enabled
      if (instapaperEnabled) {
        // Always include username if enabled
        updates.instapaperUsername = instapaperUsername.trim();

        // Only include password if changed (not empty)
        if (instapaperPassword.trim().length > 0) {
          updates.instapaperPassword = instapaperPassword;
        }
      }

      await updateSettings(updates);
      setSuccess(true);
      setInstapaperPassword(""); // Clear password field after save
      setTimeout(() => setSuccess(false), 3000);
    } catch (err: any) {
      setError(err.message || "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  const hasChanges = instapaperEnabled !== settings.instapaperEnabled ||
    (instapaperEnabled &&
      instapaperUsername.trim() !== (settings.instapaperUsername || "")) ||
    instapaperPassword.trim().length > 0;

  const tabs: { id: SettingsTab; label: string }[] = [
    { id: "general", label: "General" },
    { id: "lab", label: "Test Lab" },
    { id: "supporter", label: "Supporter" },
    { id: "import", label: "Import & Export" },
  ];

  return (
    <PageShell>
      {/* Tab bar */}
      <div className="border-b border-gray-200">
        <nav
          className="flex flex-wrap gap-x-6 gap-y-2"
          aria-label="Settings tabs"
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`pb-3 text-sm font-medium border-b-2 transition-colors ${
                activeTab === tab.id
                  ? "border-coral text-coral"
                  : "border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300"
              }`}
              style={activeTab === tab.id
                ? { borderBottomColor: "var(--coral)", color: "var(--coral)" }
                : {}}
            >
              <span className="inline-flex items-center gap-1.5">
                {tab.id === "lab" && (
                  <svg
                    aria-hidden="true"
                    className="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.8}
                      d="M9 3h6M10 3v6l-5.2 8.3A2.2 2.2 0 0 0 6.7 21h10.6a2.2 2.2 0 0 0 1.9-3.7L14 9V3M7.5 15h9"
                    />
                  </svg>
                )}
                {tab.label}
              </span>
            </button>
          ))}
        </nav>
      </div>

      {/* Tab content */}
      {activeTab === "general" && (
        <>
          <section>
            <h2 className="text-3xl font-bold text-gray-800 mb-3">
              Settings
            </h2>
            <p className="text-gray-700 text-lg">
              Customize how kipclip works for you.
            </p>
          </section>

          {savingPreferences && <p role="status">Saving preferences...</p>}
          {preferenceError && (
            <div role="alert" className="p-4 rounded-lg bg-red-50 text-red-800">
              {preferenceError}
              <button
                type="button"
                className="ml-2 underline"
                onClick={() =>
                  void savePreferences(lastPreferenceUpdate.current)}
              >
                Retry save
              </button>
            </div>
          )}

          {/* Date Format — instant apply, no save button needed */}
          <section className="bg-white rounded-lg shadow-md p-6 space-y-4">
            <div>
              <h3 className="text-xl font-bold text-gray-800 mb-1">
                Date Format
              </h3>
              <p className="text-gray-600 text-sm mb-4">
                Choose how dates are displayed throughout the app.
              </p>
              <div className="flex flex-wrap gap-2">
                {DATE_FORMATS.map((fmt) => {
                  const isActive = fmt.id === dateFormat;
                  return (
                    <button
                      key={fmt.id}
                      type="button"
                      onClick={() => {
                        setDateFormatState(fmt.id);
                        void savePreferences({ dateFormat: fmt.id });
                      }}
                      className={`px-4 py-2.5 rounded-lg text-sm font-medium transition border ${
                        isActive
                          ? "border-gray-800 bg-gray-800 text-white"
                          : "border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                      }`}
                    >
                      <span className="block">{fmt.label}</span>
                      <span
                        className={`block text-xs mt-0.5 ${
                          isActive ? "text-gray-300" : "text-gray-400"
                        }`}
                      >
                        {fmt.format(new Date())}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          <DomainTagSettings />

          {/* Reading List Tag — instant apply, no save button needed */}
          <section className="bg-white rounded-lg shadow-md p-6 space-y-4">
            <div>
              <h3 className="text-xl font-bold text-gray-800 mb-1">
                Reading List
              </h3>
              <p className="text-gray-600 text-sm mb-4">
                Your Reading List shows bookmarks with a specific tag. Use it to
                track articles you want to read later.
              </p>

              <div className="space-y-2">
                <label
                  htmlFor="readingListTag"
                  className="block text-sm font-medium text-gray-700"
                >
                  Reading List Tag
                </label>
                <input
                  type="text"
                  id="readingListTag"
                  value={readingListTag}
                  onChange={(e) => {
                    const value = e.target.value;
                    setReadingListTag(value);
                  }}
                  onBlur={() => {
                    const trimmed = readingListTag.trim();
                    if (
                      trimmed.length > 0 &&
                      trimmed !== preferences.readingListTag
                    ) {
                      void savePreferences({ readingListTag: trimmed });
                    }
                  }}
                  placeholder="toread"
                  className="w-full max-w-xs px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-coral/50 focus:border-coral"
                  style={{
                    "--tw-ring-color": "rgba(230, 100, 86, 0.5)",
                  } as any}
                />
                <p className="text-sm text-gray-500">
                  Bookmarks tagged with "{readingListTag || "toread"}" will
                  appear in your Reading List.
                </p>
              </div>
            </div>
          </section>

          {/* Merge Duplicate Tags */}
          <section className="bg-white rounded-lg shadow-md p-6 space-y-4">
            <div>
              <h3 className="text-xl font-bold text-gray-800 mb-1">
                Merge Duplicate Tags
              </h3>
              <p className="text-gray-600 text-sm mb-4">
                Find and merge tags that differ only in capitalization (e.g.
                "Swift" and "swift"). The earliest-created version is kept as
                canonical.
              </p>
              <button
                type="button"
                onClick={handleMergeDuplicates}
                disabled={merging}
                className="px-4 py-2 rounded-lg font-medium text-white transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ backgroundColor: "var(--coral)" }}
              >
                {merging ? "Merging..." : "Merge Duplicate Tags"}
              </button>
              {mergeResult && (
                <div className="mt-4 p-4 bg-green-50 border border-green-200 rounded-lg">
                  {mergeResult.merged === 0
                    ? (
                      <p className="text-sm text-green-800">
                        No duplicate tags found.
                      </p>
                    )
                    : (
                      <div className="text-sm text-green-800 space-y-1">
                        <p className="font-medium">
                          Merged {mergeResult.merged} group
                          {mergeResult.merged !== 1 ? "s" : ""} of duplicates.
                        </p>
                        <p>
                          {mergeResult.tagsDeleted} tag
                          {mergeResult.tagsDeleted !== 1 ? "s" : ""} deleted,
                          {" "}
                          {mergeResult.bookmarksUpdated} bookmark
                          {mergeResult.bookmarksUpdated !== 1 ? "s" : ""}{" "}
                          updated.
                        </p>
                        <ul className="mt-2 list-disc list-inside">
                          {mergeResult.details.map((d) => (
                            <li key={d.canonical}>
                              Kept "{d.canonical}", merged:{" "}
                              {d.merged.map((m) => `"${m}"`).join(", ")}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                </div>
              )}
              {mergeError && (
                <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
                  {mergeError}
                </div>
              )}
            </div>
          </section>

          <form onSubmit={handleSubmit}>
            {/* Instapaper Integration Section */}
            <section className="bg-white rounded-lg shadow-md p-6 space-y-6">
              <div>
                <h3 className="text-xl font-bold text-gray-800 mb-4">
                  Instapaper Integration
                </h3>
                <p className="text-gray-600 mb-4">
                  Automatically send articles to Instapaper when you tag them
                  with your reading list tag ("{readingListTag || "toread"}").
                  {" "}
                  This includes bookmarks saved through other apps and existing
                  reading-list bookmarks.
                </p>

                {/* Enable toggle */}
                <div className="flex items-center space-x-3 mb-4">
                  <input
                    type="checkbox"
                    id="instapaperEnabled"
                    checked={instapaperEnabled}
                    onChange={(e) => setInstapaperEnabled(e.target.checked)}
                    className="w-4 h-4 rounded border-gray-300 text-coral focus:ring-coral"
                  />
                  <label
                    htmlFor="instapaperEnabled"
                    className="text-sm font-medium text-gray-700"
                  >
                    Send articles to Instapaper
                  </label>
                </div>

                {/* Credentials (shown when enabled) */}
                {instapaperEnabled && (
                  <div className="space-y-4 pl-7">
                    <div className="space-y-2">
                      <label
                        htmlFor="instapaperUsername"
                        className="block text-sm font-medium text-gray-700"
                      >
                        Instapaper Email/Username
                      </label>
                      <input
                        type="text"
                        id="instapaperUsername"
                        value={instapaperUsername}
                        onChange={(e) => setInstapaperUsername(e.target.value)}
                        placeholder="your@email.com"
                        className="w-full max-w-md px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-coral/50 focus:border-coral"
                        required={instapaperEnabled}
                      />
                    </div>

                    <div className="space-y-2">
                      <label
                        htmlFor="instapaperPassword"
                        className="block text-sm font-medium text-gray-700"
                      >
                        Instapaper Password
                      </label>
                      <input
                        type="password"
                        id="instapaperPassword"
                        value={instapaperPassword}
                        onChange={(e) => setInstapaperPassword(e.target.value)}
                        placeholder={settings.instapaperUsername
                          ? "Leave blank to keep current password"
                          : "Enter password"}
                        className="w-full max-w-md px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-coral/50 focus:border-coral"
                        required={instapaperEnabled &&
                          !settings.instapaperUsername}
                      />
                      <p className="text-xs text-gray-500">
                        {settings.instapaperUsername
                          ? "Leave blank to keep your current password"
                          : "Your password is encrypted and stored securely"}
                      </p>
                    </div>

                    <div
                      className="p-3 rounded-lg"
                      style={{
                        backgroundColor: "var(--coral-50)",
                        border: "1px solid var(--coral-200)",
                      }}
                    >
                      <p
                        className="text-sm"
                        style={{ color: "var(--coral-700)" }}
                      >
                        When you tag a bookmark with "
                        {readingListTag || "toread"}
                        ", it will be automatically sent to your Instapaper
                        account in the background. Existing bookmarks with this
                        tag are included too.
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </section>

            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
                {error}
              </div>
            )}

            {success && (
              <div className="p-4 bg-green-50 border border-green-200 rounded-lg">
                <div className="flex items-start gap-3">
                  <svg
                    className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  <div className="flex-1">
                    <p className="text-sm font-medium text-green-800">
                      Settings saved successfully!
                    </p>
                    {instapaperEnabled && (
                      <p className="text-sm text-green-700 mt-1">
                        Instapaper connection verified - your articles will be
                        sent automatically
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Save Button */}
            <div className="pt-4 border-t border-gray-200">
              <button
                type="submit"
                disabled={saving || !hasChanges}
                className="px-6 py-2 rounded-lg font-medium text-white transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ backgroundColor: "var(--coral)" }}
              >
                {saving ? "Saving..." : "Save Settings"}
              </button>
            </div>
          </form>
        </>
      )}

      {activeTab === "import" && (
        <>
          <ExportBookmarks
            key={`${session?.did}-${!!session?.privateBookmarks}`}
            onManage={() => setActiveTab("lab")}
          />
          <ImportBookmarks />
        </>
      )}

      {activeTab === "supporter" && <SettingsSupporter />}

      {activeTab === "lab" && (
        <>
          <section>
            <h2 className="text-3xl font-bold text-gray-800 mb-3">Test Lab</h2>
            <p className="text-gray-700 text-lg">
              Experimental features, enabled per account.
            </p>
          </section>
          {session && (
            <PrivateBookmarks
              key={session.did}
              empty={!labEnabled && !hasData}
              onExport={() => setActiveTab("import")}
            />
          )}
          {labEnabled && <ComailSettings />}
          {(labEnabled || hasData) && <LearningDataSettings />}
        </>
      )}
    </PageShell>
  );
}
