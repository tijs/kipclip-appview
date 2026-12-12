/**
 * Tests for the private Space reader.
 *
 * The pure helpers run without network access. The reader wrapper is tested
 * with an in-memory record source; the SDK-backed live read needs an OAuth
 * session and is exercised separately.
 */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  boundedValue,
  buildSpaceUri,
  delegationTokenProviderForSession,
  listSpaceRecords,
  MAX_VALUE_ARRAY,
  openSpaceReader,
  parseSpaceRecordUri,
  parseSpaceUri,
  SpaceReadError,
  spaceReadScope,
  type SpaceRecordItem,
  type SpaceRecordSource,
  type SpaceSession,
} from "../lib/space-reader.ts";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const AUTHOR = "did:plc:zyxwvutsrqponmlkjihgfedc";
const SPACE_TYPE = "at.comail.mail";
const COLLECTION = "at.comail.message";
const SPACE_URI = `at:space/${DID}/${SPACE_TYPE}/self`;

function sourceOf(
  items: SpaceRecordItem[],
  onList?: (
    collection: string,
    options: { repo: string; limit?: number; signal?: AbortSignal },
  ) => void,
): SpaceRecordSource {
  return {
    async *listAll(collection, options) {
      onList?.(collection, options);
      for (const item of items) yield item;
    },
  };
}

Deno.test("space URIs round-trip and reject malformed input", () => {
  assertEquals(buildSpaceUri(DID, SPACE_TYPE, "self"), SPACE_URI);
  assertEquals(parseSpaceUri(SPACE_URI), {
    authority: DID,
    spaceType: SPACE_TYPE,
    skey: "self",
  });
  for (
    const bad of [
      "at://did:plc:abc/collection",
      `at:space/${DID}/${SPACE_TYPE}`,
      `at:space/not-a-did/${SPACE_TYPE}/self`,
      `at:space/${DID}/--flag/self`,
      `at:space/${DID}/${SPACE_TYPE}/bad key`,
      `at:space/${DID}/${SPACE_TYPE}/self/extra`,
    ]
  ) {
    assertEquals(parseSpaceUri(bad), null, bad);
  }
});

Deno.test("record URIs are parsed with author, collection and rkey", () => {
  const uri =
    `at:space/${DID}/${SPACE_TYPE}/self/${AUTHOR}/${COLLECTION}/3kabc`;
  assertEquals(parseSpaceRecordUri(uri), {
    authority: DID,
    spaceType: SPACE_TYPE,
    skey: "self",
    author: AUTHOR,
    collection: COLLECTION,
    rkey: "3kabc",
  });
  assertEquals(
    parseSpaceRecordUri(
      `at:space/${DID}/${SPACE_TYPE}/self/${AUTHOR}/${COLLECTION}`,
    ),
    null,
  );
});

Deno.test("space read scope validates its parts", () => {
  assertEquals(
    spaceReadScope(SPACE_TYPE),
    `space:${SPACE_TYPE}?authority=*&action=read`,
  );
  assertEquals(
    spaceReadScope(SPACE_TYPE, "self"),
    `space:${SPACE_TYPE}?authority=self&action=read`,
  );
  assert(spaceReadScope(SPACE_TYPE, DID).includes(`authority=${DID}`));
  for (const bad of ["", "not a type", "--flag"]) {
    let threw = false;
    try {
      spaceReadScope(bad);
    } catch (error) {
      threw = error instanceof SpaceReadError;
    }
    assert(threw, bad);
  }
});

Deno.test("boundedValue caps strings, arrays and depth", () => {
  const value = boundedValue({
    long: "x".repeat(300_000),
    many: Array.from({ length: MAX_VALUE_ARRAY + 50 }, (_, i) => i),
    fn: () => 1,
    nan: Number.NaN,
    nested: { deep: { deeper: { deepest: { ok: true } } } },
  });
  assert(value);
  assertEquals((value.long as string).length, 200_000);
  assertEquals((value.many as unknown[]).length, MAX_VALUE_ARRAY);
  assertEquals(value.fn, null);
  assertEquals(value.nan, null);
  assertEquals(
    (value.nested as Record<string, unknown>).deep !== undefined,
    true,
  );
});

Deno.test("boundedValue survives cycles and non-object roots", () => {
  const cycle: Record<string, unknown> = { name: "loop" };
  cycle.self = cycle;
  assertEquals(boundedValue(cycle), { name: "loop", self: null });
  assertEquals(boundedValue("just a string"), null);
  assertEquals(boundedValue([1, 2]), null);
});

Deno.test("listSpaceRecords keeps valid records and drops malformed ones", async () => {
  const items: SpaceRecordItem[] = [
    {
      repo: DID,
      collection: COLLECTION,
      rkey: "a",
      valid: true,
      value: { subject: "one" },
    },
    {
      repo: "not-a-did",
      collection: COLLECTION,
      rkey: "b",
      valid: true,
      value: {},
    },
    {
      repo: DID,
      collection: "not a collection",
      rkey: "c",
      valid: true,
      value: {},
    },
    {
      repo: DID,
      collection: COLLECTION,
      rkey: "bad key",
      valid: true,
      value: {},
    },
    {
      repo: DID,
      collection: COLLECTION,
      rkey: "d",
      valid: false,
      value: { raw: true },
    },
  ];
  const result = await listSpaceRecords(sourceOf(items), {
    repo: DID,
    collection: COLLECTION,
    timeoutMs: 1000,
  });
  assertEquals(result.records.map((record) => record.rkey), ["a", "d"]);
  assertEquals(result.records[0].valid, true);
  assertEquals(result.records[1].valid, false);
  assertEquals(result.truncated, false);
});

Deno.test("listSpaceRecords stops at the record cap", async () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    repo: DID,
    collection: COLLECTION,
    rkey: `r${i}`,
    valid: true,
    value: { i },
  }));
  let listed: { limit?: number } = {};
  const result = await listSpaceRecords(
    sourceOf(items, (_collection, options) => {
      listed = options;
    }),
    {
      repo: DID,
      collection: COLLECTION,
      maxRecords: 3,
      pageLimit: 7,
      timeoutMs: 1000,
    },
  );
  assertEquals(result.records.length, 3);
  assertEquals(result.truncated, true);
  assertEquals(listed.limit, 7);
});

Deno.test("listSpaceRecords maps timeouts and aborts to bounded errors", async () => {
  for (
    const [name, code] of [
      ["TimeoutError", "timeout"],
      ["AbortError", "aborted"],
    ] as const
  ) {
    const source: SpaceRecordSource = {
      // deno-lint-ignore require-yield
      async *listAll() {
        const error = new Error("private detail");
        error.name = name;
        throw error;
      },
    };
    const caught = await assertRejects(
      () =>
        listSpaceRecords(source, {
          repo: DID,
          collection: COLLECTION,
          timeoutMs: 1000,
        }),
      SpaceReadError,
    );
    assertEquals(caught.code, code);
    assert(!caught.message.includes("private detail"));
  }
});

Deno.test("listSpaceRecords rejects invalid identifiers before iterating", async () => {
  let called = false;
  const source = sourceOf([], () => {
    called = true;
  });
  await assertRejects(
    () => listSpaceRecords(source, { repo: "--flag", collection: COLLECTION }),
    SpaceReadError,
  );
  await assertRejects(
    () => listSpaceRecords(source, { repo: DID, collection: "--flag" }),
    SpaceReadError,
  );
  assertEquals(called, false);
});

Deno.test("delegation token provider uses the session PDS request", async () => {
  const requests: { method: string; url: string }[] = [];
  const session: SpaceSession = {
    did: DID,
    pdsUrl: "https://pds.example.com",
    makeRequest(method, url) {
      requests.push({ method, url });
      return Promise.resolve(Response.json({ token: "delegated-token" }));
    },
  };
  const token = await delegationTokenProviderForSession(session)(
    { toString: () => SPACE_URI },
    {},
  );
  assertEquals(token, "delegated-token");
  assertEquals(requests, [{
    method: "GET",
    url:
      `https://pds.example.com/xrpc/com.atproto.space.getDelegationToken?space=${
        encodeURIComponent(SPACE_URI)
      }`,
  }]);
});

Deno.test("delegation token provider never echoes server text", async () => {
  const session: SpaceSession = {
    did: DID,
    pdsUrl: "https://pds.example.com",
    makeRequest: () =>
      Promise.resolve(new Response("private server text", { status: 500 })),
  };
  const caught = await assertRejects(
    () =>
      delegationTokenProviderForSession(session)(
        { toString: () => SPACE_URI },
        {},
      ),
    SpaceReadError,
  );
  assert(!caught.message.includes("private"));
});

Deno.test("delegation token provider maps 403 to unauthorized", async () => {
  const session: SpaceSession = {
    did: DID,
    pdsUrl: "https://pds.example.com",
    makeRequest: () => Promise.resolve(new Response(null, { status: 403 })),
  };
  const caught = await assertRejects(
    () =>
      delegationTokenProviderForSession(session)(
        { toString: () => SPACE_URI },
        {},
      ),
    SpaceReadError,
  );
  assertEquals(caught.code, "unauthorized");
});

Deno.test("the real SDK reader opens the space URI offline", () => {
  const session: SpaceSession = {
    did: DID,
    pdsUrl: "https://pds.example.com",
    makeRequest: () => Promise.resolve(new Response(null, { status: 403 })),
  };
  // A space schema only needs its type and collection list to open a reader.
  const schema = {
    spaceType: SPACE_TYPE,
    collections: [],
  } as unknown as Parameters<typeof openSpaceReader>[0];
  const reader = openSpaceReader(
    schema,
    SPACE_URI as unknown as Parameters<typeof openSpaceReader>[1],
    session,
  );
  assertEquals(reader.uri, SPACE_URI);
  assertThrows(
    () =>
      openSpaceReader(
        {
          spaceType: "at.example.other",
          collections: [],
        } as unknown as Parameters<typeof openSpaceReader>[0],
        SPACE_URI as unknown as Parameters<typeof openSpaceReader>[1],
        session,
      ),
    TypeError,
  );
});
