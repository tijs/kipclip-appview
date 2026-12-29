import { OAuthClient } from "@tijs/oauth-client-deno";
import { sqliteAdapter, SQLiteStorage } from "@tijs/atproto-storage";
import { getHost } from "../../runtime/host.ts";
import { db } from "../db.ts";
import { decrypt, encrypt, isEncryptionConfigured } from "../encryption.ts";
import { getBaseUrl } from "../oauth-config.ts";
import { spaceKey, spaceType } from "./store.ts";

export function privateAccess(did: string) {
  const env = getHost().env;
  const allowed = env.get("PRIVATE_BOOKMARK_DIDS")?.split(",").map((value) =>
    value.trim()
  );
  if (!did || !allowed?.includes(did) || !isEncryptionConfigured()) {
    return "off";
  }
  return env.get("PRIVATE_BOOKMARK_READ_ONLY") === "1" ? "readonly" : "write";
}

export const privateScope = "atproto space:" + spaceType + "?skey=" + spaceKey +
  "&action=read_self&action=create&action=update&action=delete&manage=create";

const grants = new SQLiteStorage(sqliteAdapter(db), {
  tableName: "private_bookmark_oauth",
});
const storage = {
  async get<T>(key: string): Promise<T | null> {
    const value = await grants.get<string>(key);
    return value ? JSON.parse(await decrypt(value)) : null;
  },
  async set(key: string, value: unknown, options?: { ttl?: number }) {
    await grants.set(key, await encrypt(JSON.stringify(value)), {
      ttl: options?.ttl ?? 14 * 86400,
    });
  },
  delete(key: string) {
    return grants.delete(key);
  },
};

let oauth: OAuthClient;
export function privateClient() {
  const base = getBaseUrl();
  return oauth ??= new OAuthClient({
    clientId: base + "/private-bookmarks-client-metadata.json",
    redirectUri: base + "/oauth/callback",
    storage,
  });
}

export async function connectPrivate(did: string, handle: string) {
  const state = "private-" + crypto.randomUUID();
  await storage.set("connect:" + did, state, { ttl: 600 });
  return await privateClient().authorize(handle, {
    state,
    scope: privateScope,
  });
}

export async function finishPrivate(did: string, params: URLSearchParams) {
  const state = params.get("state");
  const key = "connect:" + did;
  if (
    !state || !params.get("iss") || privateAccess(did) !== "write" ||
    await storage.get(key) !== state
  ) return false;
  const { session } = await privateClient().callback(params);
  if (session.did !== did || await storage.get(key) !== state) return false;
  await storage.delete(key);
  await storage.set("session:" + did, session.toJSON());
  return true;
}

export async function disconnectPrivate(did: string) {
  await storage.delete("connect:" + did);
  const client = privateClient();
  const session = await client.restore(did).catch(() => null);
  if (session?.did === did) await client.signOut(did, session);
  await storage.delete("session:" + did);
}
