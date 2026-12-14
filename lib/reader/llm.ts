/**
 * LLM scorer backed by a local llama.cpp server.
 *
 * The server owns the model and the chat template; this adapter only sends the
 * bounded ranking prompt and validates the JSON that comes back. Article text
 * is untrusted input and is never executed.
 */
import {
  parseRankResponse,
  RankerError,
  type RankResponse,
} from "./ranking.ts";

export const DEFAULT_MAX_TOKENS = 256;
export const DEFAULT_TIMEOUT_MS = 120_000;

export interface LlamaScorerOptions {
  /** Base URL of llama-server, e.g. http://127.0.0.1:8093 */
  server: string;
  /** Model id used in cache keys and logs. */
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface LlamaScorer {
  modelId: string;
  score: (prompt: string) => Promise<RankResponse>;
}

/**
 * Build a scorer that calls `POST /v1/chat/completions` with temperature 0 and
 * thinking disabled. Errors are bounded: no server text is echoed.
 */
export function createLlamaScorer({
  server,
  model = "qwen3-1.7b",
  maxTokens = DEFAULT_MAX_TOKENS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetch: fetchImpl = globalThis.fetch,
}: LlamaScorerOptions): LlamaScorer {
  const base = server.replace(/\/+$/, "");
  const score = async (prompt: string): Promise<RankResponse> => {
    let response: Response;
    try {
      response = await fetchImpl(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
          max_tokens: maxTokens,
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError") {
        throw new RankerError("unavailable", "model server timed out");
      }
      throw new RankerError("unavailable", "model server is unreachable");
    }
    if (!response.ok) {
      throw new RankerError(
        "unavailable",
        `model server failed (${response.status})`,
      );
    }
    const body = await response.json().catch(() => null);
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new RankerError("invalid", "model response was empty");
    }
    return parseRankResponse(content);
  };
  return { modelId: model, score };
}
