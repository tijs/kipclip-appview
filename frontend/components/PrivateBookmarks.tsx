import { useState } from "react";
import { useApp } from "../context/AppContext.tsx";

export function PrivateBookmarks({ empty }: { empty: boolean; key?: string }) {
  const { personal } = useApp();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!personal.enabled) {
    return empty
      ? (
        <p className="text-gray-500 text-sm">
          No active experiments right now.
        </p>
      )
      : null;
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }
  function download() {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(personal.bookmarks, null, 2)], {
        type: "application/json",
      }),
    );
    link.download = "private-bookmarks.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  const button =
    "rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium disabled:opacity-50";
  return (
    <section className="space-y-4 rounded-xl border border-gray-200 p-5">
      <h3 className="text-xl font-semibold">Private bookmarks</h3>
      <p>
        {personal.connected
          ? "Connected. Choose Private when adding a bookmark in your library. Disconnecting leaves your bookmarks on your account provider."
          : "Connect your personal Space to save private links alongside your public bookmarks."}
      </p>
      {(error || personal.error) && (
        <p role="alert">{error || personal.error}</p>
      )}
      {personal.readOnly && !personal.error && (
        <p>Private bookmarks are read-only.</p>
      )}
      <fieldset
        disabled={busy || personal.loading ||
          (personal.readOnly && !personal.error)}
        className="space-y-2"
      >
        <legend className="font-medium">
          Default visibility for new bookmarks
        </legend>
        {(["public", "private"] as const).map((value) => (
          <label key={value} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="bookmark-default"
              className="mt-1"
              checked={personal.bookmarkDefault === value}
              disabled={value === "private" &&
                (!personal.connected || personal.readOnly)}
              onChange={() =>
                void run(() =>
                  personal.setDefault(value)
                )}
            />
            {value === "public"
              ? "Public — Anyone can read them, including apps like Semble."
              : "Private — Only you and apps you authorise can read them."}
          </label>
        ))}
        <p className="text-sm text-gray-600">
          This applies across devices when you open Kipclip. You can choose
          differently for one bookmark. Existing bookmarks stay as they are.
        </p>
        {personal.bookmarkDefault === "private" && (
          <p className="text-sm">
            Imports are paused because they create public bookmarks. If you
            disconnect, you’ll need to reconnect or choose Public to save.
          </p>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        {!personal.connected && !personal.readOnly && (
          <button
            type="button"
            className={button}
            disabled={busy || personal.loading}
            onClick={() => void run(personal.connect)}
          >
            Connect private bookmarks
          </button>
        )}
        {personal.bookmarks.length > 0 && (
          <button type="button" className={button} onClick={download}>
            Export private JSON
          </button>
        )}
        {personal.error && (
          <button
            type="button"
            className={button}
            onClick={() => void run(personal.refresh)}
          >
            Refresh
          </button>
        )}
        {(personal.connected || personal.error) && (
          <button
            type="button"
            disabled={busy}
            className={button}
            onClick={() => void run(personal.disconnect)}
          >
            Disconnect
          </button>
        )}
      </div>
    </section>
  );
}
