import { useState } from "react";
import type { ReactNode } from "react";

interface Props {
  title: string;
  description?: string;
  image?: string;
  domain: string;
  favicon?: string;
  date?: string;
  actions?: ReactNode;
  href?: string;
  onOpen?: () => void;
}

export const readerCardStyle =
  "relative group overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm transition-shadow hover:shadow-md";

export function ReaderCardContent(
  { title, description, image, domain, favicon, date, actions, href, onOpen }:
    Props,
) {
  const [failed, setFailed] = useState<string>();
  const summary = description?.trim();
  const preview = (
    <>
      {image && failed !== image && (
        <img
          src={image}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="block h-40 w-full object-cover bg-gray-100"
          onError={() => setFailed(image)}
        />
      )}
      <div className="px-4 pt-4">
        <h3 className="text-base font-semibold leading-snug text-gray-900 break-words">
          {title}
        </h3>
        {summary && summary !== title.trim() && (
          <p
            className="mt-2 text-sm leading-relaxed text-gray-600 break-words"
            style={{
              display: "-webkit-box",
              WebkitBoxOrient: "vertical",
              WebkitLineClamp: 3,
              overflow: "hidden",
            }}
          >
            {summary}
          </p>
        )}
      </div>
    </>
  );
  return (
    <>
      {href
        ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="block no-underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-700"
            onClick={onOpen}
          >
            {preview}
          </a>
        )
        : preview}
      <div className="px-4 pb-4 mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm text-gray-500 min-w-0">
          {favicon && (
            <img
              src={favicon}
              alt=""
              className="w-4 h-4"
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={(e) => e.currentTarget.hidden = true}
            />
          )}
          <span className="truncate">{domain}</span>
          {date && (
            <>
              <span aria-hidden="true" className="text-gray-300">|</span>
              <span className="whitespace-nowrap">{date}</span>
            </>
          )}
        </div>
        {actions}
      </div>
    </>
  );
}
