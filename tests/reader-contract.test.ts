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
  assertEquals(READER_API_VERSION, 1);
  assertEquals(READER_ACTION_NAMES, ["open", "read", "skip", "less"]);
});

Deno.test("valid action requests are accepted", () => {
  assertEquals(validateReaderActionRequest({ rkey: "3kabc", action: "read" }), {
    rkey: "3kabc",
    action: "read",
  });
  assertEquals(
    validateReaderActionRequest({ rkey: "a.b_c-d:e", action: "less" }),
    {
      rkey: "a.b_c-d:e",
      action: "less",
    },
  );
});

Deno.test("invalid action requests are rejected", () => {
  for (
    const bad of [
      null,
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
    version: 1,
    error: "Not found",
  });
  assertEquals(readerError("Bad", "invalid_request"), {
    version: 1,
    error: "Bad",
    code: "invalid_request",
  });
});
