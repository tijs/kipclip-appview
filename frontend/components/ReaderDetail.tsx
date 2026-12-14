import { useEffect, useRef, useState } from "react";
import type { EnrichedBookmark } from "../../shared/types.ts";

export type ReaderAction = "read" | "skip" | "less";

interface ReaderDetailProps {
  bookmark: EnrichedBookmark;
  onClose: () => void;
  onAction: (
    bookmark: EnrichedBookmark,
    action: ReaderAction,
  ) => Promise<boolean>;
}

const ACTIONS: { action: ReaderAction; label: string; hint: string }[] = [
  { action: "skip", label: "Skip", hint: "Seen it, no opinion" },
  { action: "less", label: "Less like this", hint: "Not interesting" },
  { action: "read", label: "Read", hint: "Done with it" },
];

/**
 * Mobile-first article detail: open the original, or resolve the item with
 * read / skip / less. The parent owns the list update.
 */
export function ReaderDetail(
  { bookmark, onClose, onAction }: ReaderDetailProps,
) {
  const [busy, setBusy] = useState<ReaderAction | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    const previous = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  const domain = (() => {
    try {
      return new URL(bookmark.subject).hostname.replace("www.", "");
    } catch {
      return bookmark.subject;
    }
  })();

  async function run(action: ReaderAction) {
    setBusy(action);
    try {
      if (await onAction(bookmark, action)) onClose();
    } finally {
      setBusy(null);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-label={bookmark.title || domain}
      className="fixed inset-0 m-auto max-md:mb-0 w-full max-w-2xl bg-transparent backdrop:bg-black/40"
      onCancel={onClose}
      onClick={onClose}
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="w-full md:max-w-2xl max-h-[90vh] overflow-y-auto bg-white rounded-t-2xl md:rounded-2xl shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 p-4 border-b border-gray-200">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-gray-900 break-words">
              {bookmark.title || domain}
            </h2>
            <p className="text-sm text-gray-500 truncate">{domain}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-2 -mr-2 text-gray-500 hover:text-gray-700"
          >
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        {bookmark.image && (
          <img
            src={bookmark.image}
            alt=""
            className="w-full max-h-56 object-cover bg-gray-100"
            onError={(event) => {
              (event.target as HTMLImageElement).style.display = "none";
            }}
          />
        )}

        <div className="p-4 space-y-4">
          {bookmark.description && (
            <p className="text-gray-700 text-sm whitespace-pre-line">
              {bookmark.description}
            </p>
          )}
          <a
            href={bookmark.subject}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-800 hover:bg-gray-50"
          >
            Open article ↗
          </a>

          <p className="text-sm text-gray-600">
            Skip and Less like this delete the entire bookmark. Read removes the
            reading-list tag and deletes the bookmark if no tags remain.
          </p>
          <div className="grid grid-cols-3 gap-2 pt-2">
            {ACTIONS.map(({ action, label, hint }) => (
              <button
                key={action}
                type="button"
                disabled={busy !== null}
                onClick={() => void run(action)}
                className={`flex flex-col items-center gap-1 px-2 py-3 rounded-lg text-sm font-medium border transition disabled:opacity-50 ${
                  action === "read"
                    ? "border-green-600 text-green-700 hover:bg-green-50"
                    : action === "less"
                    ? "border-red-300 text-red-700 hover:bg-red-50"
                    : "border-gray-300 text-gray-700 hover:bg-gray-50"
                }`}
              >
                <span>{busy === action ? "…" : label}</span>
                <span className="text-xs font-normal text-gray-500">
                  {hint}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </dialog>
  );
}
