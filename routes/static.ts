/**
 * Static file and SPA routes.
 * Handles static assets, robots.txt, and SPA fallback routing.
 */

import type { App } from "../lib/http-app.ts";
import {
  getBundleFileName,
  getBundleIntegrity,
  readFile,
  serveFile,
} from "../lib/file-server.ts";
import { decodeTagsFromUrl } from "../shared/utils.ts";

// Cache the bundle filename, integrity hash, and base URL
let cachedBundleFileName: string | null = null;
let cachedBundleIntegrity: string | null = null;
let baseModuleUrl: string | null = null;

/**
 * Get the HTML template with the correct hashed bundle filename + SRI
 * integrity attribute injected.
 *
 * SRI rationale: scripts/build-frontend.ts hashes the final bundle
 * bytes (post sourcemap-URL rewrite) and writes the digest to
 * static/manifest.json. This function reads it back and injects
 * `integrity="<hash>" crossorigin="anonymous"` onto the bundle script
 * tag. If a CDN (or anyone in the response path) tampers with the
 * bundle, browsers refuse to execute it.
 *
 * Dev fallback: when manifest.json is absent (no build run) the
 * integrity is null and the original `src="/static/bundle.js"` token is
 * left untouched — adding `integrity=""` would block execution.
 */
async function getHtmlWithBundle(): Promise<string> {
  if (!baseModuleUrl) {
    throw new Error(
      "Static routes not initialized - call registerStaticRoutes first",
    );
  }

  // Lazy load the bundle filename + integrity
  if (!cachedBundleFileName) {
    cachedBundleFileName = await getBundleFileName(baseModuleUrl);
    cachedBundleIntegrity = await getBundleIntegrity(baseModuleUrl);
  }

  let html = await readFile("/frontend/index.html", baseModuleUrl);

  // Replace the bundle reference with the hashed version + SRI
  // attributes. The two-step regex (1) rewrites src=, (2) inserts the
  // integrity + crossorigin attrs after the closing > of the script
  // tag. Matching the closing > tightens the boundary so the regex
  // can't accidentally match a different script tag.
  html = html.replace(
    /src="\/static\/bundle\.js"/,
    `src="/static/${cachedBundleFileName}"`,
  );
  if (cachedBundleIntegrity) {
    html = html.replace(
      new RegExp(
        `(<script[^>]*src="/static/${
          cachedBundleFileName.replace(/\./g, "\\.")
        }"[^>]*?)></script>`,
      ),
      `$1 integrity="${cachedBundleIntegrity}" crossorigin="anonymous"></script>`,
    );
  }

  return html;
}

/**
 * Register static file routes.
 * @param app - HTTP binder app instance
 * @param moduleUrl - import.meta.url from the main module (project root)
 */
export function registerStaticRoutes(
  app: App<any>,
  moduleUrl: string,
): App<any> {
  // Store the base module URL for path resolution
  baseModuleUrl = moduleUrl;
  // OpenSearch description (lets browsers add kipclip as a search engine)
  app = app.get("/opensearch.xml", () => {
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>kipclip</ShortName>
  <Description>Search your kipclip bookmarks</Description>
  <InputEncoding>UTF-8</InputEncoding>
  <Url type="text/html" template="https://kipclip.com/?q={searchTerms}" />
  <Image width="16" height="16" type="image/x-icon">https://kipclip.com/static/favicons/favicon.ico</Image>
</OpenSearchDescription>`,
      {
        headers: {
          "Content-Type": "application/opensearchdescription+xml",
          "Cache-Control": "public, max-age=86400",
        },
      },
    );
  });

  // robots.txt
  app = app.get("/robots.txt", () => {
    return new Response(
      `User-agent: *
Allow: /
Disallow: /api/
Disallow: /oauth/

Sitemap: https://kipclip.com/sitemap.xml
`,
      {
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": "public, max-age=86400",
        },
      },
    );
  });

  // Serve static files (frontend bundle)
  app = app.get("/static/*", (ctx) => {
    const path = new URL(ctx.req.url).pathname;
    return serveFile(path, baseModuleUrl!);
  });

  // Serve frontend files
  app = app.get("/frontend/*", (ctx) => {
    const path = new URL(ctx.req.url).pathname;
    return serveFile(path, baseModuleUrl!);
  });

  app = app.get("/shared/*", (ctx) => {
    const path = new URL(ctx.req.url).pathname;
    return serveFile(path, baseModuleUrl!);
  });

  app = app.get("/lexicons/*", (ctx) => {
    const path = new URL(ctx.req.url).pathname;
    return serveFile(path, baseModuleUrl!);
  });

  app = app.get("/.well-known/atproto/lexicons/*", (ctx) => {
    const path = new URL(ctx.req.url).pathname.replace(
      "/.well-known/atproto/lexicons",
      "/lexicons",
    );
    return serveFile(path, baseModuleUrl!);
  });

  // Serve index.html for root
  app = app.get("/", async () => {
    const html = await getHtmlWithBundle();
    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  });

  // Catch-all for SPA routing (must be last)
  app = app.get("*", async (ctx) => {
    const path = new URL(ctx.req.url).pathname;

    // Don't catch API routes or static assets
    if (
      path.startsWith("/api") ||
      path.startsWith("/oauth") ||
      path.startsWith("/login")
    ) {
      return new Response("Not Found", { status: 404 });
    }

    // Handle share URLs with server-side meta tag injection
    if (path.startsWith("/share/")) {
      try {
        const pathParts = path.split("/").filter((p) => p);
        if (pathParts.length === 3 && pathParts[0] === "share") {
          const did = pathParts[1];
          const encodedTags = pathParts[2];
          const tags = decodeTagsFromUrl(encodedTags);

          const baseUrl = ctx.req.url.split("/share/")[0];
          const apiUrl = `${baseUrl}/api/share/${did}/${encodedTags}`;
          const response = await fetch(apiUrl);

          if (response.ok) {
            const data = await response.json();
            const { handle, bookmarks } = data;

            let html = await getHtmlWithBundle();

            const title = `${handle}'s Bookmarks Collection: ${
              tags.join(", ")
            }`;
            const description = bookmarks.length > 0
              ? `${bookmarks.length} bookmark${
                bookmarks.length === 1 ? "" : "s"
              } tagged with ${tags.join(", ")}`
              : `Bookmark collection tagged with ${tags.join(", ")}`;
            const url = ctx.req.url;

            const escapeHtml = (str: string) =>
              str.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(
                />/g,
                "&gt;",
              );
            const titleEscaped = escapeHtml(title);
            const descriptionEscaped = escapeHtml(description);
            const urlEscaped = escapeHtml(url);

            html = html.replace(
              /<title>[\s\S]*?<\/title>/,
              `<title>${titleEscaped}</title>`,
            );
            html = html.replace(
              /property="og:title"\s+content="[^"]*"/,
              `property="og:title" content="${titleEscaped}"`,
            );
            html = html.replace(
              /name="twitter:title"\s+content="[^"]*"/,
              `name="twitter:title" content="${titleEscaped}"`,
            );
            html = html.replace(
              /name="description"\s+content="[^"]*"/,
              `name="description" content="${descriptionEscaped}"`,
            );
            html = html.replace(
              /property="og:description"\s+content="[^"]*"/,
              `property="og:description" content="${descriptionEscaped}"`,
            );
            html = html.replace(
              /name="twitter:description"\s+content="[^"]*"/,
              `name="twitter:description" content="${descriptionEscaped}"`,
            );
            html = html.replace(
              /property="og:url"\s+content="[^"]*"/,
              `property="og:url" content="${urlEscaped}"`,
            );
            html = html.replace(
              /name="twitter:url"\s+content="[^"]*"/,
              `name="twitter:url" content="${urlEscaped}"`,
            );

            const rssUrl = `${baseUrl}/share/${did}/${encodedTags}/rss`;
            const rssUrlEscaped = escapeHtml(rssUrl);
            const rssLink =
              `\n    <link rel="alternate" type="application/rss+xml" title="${titleEscaped}" href="${rssUrlEscaped}" />`;
            html = html.replace(/<\/head>/, `${rssLink}\n  </head>`);

            return new Response(html, {
              headers: { "Content-Type": "text/html; charset=utf-8" },
            });
          }
        }
      } catch (error) {
        console.error("Error generating share page meta tags:", error);
      }
    }

    // Default: serve base HTML for all other routes
    const html = await getHtmlWithBundle();
    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  });

  return app;
}
