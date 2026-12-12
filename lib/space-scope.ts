/**
 * Space permission scope strings.
 *
 * Kept separate from the Space reader so OAuth configuration never has to
 * load the Spaces SDK. `spaceType` is required by the permission grammar and
 * has no wildcard; `authority` is `self`, `*` or a specific DID.
 */

const NSID_RE = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z0-9][a-zA-Z0-9-]*)+$/;
const DID_RE = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/;

export function isValidSpaceType(value: unknown): value is string {
  return typeof value === "string" && NSID_RE.test(value);
}

/** OAuth scope granting read access to a space type. */
export function spaceReadScope(spaceType: string, authority = "*"): string {
  if (!isValidSpaceType(spaceType)) {
    throw new TypeError("invalid space type");
  }
  if (authority !== "*" && authority !== "self" && !DID_RE.test(authority)) {
    throw new TypeError("invalid space authority");
  }
  return `space:${spaceType}?authority=${authority}&action=read`;
}
