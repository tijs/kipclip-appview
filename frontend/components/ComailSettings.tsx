import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../utils/api.ts";

interface ComailStatus {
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
  connected: "Comail inbox connected.",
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

  function loadStatus() {
    return apiGet("/api/comail/status")
      .then((response) => {
        if (!response.ok) throw new Error("Could not load Comail status");
        return response.json();
      })
      .then((value: ComailStatus) => {
        setStatus(value);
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
          ranking articles with a small local model. The reader learns only from
          your own strong labels (read / less like this); it never trains across
          users. This lab is visible only to allowlisted accounts.
        </p>
      </div>

      {error && (
        <p role="alert" className="text-red-700 text-sm">
          {error}
        </p>
      )}

      <div className="flex items-center justify-between gap-4 rounded-lg border border-gray-200 p-4">
        <div>
          <p className="font-medium text-gray-800">Reader UI</p>
          <p className="text-sm text-gray-500">
            Show the ranked reading list, detail sheet and swipe actions.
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
            <p className="text-sm text-gray-500">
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
          <a
            href="/connect/comail"
            className="inline-block px-4 py-2 rounded-lg bg-gray-800 text-white text-sm font-medium hover:bg-gray-700"
          >
            Connect Comail
          </a>
          <button
            type="button"
            onClick={() => void checkConnection()}
            disabled={connection === "checking"}
            className="px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            Recheck
          </button>
        </div>
      </div>
    </section>
  );
}
