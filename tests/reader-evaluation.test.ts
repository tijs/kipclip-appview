/**
 * Tests for the offline ranker evaluation harness.
 */
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  averagePrecision,
  bootstrapMean,
  centroidScorer,
  type EvalRow,
  evaluateRanker,
  measures,
  ndcgAtK,
  parseJsonlRows,
  precisionAtK,
  recallAtK,
  rocAuc,
  timeSplits,
} from "../lib/reader/evaluation.ts";

const ORDERED = [true, false, true, true, false];

Deno.test("precision and recall at k", () => {
  assertEquals(precisionAtK(ORDERED, 3), 2 / 3);
  assertEquals(precisionAtK(ORDERED, 0), 0);
  assertEquals(precisionAtK([], 5), 0);
  assertEquals(recallAtK(ORDERED, 3), 2 / 3);
  assertEquals(recallAtK([false, false], 2), 0);
});

Deno.test("average precision over the full ranking", () => {
  assertAlmostEquals(averagePrecision(ORDERED), (1 + 2 / 3 + 3 / 4) / 3);
  assertEquals(averagePrecision([false, false]), 0);
});

Deno.test("ndcg at k is 1 for the ideal ranking", () => {
  assertEquals(ndcgAtK([true, true, false, false]), 1);
  assert(ndcgAtK(ORDERED, 5) < 1);
  assertEquals(ndcgAtK([false, false]), 0);
});

Deno.test("roc auc handles separation, reversal and ties", () => {
  assertEquals(rocAuc([true, false], [1, 0]), 1);
  assertEquals(rocAuc([true, false], [0, 1]), 0);
  assertEquals(rocAuc([true, false], [0.5, 0.5]), 0.5);
  assertEquals(rocAuc([true, true], [1, 2]), null);
});

Deno.test("measures returns every field", () => {
  const result = measures([true, false, true], [0.9, 0.1, 0.8], 3);
  assertEquals(result.p10, 2 / 3);
  assert(result.auc !== null);
  assert(result.ndcg10 > 0 && result.ndcg10 <= 1);
});

function row(
  day: string,
  id: string,
  url: string,
  label: EvalRow["label"] = "up",
): EvalRow {
  return {
    id,
    at: `${day}T10:00:00Z`,
    label,
    url,
    title: `title ${id}`,
    text: `text ${id}`,
  };
}

Deno.test("time splits are chronological and exclude the test day's URLs", () => {
  const rows = [
    row("2026-01-01", "a", "https://a.test/"),
    row("2026-01-02", "b", "https://b.test/"),
    row("2026-01-02", "c", "https://a.test/"),
    row("2026-01-03", "d", "https://d.test/"),
  ];
  const splits = timeSplits(rows, { minTrain: 0, minTest: 1 });
  assertEquals(splits.map((split) => split.day), [
    "2026-01-01",
    "2026-01-02",
    "2026-01-03",
  ]);
  const second = splits[1];
  // The 2026-01-02 test day holds b and c (c reuses a's URL): a is excluded
  // from train because its URL appears in the test day.
  assertEquals(second.test.map((entry) => entry.id).sort(), ["b", "c"]);
  assertEquals(second.train.map((entry) => entry.id), []);
});

Deno.test("time splits honour the minimum sizes", () => {
  const rows = [
    row("2026-01-01", "a", "https://a.test/"),
    row("2026-01-02", "b", "https://b.test/"),
  ];
  assertEquals(timeSplits(rows, { minTrain: 40, minTest: 10 }), []);
});

Deno.test("jsonl parsing drops malformed lines and keeps the latest duplicate", () => {
  const lines = [
    JSON.stringify(row("2026-01-01", "a", "https://a.test/?utm_source=x")),
    JSON.stringify(row("2026-01-02", "b", "https://a.test/", "down")),
    "{not json",
    JSON.stringify({
      ...row("2026-01-01", "c", "https://c.test/"),
      label: "maybe",
    }),
    JSON.stringify({ ...row("2026-01-01", "d", "not a url") }),
  ].join("\n");
  const { rows, rejected } = parseJsonlRows(lines);
  assertEquals(rejected, 3);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].id, "b");
  assertEquals(rows[0].label, "down");
});

Deno.test("centroid scorer prefers terms from positive training rows", () => {
  const train = [
    {
      ...row("2026-01-01", "a", "https://a.test/"),
      text: "swift concurrency actor",
    },
    {
      ...row("2026-01-01", "b", "https://b.test/"),
      text: "swift optionals generics",
    },
    {
      ...row("2026-01-01", "c", "https://c.test/", "down"),
      text: "stock market earnings",
    },
    {
      ...row("2026-01-01", "d", "https://d.test/", "down"),
      text: "investment portfolio stocks",
    },
  ];
  const scorer = centroidScorer(train);
  const swift = scorer({
    id: "x",
    at: "",
    url: "",
    title: "Swift actors",
    text: "",
  });
  const stocks = scorer({
    id: "y",
    at: "",
    url: "",
    title: "Stock portfolio",
    text: "",
  });
  assert(swift > stocks);
});

Deno.test("evaluateRanker reports one result per split", () => {
  const rows: EvalRow[] = [];
  for (let day = 1; day <= 3; day++) {
    for (let i = 0; i < 4; i++) {
      rows.push(
        row(
          `2026-01-0${day}`,
          `d${day}-${i}`,
          `https://example.test/${day}/${i}`,
          i % 2 ? "down" : "up",
        ),
      );
    }
  }
  const { results, summary } = evaluateRanker(rows, centroidScorer, {
    minTrain: 4,
    minTest: 2,
  });
  assertEquals(results.length, 2);
  assertEquals(summary.splits, 2);
  assert(summary.p10.mean >= 0 && summary.p10.mean <= 1);
});

Deno.test("bootstrap mean is deterministic for a seed", () => {
  const values = [0.1, 0.2, 0.3, 0.4, 0.5];
  assertEquals(
    bootstrapMean(values, { seed: 3 }),
    bootstrapMean(values, { seed: 3 }),
  );
  const interval = bootstrapMean(values, { seed: 3 });
  assert(interval.low <= interval.high);
});
