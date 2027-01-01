import { encode } from "html-entities";
import type { EnrichedBookmark } from "../shared/types.ts";
import { isValidHttpUrl } from "../shared/url-utils.ts";

function escape(value: string): string {
  // HTML parsers normalize literal CRLF and CR before decoding entities.
  return encode(value, { mode: "specialChars" }).replaceAll("\r", "&#13;");
}

export function exportBookmarksHtml(
  bookmarks: EnrichedBookmark[],
  privateBookmarks?: EnrichedBookmark[],
): string {
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Kipclip Bookmarks</TITLE>",
    "<H1>Kipclip Bookmarks</H1>",
    "<DL><p>",
  ];

  function append(rows: EnrichedBookmark[], folder?: string) {
    if (folder) lines.push(`    <DT><H3>${folder}</H3>`, "    <DL><p>");
    for (const bookmark of rows) {
      // Third-party records can contain URLs Kipclip would not let users save.
      if (!isValidHttpUrl(bookmark.subject)) continue;

      const attrs = [`HREF="${escape(bookmark.subject)}"`];
      const added = Math.floor(Date.parse(bookmark.createdAt) / 1000);
      if (Number.isFinite(added) && added > 0) {
        attrs.push(`ADD_DATE="${added}"`);
      }
      if (bookmark.tags?.length) {
        attrs.push(`TAGS="${escape(bookmark.tags.join(","))}"`);
      }
      const title = escape(bookmark.title || bookmark.subject);
      lines.push(`    <DT><A ${attrs.join(" ")}>${title}</A>`);
    }

    if (folder) lines.push("    </DL><p>");
  }
  if (privateBookmarks) {
    append(bookmarks, "Public");
    append(privateBookmarks, "Private");
  } else append(bookmarks);
  lines.push("</DL><p>", "");
  return lines.join("\n");
}
