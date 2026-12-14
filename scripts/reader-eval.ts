/**
 * Evaluate rankers on an exported JSONL of labeled articles.
 *
 * Usage:
 *   deno run --allow-read scripts/reader-eval.ts --rows rows.jsonl [--k 10] [--json]
 *
 * The export is produced from the recommender history outside this repository;
 * no personal data is committed. The lexical centroid ranker is the built-in
 * baseline; new rankers plug into the same `evaluateRanker` entry point.
 */
import {
  bootstrapMean,
  centroidScorer,
  evaluateRanker,
  parseJsonlRows,
} from "../lib/reader/evaluation.ts";

function arg(name: string): string | undefined {
  const index = Deno.args.indexOf(`--${name}`);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const path = arg("rows");
if (!path) {
  console.error("usage: reader-eval --rows <rows.jsonl> [--k 10] [--json]");
  Deno.exit(2);
}
const k = Number(arg("k") ?? 10);
if (!Number.isInteger(k) || k < 1) {
  console.error("--k must be a positive integer");
  Deno.exit(2);
}

const source = await Deno.readTextFile(path);
const { rows, rejected } = parseJsonlRows(source);
if (!rows.length) {
  console.error(`no usable rows in ${path} (${rejected} rejected)`);
  Deno.exit(1);
}

const { results, summary } = evaluateRanker(rows, centroidScorer, { k });
if (Deno.args.includes("--json")) {
  console.log(
    JSON.stringify({ rows: rows.length, rejected, summary, results }, null, 2),
  );
} else {
  console.log(
    `rows ${rows.length} (${rejected} rejected), splits ${summary.splits}, k ${k}`,
  );
  for (const [name, value] of Object.entries(summary)) {
    if (name === "splits" || name === "auc") continue;
    const metric = value as { mean: number; std: number };
    const interval = bootstrapMean(
      results.map((result) => result.measures[name as "p10"]),
    );
    console.log(
      `${name.padEnd(6)} ${metric.mean.toFixed(3)} ± ${metric.std.toFixed(3)}` +
        `  95% CI [${interval.low.toFixed(3)}, ${interval.high.toFixed(3)}]`,
    );
  }
  if (summary.auc.n) {
    console.log(
      `auc    ${summary.auc.mean.toFixed(3)} ± ${
        summary.auc.std.toFixed(3)
      } (n=${summary.auc.n})`,
    );
  }
}
