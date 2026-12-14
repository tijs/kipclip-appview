import { embed } from "../lib/reader/embed.ts";
import { createLlamaScorer } from "../lib/reader/llm.ts";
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
  centroidScorer,
  isPositive,
  measures,
  parseJsonlRows,
  timeSplits,
} from "../lib/reader/evaluation.ts";
import {
  AnchorIndex,
  buildExampleBank,
  buildRankPrompt,
} from "../lib/reader/ranking.ts";

function arg(name: string): string | undefined {
  const index = Deno.args.indexOf(`--${name}`);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const rowsPath = arg("rows");
const server = arg("server") ?? "http://127.0.0.1:8093";
const model = arg("model") ?? "qwen3-1.7b";
const k = Number(arg("k") ?? 10);
const maxSplits = Number(arg("max-splits") ?? 2);
const maxTest = Number(arg("max-test") ?? 30);
if (!rowsPath) {
  console.error(
    "usage: llm-bench --rows <rows.jsonl> [--server URL] [--model name]",
  );
  Deno.exit(2);
}

const scorer = createLlamaScorer({ server, model });
const { rows, rejected } = parseJsonlRows(await Deno.readTextFile(rowsPath));
const splits = timeSplits(rows).slice(-maxSplits);
console.log(
  `model ${model}: rows ${rows.length} (${rejected} rejected), splits ${splits.length}`,
);

let failures = 0;
const p10: number[] = [];
const aps: number[] = [];
for (const split of splits) {
  const training = split.train.map((r) => ({ ...r, text: r.title }));
  const index = new AnchorIndex(buildExampleBank(training), embed);
  const baseline = centroidScorer(training);
  const reference: number[] = [];
  const labels: boolean[] = [];
  const scores: number[] = [];
  for (const row of split.test.slice(0, maxTest)) {
    const item = {
      id: row.id,
      title: row.title,
      url: row.url,
      source: new URL(row.url).hostname,
      excerpt: row.title,
    };
    const prompt = buildRankPrompt({
      summary: "",
      anchors: index.retrieve(item),
      item,
    });
    try {
      scores.push((await scorer.score(prompt)).score);
      reference.push(baseline({ ...item, at: row.at, text: row.title }));
      labels.push(isPositive(row.label));
    } catch {
      failures++;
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
    baseline: measures(labels, reference, k),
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

if (failures || !splits.length) Deno.exitCode = 1;
