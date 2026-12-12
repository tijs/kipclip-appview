/**
 * Comail mail reader configuration.
 *
 * The Space type and the per-user allowlist are environment configuration so
 * the feature can be on for one account without a database migration:
 *
 *   COMAIL_SPACE_TYPE=at.comail.mail
 *   COMAIL_READER_DIDS=did:plc:...
 *
 * The OAuth scope is derived from the Space type; the reader stays disabled
 * for every DID outside the allowlist even when the scope is granted.
 */
import { getHost } from "../runtime/host.ts";
import { oauthScopes } from "./oauth-scopes.ts";
import { isValidSpaceType } from "./space-scope.ts";

/** The configured Comail Space type, or null when unset or invalid. */
export function comailSpaceType(): string | null {
  const value = getHost().env.get("COMAIL_SPACE_TYPE")?.trim();
  return isValidSpaceType(value) ? value : null;
}

/** OAuth scopes including the Space read scope when configured. */
export function comailScopes(): string {
  return oauthScopes(comailSpaceType());
}

/** True when the reader is configured and this DID is allowlisted. */
export function comailReaderEnabledFor(did: string): boolean {
  if (!comailSpaceType() || !did) return false;
  const allowed = (getHost().env.get("COMAIL_READER_DIDS") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return allowed.includes(did);
}

/** Public status for the settings UI. */
export function comailStatus(did: string): {
  configured: boolean;
  enabled: boolean;
} {
  const configured = comailSpaceType() !== null;
  return { configured, enabled: configured && comailReaderEnabledFor(did) };
}
