import { setBookmarkDefault } from "../../lib/private-bookmarks/defaults.ts";
import {
  RefreshTokenExpiredError,
  RefreshTokenRevokedError,
  SessionNotFoundError,
} from "@tijs/oauth-client-deno";
import type { App } from "../../lib/http-app.ts";
import { getSessionFromRequest } from "../../lib/session.ts";
import { getBaseUrl } from "../../lib/oauth-config.ts";
import {
  connectPrivate,
  disconnectPrivate,
  privateAccess,
  privateClient,
} from "../../lib/private-bookmarks/auth.ts";
import {
  PersonalLibrary,
  PrivateError,
} from "../../lib/private-bookmarks/store.ts";

async function restoreLibrary(did: string) {
  const owner = await privateClient().restore(did).catch((error) => {
    if (
      error instanceof SessionNotFoundError ||
      error instanceof RefreshTokenExpiredError ||
      error instanceof RefreshTokenRevokedError
    ) return null;
    throw error;
  });
  return owner?.did === did ? new PersonalLibrary(owner) : null;
}

async function readBookmarks(did: string) {
  const library = await restoreLibrary(did);
  return library ? await library.list() : null;
}

// Overlapping Test Lab mounts share only the current read for the same owner.
const reads = new Map<string, ReturnType<typeof readBookmarks>>();

// Serialize local edits with their CID checks. Space applyWrites has no swapRecord.
const busy = new Set<string>();
export function readPrivateBookmarks(did: string) {
  if (privateAccess(did) === "off") {
    throw new PrivateError(403, "Private bookmarks unavailable.");
  }
  if (busy.has(did)) {
    throw new PrivateError(
      409,
      "Private changes in progress. Try again shortly.",
    );
  }
  let pending = reads.get(did);
  if (!pending) {
    pending = readBookmarks(did).finally(() => reads.delete(did));
    reads.set(did, pending);
  }
  return pending;
}

// Reader saves share the same owner check and write lock as regular edits.
export async function withPrivateWriter(
  did: string,
  write: (library: PersonalLibrary) => Promise<void>,
) {
  if (privateAccess(did) !== "write") {
    throw new PrivateError(403, "Private saves unavailable.");
  }
  if (busy.has(did) || reads.has(did)) {
    throw new PrivateError(409, "Private request in progress.");
  }
  busy.add(did);
  try {
    const library = await restoreLibrary(did);
    if (!library) throw new PrivateError(403, "Reconnect private bookmarks.");
    await write(library);
  } finally {
    busy.delete(did);
  }
}

export function registerPrivateBookmarks(app: App<any>) {
  return app.post("/api/private-bookmarks", async (ctx) => {
    const headers = new Headers({ "Cache-Control": "private, no-store" });
    const reply = (body: unknown, status = 200) =>
      Response.json(body, { status, headers });
    if (ctx.req.headers.get("origin") !== new URL(getBaseUrl()).origin) {
      return reply({}, 403);
    }
    const { session, setCookieHeader } = await getSessionFromRequest(ctx.req);
    if (!session) return reply({}, 401);
    if (setCookieHeader) headers.set("Set-Cookie", setCookieHeader);
    const { did } = session;
    const access = privateAccess(did);
    const body = await ctx.req.json().catch(() => null);
    if (body?.did !== did || access === "off") {
      return reply({ enabled: false }, 404);
    }
    const { action, item } = body;
    const readOnly = access === "readonly";
    if (readOnly && !["list", "disconnect"].includes(action)) {
      return reply({ error: "Private bookmarks are read-only." }, 403);
    }
    if (busy.has(did) || (action !== "list" && reads.has(did))) {
      return reply({
        error: "A private request is still in progress. Try again.",
      }, 409);
    }
    if (action !== "list") busy.add(did);
    try {
      if (action === "setDefault") {
        if (item !== "public" && item !== "private") {
          return reply({ error: "Choose Public or Private." }, 400);
        }
        if (item === "private" && !(await restoreLibrary(did))) {
          return reply({ error: "Connect private bookmarks first." }, 403);
        }
        await setBookmarkDefault(did, item);
        return reply({ bookmarkDefault: item });
      }
      if (action === "connect") {
        return reply({ url: (await connectPrivate(did, session.handle)).href });
      }
      if (action === "disconnect") {
        await disconnectPrivate(did);
        return reply({ connected: false, readOnly });
      }
      if (action === "list") {
        const bookmarks = await readPrivateBookmarks(did);
        return reply({
          connected: bookmarks !== null,
          readOnly,
          bookmarks: bookmarks ?? undefined,
        });
      }
      const library = await restoreLibrary(did);
      if (!library) {
        return reply(
          { error: "Reconnect private bookmarks to continue." },
          403,
        );
      }
      if (action === "bulk") {
        return reply(await library.bulk(item?.items, item?.change));
      }
      if (action !== "create" && action !== "edit" && action !== "delete") {
        return reply({}, 400);
      }
      const { rkey, annotated } = await library.mutate(action, item);
      if (action === "delete") return reply({ saved: true, removed: item.uri });
      // A failed readback must never invite a second create. Older clients
      // and incomplete responses both fall back to a full refresh.
      const bookmark = await library.readSaved(rkey, annotated).catch(() =>
        undefined
      );
      return reply({ saved: true, bookmark });
    } catch (error) {
      if (error instanceof PrivateError) {
        return reply({ error: error.message }, error.status);
      }
      return reply({
        error:
          "Private bookmarks unavailable. Refresh to check the latest data.",
      }, 502);
    } finally {
      if (action !== "list") busy.delete(did);
    }
  });
}
