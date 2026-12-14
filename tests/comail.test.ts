/**
 * Tests for Comail reader configuration and Space scope composition.
 */
import "./test-setup.ts";
import { assertEquals, assertThrows } from "@std/assert";
import {
  comailConnectionFrom,
  comailReaderEnabledFor,
  comailReaderOn,
  comailScopes,
  comailSpaceType,
  comailStatus,
} from "../lib/comail.ts";
import { BASE_OAUTH_SCOPES, oauthScopes } from "../lib/oauth-scopes.ts";
import { spaceReadScope } from "../lib/space-scope.ts";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const OTHER = "did:plc:zyxwvutsrqponmlkjihgfedc";
const SPACE_TYPE = "at.comail.mail";

function withEnv(
  values: Record<string, string | null>,
  run: () => void,
): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, Deno.env.get(key));
    if (value === null) Deno.env.delete(key);
    else Deno.env.set(key, value);
  }
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

Deno.test("space read scope validates its parts", () => {
  assertEquals(
    spaceReadScope(SPACE_TYPE),
    `space:${SPACE_TYPE}?authority=*&action=read`,
  );
  assertEquals(
    spaceReadScope(SPACE_TYPE, "self"),
    `space:${SPACE_TYPE}?authority=self&action=read`,
  );
  assertThrows(() => spaceReadScope("not a type"), TypeError);
  assertThrows(() => spaceReadScope(SPACE_TYPE, "not a did"), TypeError);
});

Deno.test("oauth scopes only include the space scope when configured", () => {
  assertEquals(oauthScopes(), BASE_OAUTH_SCOPES);
  assertEquals(oauthScopes(null), BASE_OAUTH_SCOPES);
  const withSpace = oauthScopes(SPACE_TYPE);
  assertEquals(
    withSpace,
    `${BASE_OAUTH_SCOPES} space:${SPACE_TYPE}?authority=*&action=read`,
  );
});

Deno.test("space type comes from the environment and must be a valid NSID", () => {
  withEnv(
    { COMAIL_SPACE_TYPE: null },
    () => assertEquals(comailSpaceType(), null),
  );
  withEnv(
    { COMAIL_SPACE_TYPE: ` ${SPACE_TYPE} ` },
    () => assertEquals(comailSpaceType(), SPACE_TYPE),
  );
  withEnv(
    { COMAIL_SPACE_TYPE: "--flag" },
    () => assertEquals(comailSpaceType(), null),
  );
});

Deno.test("the reader is allowlisted per DID and requires a space type", () => {
  withEnv({ COMAIL_SPACE_TYPE: null, COMAIL_READER_DIDS: DID }, () => {
    assertEquals(comailReaderEnabledFor(DID), false);
  });
  withEnv({
    COMAIL_SPACE_TYPE: SPACE_TYPE,
    COMAIL_READER_DIDS: `${OTHER}, ${DID}`,
  }, () => {
    assertEquals(comailReaderEnabledFor(DID), true);
    assertEquals(comailReaderEnabledFor(OTHER), true);
    assertEquals(comailReaderEnabledFor("did:plc:someoneelse"), false);
    assertEquals(comailStatus(DID), { configured: true, enabled: true });
  });
  withEnv({ COMAIL_SPACE_TYPE: SPACE_TYPE, COMAIL_READER_DIDS: null }, () => {
    assertEquals(comailReaderEnabledFor(DID), false);
    assertEquals(comailStatus(DID), { configured: true, enabled: false });
  });
});

Deno.test("configured scopes include the space read scope", () => {
  withEnv({ COMAIL_SPACE_TYPE: SPACE_TYPE }, () => {
    assertEquals(
      comailScopes(),
      `${BASE_OAUTH_SCOPES} space:${SPACE_TYPE}?authority=*&action=read`,
    );
  });
  withEnv({ COMAIL_SPACE_TYPE: null }, () => {
    assertEquals(comailScopes(), BASE_OAUTH_SCOPES);
  });
});

Deno.test("the reader switch is inside the allowlist and defaults on", () => {
  assertEquals(comailReaderOn(false, null), false);
  assertEquals(comailReaderOn(false, true), false);
  assertEquals(comailReaderOn(true, null), true);
  assertEquals(comailReaderOn(true, true), true);
  assertEquals(comailReaderOn(true, false), false);
});

Deno.test("inbox connection states map from the listSpaces response", () => {
  assertEquals(comailConnectionFrom(200, 1), "connected");
  assertEquals(comailConnectionFrom(200, 0), "not_connected");
  assertEquals(comailConnectionFrom(401, 0), "unauthorized");
  assertEquals(comailConnectionFrom(403, 0), "unauthorized");
  assertEquals(comailConnectionFrom(500, 0), "unavailable");
});
