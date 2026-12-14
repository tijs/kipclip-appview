import { OAuthClient } from "@tijs/oauth-client-deno";
import { sqliteAdapter, SQLiteStorage } from "@tijs/atproto-storage";
import { db } from "../db.ts";
import { getBaseUrl } from "../oauth-config.ts";
import { comailReaderEnabledFor, comailSpaceType } from "../comail.ts";
import { spaceReadScope } from "../space-scope.ts";
import { setReaderPreferences } from "../reader/store.ts";

// Mail grants never replace the ordinary bookmark session.
const grants = new SQLiteStorage(sqliteAdapter(db), {
  tableName: "reader_oauth",
});
function client() {
  const base = getBaseUrl();
  return new OAuthClient({
    clientId: base + "/comail-client-metadata.json",
    redirectUri: base + "/oauth/callback",
    storage: grants,
  });
}
export function mailScope() {
  return "atproto " + spaceReadScope(comailSpaceType()!);
}
export async function connectMail(did: string, handle: string) {
  if (!comailReaderEnabledFor(did)) throw new Error("Reader unavailable");
  const state = "mail-" + crypto.randomUUID();
  await grants.set("connect:" + did, state, { ttl: 600 });
  return await client().authorize(handle, { state, scope: mailScope() });
}
export async function finishMail(did: string, params: URLSearchParams) {
  const state = params.get("state");
  if (
    !state || !comailReaderEnabledFor(did) ||
    await grants.get("connect:" + did) !== state
  ) return false;
  const { session } = await client().callback(params);
  if (session.did !== did || await grants.get("connect:" + did) !== state) {
    return false;
  }
  await grants.delete("connect:" + did);
  await grants.set("session:" + did, session.toJSON(), { ttl: 14 * 86400 });
  return true;
}
export async function mailSession(did: string) {
  if (!comailReaderEnabledFor(did)) return null;
  const session = await client().restore(did);
  return session?.did === did ? session : null;
}
export async function disconnectMail(did: string) {
  await db.execute({ sql: "DELETE FROM reader_runs WHERE did=?", args: [did] });
  await grants.delete("connect:" + did);
  await grants.delete("session:" + did);
  await setReaderPreferences(db, did, {
    spaceType: null,
    spaceAuthority: null,
    spaceSkey: null,
  });
}
