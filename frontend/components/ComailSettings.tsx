import { useEffect, useState } from "react";
import { ReaderProgress } from "./ReaderProgress.tsx";
import { apiGet, apiPost } from "../utils/api.ts";

interface ComailStatus {
  run?: {
    senders: string[];
    publicSave: boolean;
    lastSuccess: string | null;
    stats: { scored: number; mails: number } | null;
  };
  configured: boolean;
  enabled: boolean;
  readerOn: boolean;
}

type Connection =
  | "checking"
  | "connected"
  | "not_connected"
  | "unauthorized"
  | "unavailable";

interface ConnectionResponse {
  connection: Exclude<Connection, "checking">;
  spaces?: number;
}

const CONNECTION_TEXT: Record<Connection, string> = {
  checking: "Checking Comail inbox connection…",
  connected: "Connected",
  not_connected: "No Comail Space found for this account yet.",
  unauthorized: "Comail access is not authorized yet.",
  unavailable: "Could not check the Comail inbox right now.",
};

/**
 * Test-lab controls for the news reader.
 *
 * Visible only when the per-account Comail feature flag is on. It groups the
 * reader switch, the Comail Space connection, and a short explanation of the
 * experiment. Mail content is never shown here.
 */
export function ComailSettings() {
  const [status, setStatus] = useState<ComailStatus | null>(null);
  const [connection, setConnection] = useState<Connection>("checking");
  const [spaces, setSpaces] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [senders, setSenders] = useState("");
  const [publish, setPublish] = useState(false);
  async function change(path: string, body?: unknown) {
    setBusy(true);
    setError(null);
    try {
      const response = await apiPost(path, body);
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Could not update the reader.");
      }
      if (data.url) {
        globalThis.location.assign(data.url);
        return;
      }
      await loadStatus();
      if (path.endsWith("disconnect")) setConnection("unauthorized");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Update failed");
    } finally {
      setBusy(false);
    }
  }
  function loadStatus() {
    return apiGet("/api/comail/status")
      .then((response) => {
        if (!response.ok) throw new Error("Could not load Comail status");
        return response.json();
      })
      .then((value: ComailStatus) => {
        setStatus(value);
        setSenders(value.run?.senders.join(", ") ?? "");
        setPublish(value.run?.publicSave ?? false);
        return value;
      });
  }

  function checkConnection() {
    setConnection("checking");
    return apiGet("/api/comail/connection")
      .then((response) => {
        if (!response.ok) throw new Error("Could not check Comail connection");
        return response.json() as Promise<ConnectionResponse>;
      })
      .then((value) => {
        setConnection(value.connection);
        setSpaces(value.spaces ?? 0);
      })
      .catch(() => setConnection("unavailable"));
  }

  useEffect(() => {
    const reset = () =>
      void loadStatus().catch(() =>
        setError("Reload the lab to see the current settings.")
      );
    globalThis.addEventListener("reader-reset", reset);
    let cancelled = false;
    loadStatus()
      .then((value) => {
        if (!cancelled && value.enabled) void checkConnection();
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(
            reason instanceof Error
              ? reason.message
              : "Could not load Comail status",
          );
        }
      });
    return () => {
      cancelled = true;
      globalThis.removeEventListener("reader-reset", reset);
    };
  }, []);

  async function toggleReader() {
    if (!status) return;
    setBusy(true);
    setError(null);
    try {
      const response = await apiPost("/api/comail/reader", {
        enabled: !status.readerOn,
      });
      if (!response.ok) throw new Error("Could not change the reader setting");
      const body = await response.json();
      setStatus({ ...status, readerOn: body.readerOn === true });
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not change setting",
      );
    } finally {
      setBusy(false);
    }
  }

  // The flag is the allowlist; without it there is no lab UI at all.
  if (status && !status.enabled) return null;

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-5">
      <div>
        <h3 className="text-xl font-bold text-gray-800 mb-1">
          News reader lab
        </h3>
        <p className="text-gray-600 text-sm">
          An experiment in reading newsletters from your Comail inbox and
          ranking articles with a small local model. Your private thumbs-up and
          thumbs-down ratings guide future recommendations. Reading or skipping
          without rating is neutral. This lab is visible only to allowlisted
          accounts.
        </p>
      </div>

      {status?.enabled && <ReaderProgress key={status.run ? "on" : "off"} />}
      {error && (
        <p role="alert" className="text-red-700 text-sm">
          {error}
        </p>
      )}

      <div className="flex items-center justify-between gap-4 rounded-lg border border-gray-200 p-4">
        <div>
          <p className="font-medium text-gray-800">Reader UI</p>
          <p className="text-sm text-gray-500">
            Show ranked articles with options to open, skip or mark them as
            read.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={status?.readerOn === true}
          aria-label="Reader UI"
          disabled={!status || busy}
          onClick={() => void toggleReader()}
          className={`relative inline-flex h-7 w-12 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
            status?.readerOn ? "bg-green-600" : "bg-gray-300"
          }`}
        >
          <span
            className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
              status?.readerOn ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
      </div>

      <div className="rounded-lg border border-gray-200 p-4 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="font-medium text-gray-800">Comail inbox</p>
            <p role="status" className="text-sm text-gray-500">
              {CONNECTION_TEXT[connection]}
              {connection === "connected" && spaces > 0
                ? ` ${spaces} Space${spaces === 1 ? "" : "s"} found.`
                : ""}
            </p>
          </div>
          <span
            className={`mt-1 inline-block h-2.5 w-2.5 flex-shrink-0 rounded-full ${
              connection === "connected"
                ? "bg-green-500"
                : connection === "checking"
                ? "bg-amber-400"
                : "bg-gray-300"
            }`}
            aria-hidden="true"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {connection !== "checking" && connection !== "connected" && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void change("/connect/comail", { from: "test-lab" })}
              className="inline-block px-4 py-2 rounded-lg bg-gray-800 text-white text-sm font-medium hover:bg-gray-700"
            >
              Connect Comail
            </button>
          )}
          {connection === "connected" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void change("/api/comail/disconnect")}
            >
              Disconnect and stop ranking
            </button>
          )}
          <button
            type="button"
            onClick={() => void checkConnection()}
            disabled={busy || connection === "checking"}
            className="px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            Recheck
          </button>
        </div>
      </div>
      <div className="space-y-3 rounded-lg border p-4">
        <h4 className="font-medium">Private recommendations</h4>
        <p className="text-sm">
          Rank your reading list on the Kipclip server. Optionally add
          newsletter senders. Kipclip scans your connected inbox to match these
          addresses and scores links from matching newsletters. Leave this blank
          to rank bookmarks only.
        </p>
        <label className="block text-sm">
          Newsletter email addresses, separated by commas
          <input
            value={senders}
            onChange={(e) => setSenders(e.target.value)}
            className="block w-full border rounded p-2"
          />
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={publish}
            disabled={!senders.trim()}
            onChange={(e) => setPublish(e.target.checked)}
          />Allow verified public articles to be saved as public bookmarks if
          automatic saving becomes available. Currently off for the entire
          pilot.
        </label>
        <div className="flex gap-4">
          <button
            type="button"
            disabled={busy || !status ||
              (!!senders.trim() && connection !== "connected")}
            className="rounded bg-gray-800 text-white px-3 py-2"
            onClick={() =>
              void change("/api/comail/pilot", {
                enabled: true,
                senders: senders.split(",").map((s) => s.trim()).filter(
                  Boolean,
                ),
                publicSave: publish,
              })}
          >
            {status?.run ? "Update ranking" : "Start private ranking"}
          </button>
          {status?.run && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void change("/api/comail/pilot", { enabled: false })}
            >
              Stop ranking
            </button>
          )}
        </div>
        {status?.run && (
          <p role="status" className="text-sm">
            {status.run.lastSuccess
              ? `Last batch ${
                new Date(status.run.lastSuccess).toLocaleString()
              } · ${status.run.stats?.mails} messages · ${status.run.stats?.scored} articles scored`
              : "Waiting for the first scheduled batch."}
          </p>
        )}
      </div>
    </section>
  );
}
