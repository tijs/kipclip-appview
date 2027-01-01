import { useEffect, useRef, useState } from "react";
import { useApp } from "../context/AppContext.tsx";
import { apiGet, apiPost } from "../utils/api.ts";
import { Button } from "./Button.tsx";

type Scope = "public" | "private" | "all";
type Format = "html" | "json";

export function ExportBookmarks(
  { onManage }: { key?: string; onManage: () => void },
) {
  const { session, personal } = useApp();
  const [scope, setScope] = useState<Scope>("public");
  const [format, setFormat] = useState<Format>("html");
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const includesPrivate = scope !== "public";
  const unavailable = includesPrivate && !personal.connected;

  // Discard a delayed response after leaving Settings or changing accounts.
  useEffect(() => {
    setExporting(false);
    setError(null);
    return () => {
      generation.current++;
    };
  }, [session?.did, personal.enabled, unavailable]);

  async function downloadBookmarks() {
    if (exporting || unavailable || !session) return;
    const id = ++generation.current;
    setExporting(true);
    setError(null);
    try {
      const response = personal.enabled
        ? await apiPost("/api/bookmarks/export", {
          did: session.did,
          scope,
          format,
        })
        : await apiGet("/api/bookmarks/export");
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || "Could not export bookmarks.");
      }
      const filename = personal.enabled
        ? `kipclip-${scope}-bookmarks.${format}`
        : "kipclip-bookmarks.html";
      if (
        response.headers.get("content-disposition") !==
          `attachment; filename="${filename}"`
      ) {
        throw new Error("Unexpected download. Refresh Kipclip and try again.");
      }
      const file = await response.blob();
      if (id !== generation.current) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (reason) {
      if (id === generation.current) {
        setError(
          reason instanceof Error
            ? reason.message
            : "Could not export bookmarks.",
        );
      }
    } finally {
      if (id === generation.current) setExporting(false);
    }
  }

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-3">
      <h2 className="text-xl font-bold text-gray-800">Export bookmarks</h2>
      {personal.enabled
        ? (
          <>
            <fieldset disabled={exporting}>
              <legend className="text-sm font-medium mb-2">
                Include in this download
              </legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {(["public", "private", "all"] as const).map((value) => (
                  <label
                    key={value}
                    className="flex items-center gap-2 text-sm"
                  >
                    <input
                      type="radio"
                      name="export-scope"
                      value={value}
                      checked={scope === value}
                      onChange={() => {
                        setScope(value);
                        setFormat(value === "public" ? "html" : "json");
                        setError(null);
                      }}
                    />
                    {value === "public"
                      ? "Public only"
                      : value === "private"
                      ? "Private only"
                      : "Public and private"}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="block text-sm font-medium">
              File format
              <select
                className="block w-full sm:max-w-xs mt-1 border border-gray-300 rounded-lg p-2 bg-white"
                disabled={exporting}
                value={format}
                onChange={(event) => {
                  setFormat(event.target.value as Format);
                  setError(null);
                }}
              >
                <option value="html">HTML for browsers</option>
                <option value="json">JSON with notes and visibility</option>
              </select>
            </label>
            <p className="text-sm text-gray-600">
              {format === "json"
                ? "JSON keeps each bookmark’s visibility, tags, notes and description. Kipclip can’t import this format yet."
                : "HTML includes links, titles, dates and tags. It leaves out notes and descriptions."}
            </p>
            {includesPrivate && (
              <p className="text-sm text-amber-900 bg-amber-50 rounded-lg p-3">
                Anyone with the file can read your private bookmarks.{" "}
                {format === "html" &&
                  "Importing HTML can make private links public. Visibility settings don’t carry over."}
              </p>
            )}
            {unavailable && (
              <p role="status" className="text-sm">
                {personal.loading ? "Checking private access…" : (
                  <>
                    Private access is unavailable.{" "}
                    <button
                      type="button"
                      className="underline"
                      onClick={onManage}
                    >
                      Manage private bookmarks
                    </button>
                  </>
                )}
              </p>
            )}
          </>
        )
        : (
          <p className="text-sm text-gray-600">
            Download your bookmarks as an HTML file you can import into Firefox
            or another browser.
          </p>
        )}
      <Button
        type="button"
        variant="secondary"
        disabled={unavailable || !session}
        loading={exporting}
        onClick={downloadBookmarks}
      >
        {exporting ? "Preparing download…" : "Download bookmarks"}
      </Button>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </section>
  );
}
