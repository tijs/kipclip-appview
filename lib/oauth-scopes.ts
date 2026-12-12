/**
 * OAuth scopes: granular permissions for only the collections Kipclip uses.
 *
 * The Space scope is only appended when a Comail Space type is configured.
 * The reader feature itself stays gated per user (see `lib/comail.ts`), so
 * consenting to the scope never exposes mail by itself.
 */
import { spaceReadScope } from "./space-scope.ts";

export const BASE_OAUTH_SCOPES = "atproto " +
  "repo:community.lexicon.bookmarks.bookmark?action=create " +
  "repo:community.lexicon.bookmarks.bookmark?action=read " +
  "repo:community.lexicon.bookmarks.bookmark?action=update " +
  "repo:community.lexicon.bookmarks.bookmark?action=delete " +
  "repo:com.kipclip.tag?action=create " +
  "repo:com.kipclip.tag?action=read " +
  "repo:com.kipclip.tag?action=update " +
  "repo:com.kipclip.tag?action=delete " +
  "repo:com.kipclip.annotation?action=create " +
  "repo:com.kipclip.annotation?action=read " +
  "repo:com.kipclip.annotation?action=update " +
  "repo:com.kipclip.annotation?action=delete " +
  "repo:com.kipclip.preferences?action=create " +
  "repo:com.kipclip.preferences?action=read " +
  "repo:com.kipclip.preferences?action=update";

/** Full scope string, with the Space read scope when a type is configured. */
export function oauthScopes(spaceType?: string | null): string {
  if (!spaceType) return BASE_OAUTH_SCOPES;
  return `${BASE_OAUTH_SCOPES} ${spaceReadScope(spaceType)}`;
}
