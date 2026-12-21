import "../runtime/deno/install.ts";
/**
 * Tests for bookmark CRUD operations.
 * Uses mock session and fetch to avoid network calls.
 */

import "./test-setup.ts";

import { assertEquals, assertExists } from "@std/assert";
import { app } from "../main.ts";
import { parseBookmarkFile } from "../lib/import-parsers.ts";
import { initOAuth } from "../lib/oauth-config.ts";
import { setTestSessionProvider } from "../lib/session.ts";
import { getAnnotation } from "../mirror/queries.ts";
import {
  createHtmlResponse,
  createMockSessionResult,
  createPdsResponse,
  createRecordResponse,
  listRecordsResponse,
} from "./test-helpers.ts";

// Initialize OAuth with test URL
initOAuth(new URL("https://kipclip.com"));
const handler = app.handler();

// Store original fetch
const originalFetch = globalThis.fetch;

// Helper to set up mock fetch for metadata extraction
function mockGlobalFetch(responses: Map<string, Response>) {
  globalThis.fetch = (
    input: RequestInfo | URL,
    _init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;

    for (const [pattern, response] of responses) {
      if (url.includes(pattern)) {
        return Promise.resolve(response.clone());
      }
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

// Restore original fetch after each test
function restoreFetch() {
  globalThis.fetch = originalFetch;
}

Deno.test("GET /api/bookmarks/export requires authentication", async () => {
  const response = await handler(
    new Request("https://kipclip.com/api/bookmarks/export"),
  );
  assertEquals(response.status, 401);
});

Deno.test("GET /api/bookmarks/export downloads all pages as importable HTML", async () => {
  const createdAt = "2026-12-01T10:00:00.000Z";
  const subject = "https://example.com/?a=1&b=2";
  const title = 'Café & "notes" <script>\r\nSecond line';
  const tags = ["Research & writing", "café"];
  const first = {
    uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/first",
    value: { subject, tags, createdAt },
  };
  const last = {
    uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/last",
    value: { subject: "https://example.com/last", createdAt },
  };
  const unsafe = {
    uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/unsafe",
    value: { subject: "javascript:alert(1)", createdAt },
  };

  setTestSessionProvider(() =>
    Promise.resolve(createMockSessionResult({
      pdsResponses: new Map([
        [
          "cursor=next",
          createPdsResponse({ records: [last, unsafe] }),
        ],
        [
          "collection=community.lexicon.bookmarks.bookmark",
          createPdsResponse({ records: [first], cursor: "next" }),
        ],
        [
          "collection=com.kipclip.annotation",
          createPdsResponse({
            records: [{
              uri: "at://did:plc:test123/com.kipclip.annotation/first",
              value: { subject: first.uri, title },
            }],
          }),
        ],
      ]),
    }))
  );

  try {
    const response = await handler(
      new Request("https://kipclip.com/api/bookmarks/export"),
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("cache-control"), "private, no-store");
    assertEquals(
      response.headers.get("content-disposition"),
      'attachment; filename="kipclip-bookmarks.html"',
    );
    const html = await response.text();
    assertEquals(html.includes("<script>"), false);
    assertEquals(html.includes("javascript:"), false);
    assertEquals(html.includes("\r"), false);
    assertEquals(parseBookmarkFile(html), {
      format: "netscape",
      bookmarks: [
        { url: subject, title, createdAt, tags },
        {
          url: last.value.subject,
          title: last.value.subject,
          createdAt,
          tags: [],
        },
      ],
    });
  } finally {
    setTestSessionProvider(null);
  }
});

Deno.test("GET /api/bookmarks/export refuses incomplete PDS reads", async () => {
  for (
    const failedPage of ["cursor=next", "collection=com.kipclip.annotation"]
  ) {
    const pdsResponses = new Map([
      ["cursor=next", createPdsResponse({ records: [] })],
      [
        "collection=community.lexicon.bookmarks.bookmark",
        createPdsResponse({ records: [], cursor: "next" }),
      ],
      [
        "collection=com.kipclip.annotation",
        createPdsResponse({ records: [] }),
      ],
    ]);
    pdsResponses.set(failedPage, new Response(null, { status: 503 }));
    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const response = await handler(
        new Request("https://kipclip.com/api/bookmarks/export"),
      );
      assertEquals(response.status, 502);
      assertEquals(response.headers.has("content-disposition"), false);
    } finally {
      setTestSessionProvider(null);
    }
  }
});

Deno.test({
  name: "POST /api/bookmarks - creates bookmark with enriched metadata",
  async fn() {
    // Set up mock session with PDS responses
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("createRecord", createRecordResponse("abc123", "cid456"));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    // Mock fetch for URL metadata extraction
    mockGlobalFetch(
      new Map([
        [
          "example.com",
          createHtmlResponse({
            title: "Example Page",
            description: "A test page",
            favicon: "/icon.png",
          }),
        ],
      ]),
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/page", title: "  " }),
      });

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
      assertExists(body.bookmark);
      assertEquals(body.bookmark.subject, "https://example.com/page");
      assertEquals(body.bookmark.title, "Example Page");
      assertEquals(body.bookmark.description, "A test page");
      assertEquals(body.bookmark.tags, []);
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - returns 400 for missing URL",
  async fn() {
    setTestSessionProvider(() => Promise.resolve(createMockSessionResult()));

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      const res = await handler(req);
      assertEquals(res.status, 400);

      const body = await res.json();
      assertEquals(body.error, "URL is required");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - returns 400 for invalid URL format",
  async fn() {
    setTestSessionProvider(() => Promise.resolve(createMockSessionResult()));

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "not-a-valid-url" }),
      });

      const res = await handler(req);
      assertEquals(res.status, 400);

      const body = await res.json();
      assertEquals(body.error, "Invalid URL format");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - returns 400 for non-HTTP URL",
  async fn() {
    setTestSessionProvider(() => Promise.resolve(createMockSessionResult()));

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "ftp://example.com/file" }),
      });

      const res = await handler(req);
      assertEquals(res.status, 400);

      const body = await res.json();
      assertEquals(body.error, "Only HTTP(S) URLs are supported");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "GET /api/bookmarks - lists user bookmarks",
  async fn() {
    const mockBookmarks = [
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/abc",
        cid: "cid1",
        value: {
          subject: "https://example.com/page1",
          createdAt: "2025-01-01T00:00:00.000Z",
          tags: ["work"],
          $enriched: {
            title: "Page One",
            description: "First page",
          },
        },
      },
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/def",
        cid: "cid2",
        value: {
          subject: "https://example.com/page2",
          createdAt: "2025-01-02T00:00:00.000Z",
          tags: [],
          $enriched: {
            title: "Page Two",
          },
        },
      },
    ];

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse(mockBookmarks));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks");
      const res = await handler(req);

      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.bookmarks.length, 2);
      // Sorted by createdAt descending — newer first
      assertEquals(body.bookmarks[0].title, "Page Two");
      assertEquals(body.bookmarks[1].title, "Page One");
      assertEquals(body.bookmarks[1].tags, ["work"]);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "GET /api/bookmarks - returns empty array when no bookmarks",
  async fn() {
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse([]));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks");
      const res = await handler(req);

      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.bookmarks, []);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "DELETE /api/bookmarks/:rkey - deletes bookmark",
  async fn() {
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("deleteRecord", createPdsResponse({ success: true }));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks/abc123", {
        method: "DELETE",
      });

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "PATCH /api/bookmarks/:rkey - updates bookmark tags",
  async fn() {
    const existingRecord = {
      uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/abc",
      cid: "cid1",
      value: {
        subject: "https://example.com/page",
        createdAt: "2025-01-01T00:00:00.000Z",
        tags: [],
        $enriched: {
          title: "Original Title",
          description: "Original description",
        },
      },
    };

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("getRecord", createPdsResponse(existingRecord));
    pdsResponses.set(
      "putRecord",
      createPdsResponse({
        uri: existingRecord.uri,
        cid: "newcid",
      }),
    );

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks/abc", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: ["work", "important"] }),
      });

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
      assertEquals(body.bookmark.tags, ["work", "important"]);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "PATCH /api/bookmarks/:rkey - returns 400 for invalid tags",
  async fn() {
    setTestSessionProvider(() => Promise.resolve(createMockSessionResult()));

    try {
      const req = new Request("https://kipclip.com/api/bookmarks/abc", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: "not-an-array" }),
      });

      const res = await handler(req);
      assertEquals(res.status, 400);

      const body = await res.json();
      assertEquals(body.error, "Tags must be an array");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - creates bookmark with tags",
  async fn() {
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("createRecord", createRecordResponse("abc123", "cid456"));
    pdsResponses.set("listRecords", listRecordsResponse([]));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    mockGlobalFetch(
      new Map([
        [
          "example.com",
          createHtmlResponse({
            title: "Example Page",
            description: "A test page",
          }),
        ],
      ]),
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://example.com/page",
          tags: ["work", "important"],
        }),
      });

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
      assertExists(body.bookmark);
      assertEquals(body.bookmark.tags, ["work", "important"]);
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - creates bookmark without tags (backward compat)",
  async fn() {
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("createRecord", createRecordResponse("abc123", "cid456"));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    mockGlobalFetch(
      new Map([
        ["example.com", createHtmlResponse({ title: "Test" })],
      ]),
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/page" }),
      });

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
      assertEquals(body.bookmark.tags, []);
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - returns 400 for invalid tags type",
  async fn() {
    setTestSessionProvider(() => Promise.resolve(createMockSessionResult()));

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://example.com/page",
          tags: "not-an-array",
        }),
      });

      const res = await handler(req);
      assertEquals(res.status, 400);

      const body = await res.json();
      assertEquals(body.error, "Tags must be an array");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks - handles PDS error gracefully",
  async fn() {
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set(
      "createRecord",
      new Response("Internal Server Error", { status: 500 }),
    );

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    // Mock fetch for metadata (still needs to work)
    mockGlobalFetch(
      new Map([
        ["example.com", createHtmlResponse({ title: "Test" })],
      ]),
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/page" }),
      });

      const res = await handler(req);
      assertEquals(res.status, 500);

      const body = await res.json();
      assertExists(body.error);
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

// ============================================================================
// Check Duplicates
// ============================================================================

Deno.test({
  name:
    "POST /api/bookmarks/check-duplicates - matches when only UTM params differ",
  async fn() {
    const mockBookmarks = [
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/abc",
        cid: "cid1",
        value: {
          subject: "https://example.com/article?utm_source=twitter",
          createdAt: "2025-01-01T00:00:00.000Z",
          tags: ["news"],
          $enriched: { title: "Example Article" },
        },
      },
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/def",
        cid: "cid2",
        value: {
          subject: "https://other.com/page",
          createdAt: "2025-01-02T00:00:00.000Z",
          tags: [],
          $enriched: { title: "Other Page" },
        },
      },
    ];

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse(mockBookmarks));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/check-duplicates",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: "https://example.com/article?utm_source=google",
          }),
        },
      );

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.duplicates.length, 1);
      assertEquals(
        body.duplicates[0].subject,
        "https://example.com/article?utm_source=twitter",
      );
      assertEquals(body.duplicates[0].title, "Example Article");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name:
    "POST /api/bookmarks/check-duplicates - does not match on differing meaningful params",
  async fn() {
    const mockBookmarks = [
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/abc",
        cid: "cid1",
        value: {
          subject: "https://example.com/article?page=1",
          createdAt: "2025-01-01T00:00:00.000Z",
          tags: ["news"],
          $enriched: { title: "Example Article" },
        },
      },
    ];

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse(mockBookmarks));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/check-duplicates",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: "https://example.com/article?page=2",
          }),
        },
      );

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.duplicates.length, 0);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name:
    "POST /api/bookmarks/check-duplicates - matches param-free URL against UTM-tagged input",
  async fn() {
    const mockBookmarks = [
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/abc",
        cid: "cid1",
        value: {
          subject: "https://example.com/page",
          createdAt: "2025-01-01T00:00:00.000Z",
          tags: [],
          $enriched: { title: "Page" },
        },
      },
    ];

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse(mockBookmarks));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/check-duplicates",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: "https://example.com/page?utm_source=google",
          }),
        },
      );

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.duplicates.length, 1);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name:
    "POST /api/bookmarks/check-duplicates - returns empty when no duplicates",
  async fn() {
    const mockBookmarks = [
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/abc",
        cid: "cid1",
        value: {
          subject: "https://example.com/page1",
          createdAt: "2025-01-01T00:00:00.000Z",
          tags: [],
          $enriched: { title: "Page One" },
        },
      },
    ];

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse(mockBookmarks));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/check-duplicates",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: "https://different.com/page" }),
        },
      );

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.duplicates, []);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "GET /api/bookmarks - returns bookmarks sorted by createdAt descending",
  async fn() {
    // Bookmarks with out-of-order dates (simulates imported bookmarks with
    // random rkeys that don't sort chronologically)
    const mockBookmarks = [
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/zzz",
        cid: "cid1",
        value: {
          subject: "https://example.com/oldest",
          createdAt: "2024-06-15T10:00:00.000Z",
          tags: [],
          $enriched: { title: "Oldest" },
        },
      },
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/aaa",
        cid: "cid2",
        value: {
          subject: "https://example.com/newest",
          createdAt: "2025-03-01T12:00:00.000Z",
          tags: [],
          $enriched: { title: "Newest" },
        },
      },
      {
        uri: "at://did:plc:test123/community.lexicon.bookmarks.bookmark/mmm",
        cid: "cid3",
        value: {
          subject: "https://example.com/middle",
          createdAt: "2025-01-10T08:00:00.000Z",
          tags: [],
          $enriched: { title: "Middle" },
        },
      },
    ];

    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("listRecords", listRecordsResponse(mockBookmarks));

    setTestSessionProvider(() =>
      Promise.resolve(createMockSessionResult({ pdsResponses }))
    );

    try {
      const req = new Request("https://kipclip.com/api/bookmarks");
      const res = await handler(req);

      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.bookmarks.length, 3);
      assertEquals(body.bookmarks[0].title, "Newest");
      assertEquals(body.bookmarks[1].title, "Middle");
      assertEquals(body.bookmarks[2].title, "Oldest");
    } finally {
      setTestSessionProvider(null);
    }
  },
});

Deno.test({
  name: "POST /api/bookmarks/check-duplicates - returns empty for missing URL",
  async fn() {
    setTestSessionProvider(() => Promise.resolve(createMockSessionResult()));

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/check-duplicates",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.duplicates, []);
    } finally {
      setTestSessionProvider(null);
    }
  },
});

// ============================================================================
// Empty YouTube metadata must never be persisted (create / re-enrich)
// ============================================================================

const YT_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const YT_THUMB = "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg";
const YT_BOOKMARK_URI =
  "at://did:plc:test123/community.lexicon.bookmarks.bookmark/yt001";

/** Record every makeRequest the session makes so routes can be asserted. */
function captureMakeRequests(sessionResult: any): Array<{
  method: string;
  endpoint: string;
  body?: string;
}> {
  const calls: Array<{ method: string; endpoint: string; body?: string }> = [];
  const session = (sessionResult as any).session;
  const original = session.makeRequest.bind(session);
  session.makeRequest = (
    method: string,
    endpoint: string,
    options?: { body?: unknown },
  ) => {
    calls.push({
      method,
      endpoint,
      body: options?.body !== undefined ? String(options.body) : undefined,
    });
    return original(method, endpoint, options);
  };
  return calls;
}

function annotationPutRecords(
  calls: Array<{ endpoint: string; body?: string }>,
) {
  return calls.filter(
    (c) =>
      c.endpoint.includes("com.atproto.repo.putRecord") &&
      (c.body ?? "").includes("com.kipclip.annotation"),
  );
}

Deno.test({
  name: "POST /api/bookmarks - writes a custom title and bookmark together",
  async fn() {
    const sessionResult = createMockSessionResult();
    const session = sessionResult.session!;
    const original = session.makeRequest.bind(session);
    session.makeRequest = (method, endpoint, options) => {
      if (!endpoint.endsWith(".applyWrites")) {
        return original(method, endpoint, options);
      }
      const { writes } = JSON.parse(String(options?.body));
      const [bookmark, annotation] = writes;
      const uri = `at://${session.did}/${bookmark.collection}/${bookmark.rkey}`;

      assertEquals(writes.length, 2);
      assertEquals(bookmark.collection, "community.lexicon.bookmarks.bookmark");
      assertEquals(bookmark.value.title, undefined);
      assertEquals(annotation.collection, "com.kipclip.annotation");
      assertEquals(annotation.rkey, bookmark.rkey);
      assertEquals(annotation.value.subject, uri);
      assertEquals(annotation.value.title, "My title");
      if (bookmark.value.subject !== YT_URL) {
        assertEquals(annotation.value.description, "A test page");
      }
      return Promise.resolve(createPdsResponse({
        results: [
          { uri, cid: "bookmark-cid" },
          {
            uri:
              `at://${session.did}/${annotation.collection}/${annotation.rkey}`,
            cid: "annotation-cid",
          },
        ],
      }));
    };
    setTestSessionProvider(() => Promise.resolve(sessionResult));
    mockGlobalFetch(
      new Map([[
        "example.com",
        createHtmlResponse({
          title: "Website title",
          description: "A test page",
        }),
      ]]),
    );

    try {
      for (const url of ["https://example.com/custom-title", YT_URL]) {
        const res = await handler(
          new Request("https://kipclip.com/api/bookmarks", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url, title: "  My title  " }),
          }),
        );
        assertEquals(res.status, 200);
        const { bookmark } = await res.json();
        assertEquals(bookmark.title, "My title");
        const rkey = bookmark.uri.split("/").pop();
        const mirrored = await getAnnotation(
          `at://${session.did}/com.kipclip.annotation/${rkey}`,
        );
        assertEquals(mirrored?.title, "My title");
      }
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

Deno.test({
  name:
    "POST /api/bookmarks - skips the annotation sidecar when YouTube metadata is empty",
  async fn() {
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set("createRecord", createRecordResponse("yt001", "cidyt1"));
    const sessionResult = createMockSessionResult({ pdsResponses });
    const calls = captureMakeRequests(sessionResult);
    setTestSessionProvider(() => Promise.resolve(sessionResult));
    // Empty mock map: every fetch 404s, so the recognized YouTube URL yields
    // {} (empty) metadata instead of a fabricated title.
    mockGlobalFetch(new Map());

    try {
      const req = new Request("https://kipclip.com/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: YT_URL }),
      });

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
      assertEquals(body.bookmark.subject, YT_URL);
      assertEquals(body.bookmark.title, undefined);

      assertEquals(
        annotationPutRecords(calls).length,
        0,
        "no annotation sidecar may be written for empty metadata",
      );
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

Deno.test({
  name:
    "POST /api/bookmarks/:rkey/enrich - returns 503 and writes nothing when metadata is empty",
  async fn() {
    const bookmarkRecord = {
      uri: YT_BOOKMARK_URI,
      cid: "cidyt1",
      value: {
        subject: YT_URL,
        createdAt: "2025-01-01T00:00:00.000Z",
        tags: [],
      },
    };
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set(
      "collection=community.lexicon.bookmarks.bookmark",
      createPdsResponse(bookmarkRecord),
    );
    const sessionResult = createMockSessionResult({ pdsResponses });
    const calls = captureMakeRequests(sessionResult);
    setTestSessionProvider(() => Promise.resolve(sessionResult));
    mockGlobalFetch(new Map());

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/yt001/enrich",
        { method: "POST" },
      );

      const res = await handler(req);
      assertEquals(
        res.status,
        503,
        "empty metadata must surface as an explicit retryable failure",
      );
      const body = await res.json();
      assertEquals(body.success, false);
      assertEquals(body.error, "metadata_unavailable");

      const puts = calls.filter((c) => c.endpoint.includes("putRecord"));
      assertEquals(
        puts.length,
        0,
        "neither the annotation sidecar nor the $enriched fallback may be written",
      );
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});

Deno.test({
  name:
    "POST /api/bookmarks/:rkey/enrich - preserves the saved title, note, and summary while adding an image",
  async fn() {
    const bookmarkRecord = {
      uri: YT_BOOKMARK_URI,
      cid: "cidyt1",
      value: {
        subject: YT_URL,
        createdAt: "2025-01-01T00:00:00.000Z",
        tags: [],
      },
    };
    const annotationRecord = {
      uri: "at://did:plc:test123/com.kipclip.annotation/yt001",
      cid: "cidann1",
      value: {
        subject: YT_BOOKMARK_URI,
        title: "My saved title",
        note: "keep me",
        description: "Saved summary",
      },
    };
    const pdsResponses = new Map<string, Response>();
    pdsResponses.set(
      "collection=community.lexicon.bookmarks.bookmark",
      createPdsResponse(bookmarkRecord),
    );
    pdsResponses.set(
      "collection=com.kipclip.annotation",
      createPdsResponse(annotationRecord),
    );
    const sessionResult = createMockSessionResult({ pdsResponses });
    const calls = captureMakeRequests(sessionResult);
    setTestSessionProvider(() => Promise.resolve(sessionResult));
    mockGlobalFetch(
      new Map([
        [
          "oembed",
          new Response(
            JSON.stringify({
              type: "video",
              title: "baseline Video Title",
              thumbnail_url: YT_THUMB,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        ],
      ]),
    );

    try {
      const req = new Request(
        "https://kipclip.com/api/bookmarks/yt001/enrich",
        { method: "POST" },
      );

      const res = await handler(req);
      assertEquals(res.status, 200);

      const body = await res.json();
      assertEquals(body.success, true);
      assertEquals(body.bookmark.title, "My saved title");
      assertEquals(body.bookmark.image, YT_THUMB);
      assertEquals(body.bookmark.note, "keep me");
      assertEquals(body.bookmark.description, "Saved summary");

      const writes = annotationPutRecords(calls);
      assertEquals(writes.length, 1);
      const written = JSON.parse(writes[0].body!);
      assertEquals(written.record.title, "My saved title");
      assertEquals(written.record.image, YT_THUMB);
      assertEquals(written.record.note, "keep me");
      assertEquals(written.record.description, "Saved summary");
    } finally {
      setTestSessionProvider(null);
      restoreFetch();
    }
  },
});
