/**
 * Tests for the social agreement signal.
 */
import { assertEquals } from "@std/assert";
import {
  agreementWeights,
  type PersonalLabel,
  socialScores,
} from "../lib/reader/social.ts";

function labels(
  entries: [string, PersonalLabel][],
): Map<string, PersonalLabel> {
  return new Map(entries);
}

Deno.test("agreement counts shared URLs and ignores the rest", () => {
  const weights = agreementWeights(
    labels([
      ["https://a.test/", "positive"],
      ["https://b.test/", "positive"],
      ["https://c.test/", "negative"],
      ["https://x.test/", "positive"],
    ]),
    new Map([
      [
        "did:plc:one",
        new Set(["https://a.test/", "https://b.test/", "https://x.test/"]),
      ],
      ["did:plc:two", new Set(["https://c.test/", "https://y.test/"])],
    ]),
  );
  const one = weights.get("did:plc:one")!;
  assertEquals(one.shared, 3);
  assertEquals(one.agree, 3);
  assertEquals(one.weight, 4 / 5);
  const two = weights.get("did:plc:two")!;
  assertEquals(two.shared, 1);
  // Too little overlap: neutral weight.
  assertEquals(two.weight, 0.5);
});

Deno.test("a consistent disagreeing account gets a low weight", () => {
  const weights = agreementWeights(
    labels(
      Array.from(
        { length: 6 },
        (_, i) => [`https://a.test/${i}`, "negative" as PersonalLabel],
      ),
    ),
    new Map([[
      "did:plc:three",
      new Set(Array.from({ length: 6 }, (_, i) => `https://a.test/${i}`)),
    ]]),
  );
  assertEquals(weights.get("did:plc:three")!.weight, 1 / 8);
});

Deno.test("social scores average the weights of bookmarking accounts", () => {
  const weights = agreementWeights(
    labels([
      ["https://a.test/", "positive"],
      ["https://b.test/", "positive"],
      ["https://c.test/", "positive"],
    ]),
    new Map([
      [
        "did:plc:trusted",
        new Set(["https://a.test/", "https://b.test/", "https://c.test/"]),
      ],
      ["did:plc:stranger", new Set(["https://a.test/"])],
    ]),
  );
  const scores = socialScores(
    ["https://a.test/", "https://b.test/", "https://nobody.test/"],
    new Map([
      [
        "did:plc:trusted",
        new Set(["https://a.test/", "https://b.test/", "https://c.test/"]),
      ],
      ["did:plc:stranger", new Set(["https://a.test/"])],
    ]),
    weights,
  );
  assertEquals(scores.get("https://b.test/"), 0.8);
  assertEquals(scores.get("https://a.test/"), (0.8 + 0.5) / 2);
  assertEquals(scores.has("https://nobody.test/"), false);
});
