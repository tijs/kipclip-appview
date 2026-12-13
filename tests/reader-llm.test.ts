/**
 * Tests for the llama.cpp scorer adapter.
 */
import { assertEquals, assertRejects } from "@std/assert";
import { createLlamaScorer } from "../lib/reader/llm.ts";
import { RankerError } from "../lib/reader/ranking.ts";

function fakeFetch(content: string | null, status = 200) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : {},
    });
    const body = content === null
      ? {}
      : { choices: [{ message: { role: "assistant", content } }] };
    return Promise.resolve(Response.json(body, { status }));
  }) as typeof globalThis.fetch;
  return { fetchImpl, calls };
}

Deno.test("the scorer sends a bounded chat request and parses JSON", async () => {
  const { fetchImpl, calls } = fakeFetch(
    'Sure: {"score": 73, "tags": ["swift"]}',
  );
  const scorer = createLlamaScorer({
    server: "http://127.0.0.1:8093/",
    model: "qwen3-1.7b",
    fetch: fetchImpl,
  });
  const result = await scorer.score("rank this");
  assertEquals(result.score, 73);
  assertEquals(result.tags, ["swift"]);
  assertEquals(calls[0].url, "http://127.0.0.1:8093/v1/chat/completions");
  assertEquals(calls[0].body.temperature, 0);
  assertEquals(calls[0].body.model, "qwen3-1.7b");
  assertEquals(
    (calls[0].body.chat_template_kwargs as Record<string, unknown>)
      .enable_thinking,
    false,
  );
});

Deno.test("server failures are bounded and never echo text", async () => {
  const { fetchImpl } = fakeFetch("private server detail", 500);
  const scorer = createLlamaScorer({ server: "http://x", fetch: fetchImpl });
  const error = await assertRejects(() => scorer.score("p"), RankerError);
  assertEquals(error.code, "unavailable");
  assertEquals(error.message.includes("private"), false);
});

Deno.test("an empty or malformed response is an invalid error", async () => {
  for (const content of [null, "", "no json here"]) {
    const { fetchImpl } = fakeFetch(content);
    const scorer = createLlamaScorer({ server: "http://x", fetch: fetchImpl });
    const error = await assertRejects(() => scorer.score("p"), RankerError);
    assertEquals(error.code, "invalid");
  }
});

Deno.test("an unreachable server is unavailable", async () => {
  const fetchImpl =
    (() => Promise.reject(new TypeError("offline"))) as typeof globalThis.fetch;
  const scorer = createLlamaScorer({ server: "http://x", fetch: fetchImpl });
  const error = await assertRejects(() => scorer.score("p"), RankerError);
  assertEquals(error.code, "unavailable");
});
