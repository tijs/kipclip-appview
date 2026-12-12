import { useEffect, useState } from "react";
import { apiGet } from "../utils/api.ts";

interface ComailStatus {
  configured: boolean;
  enabled: boolean;
}

/**
 * Comail mailbox connection card.
 *
 * Shows the Connect action only when the server is configured and this
 * account is allowlisted; the OAuth consent itself happens in the login flow.
 */
export function ComailSettings() {
  const [status, setStatus] = useState<ComailStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiGet("/api/comail/status")
      .then((response) => {
        if (!response.ok) throw new Error("Could not load Comail status");
        return response.json();
      })
      .then((value: ComailStatus) => {
        if (!cancelled) setStatus(value);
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

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-3">
      <div>
        <h3 className="text-xl font-bold text-gray-800 mb-1">Comail mail</h3>
        <p className="text-gray-600 text-sm">
          Read newsletters from your Comail inbox in the news reader.
        </p>
      </div>
      {error && (
        <p role="alert" className="text-red-700 text-sm">
          {error}
        </p>
      )}
      {!status && !error && <p className="text-gray-500 text-sm">Checking…</p>}
      {status && !status.configured && (
        <p className="text-gray-500 text-sm">Not configured on this server.</p>
      )}
      {status && status.configured && !status.enabled && (
        <p className="text-gray-500 text-sm">
          Not enabled for this account yet.
        </p>
      )}
      {status && status.enabled && (
        <a
          href="/connect/comail"
          className="inline-block px-4 py-2 rounded-lg bg-gray-800 text-white text-sm font-medium hover:bg-gray-700"
        >
          Connect Comail
        </a>
      )}
    </section>
  );
}
