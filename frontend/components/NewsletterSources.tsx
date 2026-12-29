import { useEffect, useState } from "react";
import { apiPost } from "../utils/api.ts";

type Sender = { address: string; count: number };
export function NewsletterSources(
  { selected, saved, connected, disabled, onChange }: {
    selected: string[];
    saved: string[];
    connected: boolean;
    disabled: boolean;
    onChange: (next: string[]) => void;
  },
) {
  const [found, setFound] = useState<Sender[]>([]);
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    setFound([]);
    setNotice("");
    if (!connected) return;
    let active = true;
    setNotice("Checking for newsletters…");
    void apiPost("/api/comail/newsletters").then(async (response) => {
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!active) return;
      setFound(result.senders);
      setNotice(
        result.partial ? "Only part of your mailbox could be checked." : "",
      );
    }).catch(() => {
      if (active) {
        setNotice("Could not check newsletters. Your selection is unchanged.");
      }
    });
    return () => {
      active = false;
    };
  }, [connected, revision]);
  const suggestions = found.filter((sender) =>
    !selected.includes(sender.address)
  );
  const removed = saved.filter((address) =>
    !selected.includes(address) &&
    !suggestions.some((s) => s.address === address)
  );
  function row(address: string, reading: boolean, count?: number) {
    const action = reading ? "Stop reading" : "Start reading";
    return (
      <li
        key={address}
        className="flex items-center justify-between gap-3 py-2"
      >
        <div className="min-w-0 break-all text-sm">
          {address}
          {count !== undefined && (
            <span className="block text-xs text-gray-500">
              {count} {count === 1 ? "message" : "messages"}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label={action + " " + address}
          disabled={disabled || (!reading && selected.length >= 50)}
          className="shrink-0 rounded border px-3 py-2 text-sm disabled:opacity-50"
          onClick={() =>
            onChange(
              reading
                ? selected.filter((s) => s !== address)
                : [...selected, address],
            )}
        >
          {action}
        </button>
      </li>
    );
  }
  return (
    <div className="space-y-3">
      <div>
        <h5 className="text-sm font-semibold">
          Newsletters Kipclip reads ({selected.length})
        </h5>
        {selected.length
          ? (
            <ul className="divide-y">
              {selected.map((address) => row(address, true))}
            </ul>
          )
          : <p className="text-sm text-gray-500">Reading list only</p>}
      </div>
      {connected && (
        <div>
          <div className="flex items-center justify-between">
            <h5 className="text-sm font-semibold">Suggested newsletters</h5>
            <button
              type="button"
              className="text-sm underline"
              onClick={() => setRevision((n) => n + 1)}
            >
              Refresh
            </button>
          </div>
          {notice && (
            <p role="status" className="text-sm text-gray-600">{notice}</p>
          )}
          <ul className="divide-y">
            {suggestions.map(({ address, count }) =>
              row(address, false, count)
            )}
            {removed.map((address) => row(address, false))}
          </ul>
          {!notice && !suggestions.length && !removed.length && (
            <p className="text-sm text-gray-500">No new newsletters found.</p>
          )}
        </div>
      )}
      <p className="text-xs text-gray-600">
        Save your selection below. This only changes which newsletters Kipclip
        reads. Your email subscriptions stay the same.
      </p>
    </div>
  );
}
