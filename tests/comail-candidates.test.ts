/**
 * Tests for newsletter candidate extraction.
 */
import { assertEquals } from "@std/assert";
import {
  extractCandidates,
  type MailParts,
  MAX_CANDIDATES,
  newsletterCandidates,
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

Deno.test("only an opted-in Sill digest qualifies without list headers", async () => {
  const senders = ["noreply@e.sill.social"];
  const digest = {
    from: { address: "noreply@E.SILL.social", name: "Sill" },
    subject: "Your Sill Daily Digest",
    newsletter: false,
    html: '<a href="https://sill.social/digest/private">View</a>',
    text:
      "https://sill.social/settings/subscription https://sill.social/links https://example.org/article",
  };
  assertEquals(await newsletterCandidates(digest, senders), [{
    url: "https://example.org/article",
    title: "",
  }]);
  assertEquals(await newsletterCandidates(digest, []), []);
  assertEquals(
    await newsletterCandidates({
      ...digest,
      subject: "Sill Email Change Notification",
    }, senders),
    [],
  );
  assertEquals(
    await newsletterCandidates({ ...digest, html: "" }, senders),
    [],
  );
  const other = {
    ...digest,
    from: { name: "Lab Notes", address: "noreply@labnotes.org" },
  };
  const enabled = [other.from.address];
  assertEquals(await newsletterCandidates(other, enabled), []);
  assertEquals(
    await newsletterCandidates(
      { ...other, subject: "Secure sign in link" },
      enabled,
    ),
    [],
  );
  assertEquals(
    (await newsletterCandidates({ ...other, newsletter: true }, enabled))
      .length,
    1,
  );
  assertEquals(
    await newsletterCandidates({ ...other, newsletter: true }, senders),
    [],
  );
});

Deno.test("Substack wrappers yield only direct article links, without network requests", async () => {
  async function wrap(link: string) {
    const stream = new Blob([new URLSearchParams({ l: link }).toString()])
      .stream().pipeThrough(new CompressionStream("deflate"));
    return "https://email.mg-d1.substack.com/c/" +
      (await new Response(stream).bytes()).toBase64({
        alphabet: "base64url",
        omitPadding: true,
      });
  }
  const address = "news@substack.com";
  const urls = await Promise.all(
    [
      "https://example.org/story?utm_source=email",
      "https://example.org/story",
      "https://example.org/verify",
      "https://example.org/story?token=private",
      "https://news.substack.com/action/confirm",
      "https://substack.com/app/x",
      "https://example.org/" + "x".repeat(18000),
      "javascript:alert(1)",
    ].map(wrap),
  );
  urls.push("https://email.mg-d1.substack.com/c/broken");
  assertEquals(
    await newsletterCandidates({
      from: { address, name: "News" },
      subject: "Issue",
      newsletter: true,
      text: urls.join(" "),
      html: "",
    }, [address]),
    [{ url: "https://example.org/story", title: "" }],
  );
});

Deno.test("Sill cards keep the article photo and summary separate from digest navigation and avatars", async () => {
  const address = "noreply@e.sill.social";
  const digest = {
    subject: "Your Sill Daily Digest",
    newsletter: false,
    from: { address, name: "Sill" },
    text: "https://sill.social/digest/1",
    html: "",
  };
  const withImage = (img: string) =>
    newsletterCandidates({
      ...digest,
      html:
        `<img src="https://tracking.test/open.jpg"><a href="https://news.test/story"><table><tr><td>${img}<p>news.test</p><h2>Ideas &amp; <b>examples</b></h2><p>A useful <em>summary</em>.</p><p><span>3 shares</span></p></td></tr></table></a><img src="https://cdn.test/avatar.png">`,
    }, [address]);
  assertEquals(
    await withImage('<img src="https://cdn.test/cover.jpg?w=500&amp;h=300">'),
    [{
      url: "https://news.test/story",
      title: "Ideas & examples",
      description: "A useful summary.",
      image: "https://cdn.test/cover.jpg?w=500&h=300",
    }],
  );
  for (
    const img of [
      "",
      '<img width="1" src="https://cdn.test/open.jpg">',
      '<img src="javascript:bad">',
      '<img src="https://localhost/a.jpg">',
      '<img src="https://cdn.test/cover.jpg?token=private">',
    ]
  ) {
    assertEquals((await withImage(img))[0].image, undefined);
  }
});

Deno.test("Sill nested gift links keep the outer article URL, summary and photo without swallowing adjacent cards", async () => {
  const address = "noreply@e.sill.social";
  const articles = await newsletterCandidates({
    subject: "Your Sill Daily Digest",
    newsletter: false,
    from: { address, name: "Sill" },
    text: "https://sill.social/digest/1",
    html:
      `<a href="https://news.test/story"><table><tr><td><img src="https://cdn.test/story.jpg">
      <p>News<!-- --> <a href="https://news.test/gift?secret=private">(gift link)</a></p>
      <h2>Full headline</h2><p>Real summary.</p></td></tr></table></a>
      <a href="https://other.test/next"><h2>Next</h2><p>Other summary.</p></a>`,
  }, [address]);
  assertEquals(articles, [
    {
      url: "https://news.test/story",
      title: "Full headline",
      description: "Real summary.",
      image: "https://cdn.test/story.jpg",
    },
    {
      url: "https://other.test/next",
      title: "Next",
      description: "Other summary.",
    },
  ]);
});

Deno.test("inline links use only their own sentence as private context and skip contact details and navigation", async () => {
  const address = "news@example.test";
  const articles = await newsletterCandidates({
    subject: "Issue",
    newsletter: true,
    from: { address, name: "Editor" },
    text: "",
    html:
      `<p>Hello. We work with <a href="https://one.test/a">AI</a> and <a href="https://two.test/b">design</a> teams. More later.</p>
    <p>Email me@example.test to learn about <a href="https://three.test/c">events</a>.</p>
    <p hidden>This is hidden context for <a href="https://five.test/e">news</a>.</p>
    <p><a href="https://four.test/d">Next</a></p>`,
  }, [address]);
  assertEquals(articles.map((a) => a.description), [
    "“We work with AI and design teams.”",
    "“We work with AI and design teams.”",
    undefined,
    undefined,
    undefined,
  ]);
});
