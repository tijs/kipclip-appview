import { useState } from "react";
import { apiFetch, apiGet } from "../utils/api.ts";

/**
 * Learning-data privacy controls.
 *
 * Export downloads exactly what the reader stored for this account; delete
 * removes it from the learning store and cannot be undone.
 */
export function LearningDataSettings() {
  const [busy, setBusy] = useState<"export" | "delete" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function exportData() {
    setBusy("export");
    setError(null);
    setMessage(null);
    try {
      const response = await apiGet("/api/learning/export");
      if (!response.ok) throw new Error("Could not export learning data");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "kipclip-learning-export.json";
      anchor.click();
      URL.revokeObjectURL(url);
      setMessage("Learning data exported.");
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not export data",
      );
    } finally {
      setBusy(null);
    }
  }

  async function deleteData() {
    if (
      !globalThis.confirm(
        "Delete all reader learning data for this account? Signals, rankings, calibration inputs and saved gate decisions will be removed. This stops private ranking and cancels pending reader jobs. Your reader switch and connection are preserved. This cannot be undone.",
      )
    ) {
      return;
    }
    setBusy("delete");
    setError(null);
    setMessage(null);
    try {
      const response = await apiFetch("/api/learning", { method: "DELETE" });
      if (!response.ok) throw new Error("Could not delete learning data");
      const body = await response.json().catch(() => null);
      globalThis.dispatchEvent(new Event("reader-reset"));
      setMessage(
        `Deleted ${body?.deleted ?? 0} learning record${
          body?.deleted === 1 ? "" : "s"
        }.`,
      );
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not delete data",
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-3">
      <div>
        <h3 className="text-xl font-bold text-gray-800 mb-1">
          Learning data
        </h3>
        <p className="text-gray-600 text-sm">
          What the reader learned from your reading choices. Export it as JSON,
          or delete it permanently.
        </p>
      </div>
      {error && (
        <p role="alert" className="text-red-700 text-sm">
          {error}
        </p>
      )}
      {message && <p className="text-green-700 text-sm">{message}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void exportData()}
          disabled={busy !== null}
          className="px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          {busy === "export" ? "Exporting…" : "Export learning data"}
        </button>
        <button
          type="button"
          onClick={() => void deleteData()}
          disabled={busy !== null}
          className="px-4 py-2 rounded-lg border border-red-200 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {busy === "delete" ? "Deleting…" : "Delete learning data"}
        </button>
      </div>
    </section>
  );
}
