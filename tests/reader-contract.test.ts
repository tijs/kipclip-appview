/**
 * Tests for the shared reader API contract.
 */
import { assertEquals } from "@std/assert";
import {
  READER_ACTION_NAMES,
  READER_API_VERSION,
  readerError,
  validateReaderActionRequest,
} from "../shared/reader-contract.ts";

Deno.test("the contract is versioned", () => {
  assertEquals(READER_API_VERSION, 3);
  assertEquals(READER_ACTION_NAMES, ["open", "read", "skip", "less"]);
});

Deno.test("valid action requests are accepted", () => {
  const rated = {
    rkey: "article",
    cid: "revision",
    action: "read",
    rating: "down",
  } as const;
  assertEquals(validateReaderActionRequest(rated), rated);
  assertEquals(
    validateReaderActionRequest({ cid: "cid1", rkey: "3kabc", action: "read" }),
    {
      cid: "cid1",
      rkey: "3kabc",
      action: "read",
    },
  );
  assertEquals(
    validateReaderActionRequest({
      cid: "cid2",
      rkey: "a.b_c-d:e",
      action: "less",
    }),
    {
      cid: "cid2",
      rkey: "a.b_c-d:e",
      action: "less",
    },
  );
});

Deno.test("invalid action requests are rejected", () => {
  for (
    const bad of [
      null,
      { rkey: "a", cid: "abc", action: "skip", rating: "up" },
      { rkey: "a", cid: "abc", action: "read", rating: "bad" },
      { rkey: "a", action: "read" },
      { rkey: "a", action: "read", cid: "abc", rankedAt: "oops" },
      "string",
      {},
      { rkey: "3kabc" },
      { action: "read" },
      { rkey: "", action: "read" },
      { rkey: "bad key", action: "read" },
      { rkey: "3kabc", action: "love" },
      { rkey: "3kabc", action: 5 },
    ]
  ) {
    assertEquals(validateReaderActionRequest(bad), null, JSON.stringify(bad));
  }
});

Deno.test("error bodies carry the version", () => {
  assertEquals(readerError("Not found"), {
    version: 3,
    error: "Not found",
  });
  assertEquals(readerError("Bad", "invalid_request"), {
    version: 3,
    error: "Bad",
    code: "invalid_request",
  });
});
