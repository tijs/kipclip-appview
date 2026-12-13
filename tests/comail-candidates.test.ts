/**
 * Tests for newsletter candidate extraction.
 */
import { assertEquals } from "@std/assert";
import {
  extractCandidates,
  type MailParts,
  MAX_CANDIDATES,
} from "../lib/comail/candidates.ts";

const mail = (parts: Partial<MailParts>): MailParts => ({
  subject: "Issue",
  ...parts,
});

Deno.test("anchors become normalized candidates with their text", () => {
  const result = extractCandidates(mail({
    html: `
      <a href="https://example.com/post?utm_source=news">A <b>great</b> post</a>
      <a href="https://example.com/post">Duplicate</a>
      <a href="https://other.test/x">Other</a>
    `,
  }));
  assertEquals(result, [
    { url: "https://example.com/post", title: "A great post" },
    { url: "https://other.test/x", title: "Other" },
  ]);
});

Deno.test("unsubscribe, social, image and file links are dropped", () => {
  const result = extractCandidates(mail({
    html: `
      <a href="https://example.com/unsubscribe">Unsubscribe</a>
      <a href="https://twitter.com/someone">Twitter</a>
      <a href="https://github.com/org/repo">Repo</a>
      <img src="https://example.com/tracker.png">
      <a href="https://example.com/style.css">CSS</a>
      <a href="https://example.com/preferences">Preferences</a>
      <a href="https://example.com/real-article">Real</a>
    `,
  }));
  assertEquals(result.map((entry) => entry.url), [
    "https://example.com/real-article",
  ]);
});

Deno.test("relative links resolve against the base URL", () => {
  const result = extractCandidates(
    mail({ html: '<a href="/path/article">Relative</a>' }),
    { baseUrl: "https://example.com/newsletter/" },
  );
  assertEquals(result, [{
    url: "https://example.com/path/article",
    title: "Relative",
  }]);
});

Deno.test("plain-text URLs are extracted after HTML", () => {
  const result = extractCandidates(mail({
    html: '<a href="https://a.test/one">One</a>',
    text: "Read more: https://b.test/two and https://a.test/one",
  }));
  assertEquals(result.map((entry) => entry.url), [
    "https://a.test/one",
    "https://b.test/two",
  ]);
});

Deno.test("a title hint fills in for a URL first seen bare", () => {
  const result = extractCandidates(mail({
    text: "https://a.test/one",
    html: '<a href="https://a.test/one">Titled later</a>',
  }));
  assertEquals(result, [{ url: "https://a.test/one", title: "Titled later" }]);
});

Deno.test("non-http schemes and malformed URLs are ignored", () => {
  const result = extractCandidates(mail({
    html: `
      <a href="mailto:hi@example.com">Mail</a>
      <a href="javascript:alert(1)">JS</a>
      <a href="not-a-url">Nope</a>
      <a href="https://ok.test/fine">Fine</a>
    `,
  }));
  assertEquals(result.map((entry) => entry.url), ["https://ok.test/fine"]);
});

Deno.test("the candidate list is capped", () => {
  const html = Array.from(
    { length: MAX_CANDIDATES + 20 },
    (_, i) => `<a href="https://example.test/${i}">${i}</a>`,
  ).join("");
  assertEquals(extractCandidates(mail({ html })).length, MAX_CANDIDATES);
});
