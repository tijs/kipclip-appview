import { useState } from "react";
import { apiGet } from "../utils/api.ts";
import { Button } from "./Button.tsx";

export function ExportBookmarks() {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function downloadBookmarks() {
    setExporting(true);
    setError(null);
    try {
      const response = await apiGet("/api/bookmarks/export");
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || "Could not export bookmarks.");
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "kipclip-bookmarks.html";
      document.body.append(link);
      link.click();
      link.remove();
      // Let the browser start reading the download before revoking its URL.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Could not export bookmarks.",
      );
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-3">
      <h2 className="text-xl font-bold text-gray-800">Export bookmarks</h2>
      <p className="text-sm text-gray-600">
        Download your bookmarks as an HTML file you can import into Firefox or
        another browser.
      </p>
      <Button
        type="button"
        variant="secondary"
        loading={exporting}
        onClick={() => void downloadBookmarks()}
      >
        {exporting ? "Preparing download…" : "Download bookmarks"}
      </Button>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </section>
  );
}
