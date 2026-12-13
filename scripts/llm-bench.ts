/**
 * LLM benchmark for the news reader ranker.
 *
 * Runs a local llama.cpp server and scores the test day of each time split
 * with the same prompt the ranker uses, then reports the ranking measures.
 *
 *   deno run -A scripts/llm-bench.ts --rows rows.jsonl \
 *     --model qwen3-0.6b --server http://127.0.0.1:8091 [--k 10] \
 *     [--max-splits 2] [--max-test 6]
 *
 * The rows export is produced outside the repository; no personal data is
 * committed.
 */
import {
  isPositive,
  measures,
  parseJsonlRows,
  timeSplits,
} from "../lib/reader/evaluation.ts";
import {
  AnchorIndex,
  buildExampleBank,
  buildRankPrompt,
  type Embedder,
  parseRankResponse,
} from "../lib/reader/ranking.ts";

function arg(name: string): string | undefined {
  const index = Deno.args.indexOf(`--${name}`);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const rowsPath = arg("rows");
const server = arg("server") ?? "http://127.0.0.1:8091";
const model = arg("model") ?? server;
const k = Number(arg("k") ?? 10);
const maxSplits = Number(arg("max-splits") ?? 2);
const maxTest = Number(arg("max-test") ?? 6);
if (!rowsPath) {
  console.error(
    "usage: llm-bench --rows <rows.jsonl> [--server URL] [--model name]",
  );
  Deno.exit(2);
}

/** Deterministic hashed bag-of-words embedding (no model download). */
const embed: Embedder = (text) => {
  const vector = new Array<number>(256).fill(0);
  for (const token of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    vector[hash % vector.length] += 1;
  }
  return vector;
};

async function score(prompt: string): Promise<number> {
  const response = await fetch(`${server}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      max_tokens: 256,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!response.ok) throw new Error(`server ${response.status}`);
  const body = await response.json();
  const content = String(body?.choices?.[0]?.message?.content ?? "");
  try {
    return parseRankResponse(content).score;
  } catch (error) {
    console.error("invalid output", {
      length: content.length,
      head: content.slice(0, 120),
    });
    throw error;
  }
}

const { rows, rejected } = parseJsonlRows(await Deno.readTextFile(rowsPath));
const splits = timeSplits(rows).slice(-maxSplits);
console.log(
  `model ${model}: rows ${rows.length} (${rejected} rejected), splits ${splits.length}`,
);

let failures = 0;
const p10: number[] = [];
const aps: number[] = [];
for (const split of splits) {
  const index = new AnchorIndex(buildExampleBank(split.train), embed);
  const labels: boolean[] = [];
  const scores: number[] = [];
  for (const row of split.test.slice(0, maxTest)) {
    const prompt = buildRankPrompt({
      summary: "",
      anchors: index.retrieve(row, { positive: 3, negative: 3 }),
      item: row,
    });
    try {
      scores.push(await score(prompt));
      labels.push(isPositive(row.label));
    } catch (error) {
      failures++;
      console.error(`skip ${row.id}: ${(error as Error).message}`);
    }
  }
  const result = measures(labels, scores, k);
  if (scores.length) {
    p10.push(result.p10);
    aps.push(result.ap);
  }
  console.log(JSON.stringify({
    model,
    day: split.day,
    train: split.train.length,
    scored: scores.length,
    ...result,
  }));
}
const mean = (values: number[]) =>
  values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : 0;
console.log(JSON.stringify({
  model,
  failures,
  meanP10: mean(p10),
  meanAP: mean(aps),
}));
