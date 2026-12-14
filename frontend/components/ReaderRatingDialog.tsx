import { useEffect, useRef, useState } from "react";
import type { ReaderRating } from "../../shared/reader-contract.ts";

// Nothing is sent until the user chooses a rating or closes the panel.
// Undo is local, so it never needs to recreate a deleted PDS record.
export function ReaderRatingDialog({ title, onUndo, onFinish }: {
  title: string;
  onUndo: () => void;
  onFinish: (rating?: ReaderRating) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    const previous = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  async function finish(rating?: ReaderRating) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      await onFinish(rating);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  const close = () => void finish();
  return (
    <dialog
      ref={dialog}
      aria-labelledby="reader-rating-heading"
      aria-describedby="reader-rating-help"
      className="fixed inset-0 m-auto max-md:mb-0 w-full max-w-md rounded-t-2xl md:rounded-2xl bg-white text-gray-900 shadow-xl backdrop:bg-black/40"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="p-5 space-y-4">
        <div className="flex items-start gap-3 justify-between">
          <div className="min-w-0">
            <p className="text-sm font-medium text-gray-600">Marked as read</p>
            <p className="font-semibold break-words line-clamp-2">{title}</p>
          </div>
          <button
            type="button"
            aria-label="Close without rating"
            disabled={busy}
            onClick={close}
            className="text-2xl leading-none p-2 text-gray-700"
          >
            ×
          </button>
        </div>
        <h2 id="reader-rating-heading" className="text-lg font-semibold">
          More like this?
        </h2>
        <div className="grid grid-cols-2 gap-3">
          {(["up", "down"] as const).map((rating) => (
            <button
              key={rating}
              type="button"
              disabled={busy}
              onClick={() => finish(rating)}
              className="flex items-center justify-center gap-2 rounded-xl border border-gray-300 py-4 font-medium hover:bg-gray-50 disabled:opacity-50"
            >
              <span aria-hidden="true" className="text-2xl">
                {rating === "up" ? "👍" : "👎"}
              </span>
              {rating === "up" ? "More" : "Less"}
            </button>
          ))}
        </div>
        <p id="reader-rating-help" className="text-sm text-gray-600">
          Ratings are private. Close to finish without rating.
        </p>
        <div className="flex justify-between gap-3 border-t pt-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!submitting.current) onUndo();
            }}
            className="px-4 py-3 font-medium text-gray-700 hover:underline"
          >
            Undo
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className="rounded-lg bg-gray-900 px-6 py-3 font-medium text-white hover:bg-gray-800"
          >
            {busy ? "Saving…" : "Close"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
