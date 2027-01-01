import { useState } from "react";
import { useApp } from "../context/AppContext.tsx";

export function useInitialPrivateSave() {
  const { personal } = useApp();
  return personal.enabled &&
    (personal.bookmarkDefault === "private" || personal.filter === "private");
}

// Freeze the initial choice for this draft. Only an intentional switch to
// Public may override a newer private default on another device.
export function useSaveVisibility() {
  const { session } = useApp();
  const [privateSave, setPrivate] = useState(useInitialPrivateSave());
  const [explicitPublic, setExplicitPublic] = useState(false);
  function setPrivateSave(value: boolean) {
    setPrivate(value);
    setExplicitPublic(!value);
  }
  return {
    privateSave,
    setPrivateSave,
    publicOverride: explicitPublic
      ? { did: session?.did, visibility: "public" as const }
      : {},
  };
}

export function VisibilityField(
  { privateSave, change, disabled, importing = false }: {
    importing?: boolean;
    privateSave: boolean;
    change: (value: boolean) => void;
    disabled: boolean;
  },
) {
  const { personal } = useApp();
  if (!personal.enabled) return null;
  return (
    <fieldset disabled={disabled}>
      <legend className="text-sm font-medium mb-2">
        {importing ? "Visibility for this file" : "Visibility"}
      </legend>
      <div className="flex gap-5">
        {[false, true].map((value) => (
          <label
            key={String(value)}
            className="flex items-center gap-2 cursor-pointer"
          >
            <input
              type="radio"
              name="visibility"
              checked={privateSave === value}
              onChange={() => change(value)}
            />
            {value ? "Private" : "Public"}
          </label>
        ))}
      </div>
      <p className="text-sm text-gray-600 mt-2">
        {!privateSave
          ? importing
            ? "Anyone can read the bookmarks and tags you import, including apps like Semble."
            : "Anyone can read this bookmark, including apps like Semble."
          : personal.loading
          ? "Checking private access…"
          : personal.error || (!personal.connected
            ? (
              <>
                <a
                  href="/settings#lab"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                >
                  Connect private bookmarks in a new tab
                </a>, then return here to finish saving.
              </>
            )
            : personal.readOnly
            ? "Private bookmarks are read-only."
            : importing
            ? "Only you and authorised apps can read the imported bookmarks. Public copies stay public."
            : "Only you and authorised apps can read this bookmark. It stays out of public tag pages and feeds.")}
      </p>
    </fieldset>
  );
}

export function VisibilityFilters(
  { onChange, isSelectMode = false }: {
    onChange?: () => void;
    isSelectMode?: boolean;
  },
) {
  const { personal } = useApp();
  return (
    <>
      {personal.enabled && (
        <div
          className="flex flex-wrap gap-2 mb-4 items-center"
          role="group"
          aria-label="Bookmark visibility"
        >
          {(["all", "public", "private"] as const).map((f) => (
            <button
              type="button"
              key={f}
              aria-pressed={personal.filter === f}
              className={"rounded-full px-3 py-1.5 text-sm " +
                (personal.filter === f
                  ? "bg-gray-800 text-white"
                  : "bg-gray-100 text-gray-700")}
              onClick={() => {
                onChange?.();
                personal.setFilter(f);
              }}
            >
              {f[0].toUpperCase() + f.slice(1)}
            </button>
          ))}
          {personal.error
            ? <span role="alert">{personal.error}</span>
            : personal.loading
            ? <span role="status">Loading private bookmarks…</span>
            : !personal.connected && personal.filter === "private"
            ? (
              <a className="underline" href="/settings#lab">
                Connect private bookmarks
              </a>
            )
            : null}
          {isSelectMode && (
            <span className="text-sm">
              Bulk actions apply to public bookmarks only.
            </span>
          )}
        </div>
      )}
    </>
  );
}
