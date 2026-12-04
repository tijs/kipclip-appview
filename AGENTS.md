# Agent guide

<!-- kiem -->

This repo is Kiem project `proj/kipclip_appview`. Run `kiem todos` /
`kiem notes` for project state, and record progress with `kiem note add` /
`kiem todo check`.

## Project context

kipclip is a bookmark manager for the AT Protocol ecosystem. Users authenticate
via Bluesky OAuth and store bookmarks on their personal data server (PDS).

Key patterns:

- Hono backend with a React 19 SPA frontend, running on Deno.
- Bookmark data lives on the user's PDS; the local DB mirrors tracked users for
  reads.
- OAuth sessions are managed via encrypted cookies.
- Frontend uses an AppContext provider with a cache layer for offline-first UX.
- AT Protocol TIDs are base32-encoded timestamps used as record keys.

## AT Protocol dependency releases

Kipclip is the remaining consumer of the `@tijs` OAuth client, OAuth facade,
sessions, and storage packages. Use the latest stable versions in Kipclip's
exact JSR pins and keep the facade's JSR and npm pins in sync. Verify new
releases install from both registries. Update the facade before Kipclip when a
shared dependency changes so the app resolves one version of each package.
