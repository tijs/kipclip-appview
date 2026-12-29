import { useId } from "react";
import { BOOKMARK_TITLE_MAX_LENGTH } from "../../shared/types.ts";

export function BookmarkTitleInput(
  { value, onChange, disabled, privateSave }: {
    value: string;
    onChange: (value: string) => void;
    disabled: boolean;
    privateSave?: boolean;
  },
) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div>
      <label
        htmlFor={id}
        className="block text-sm font-medium text-gray-700 mb-2"
      >
        Title (optional)
      </label>
      <input
        type="text"
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={hintId}
        maxLength={BOOKMARK_TITLE_MAX_LENGTH}
        className="w-full px-4 py-3 rounded-lg border border-gray-300 focus:ring-2 focus:ring-coral focus:border-transparent outline-none transition"
        disabled={disabled}
      />
      <p id={hintId} className="mt-1.5 text-xs text-gray-500">
        {privateSave
          ? "Private links don’t fetch page titles."
          : "Leave blank to use the page title."}
      </p>
    </div>
  );
}
