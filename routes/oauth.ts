/**
 * OAuth routes.
 * Handles login flow and OAuth client metadata.
 */

import { finishPrivate, privateScope } from "../lib/private-bookmarks/auth.ts";
import { connectMail, finishMail, mailScope } from "../lib/comail/auth.ts";
import type { App } from "../lib/http-app.ts";
import { getBaseUrl, getOAuth } from "../lib/oauth-config.ts";
import { BASE_OAUTH_SCOPES } from "../lib/oauth-scopes.ts";
import { comailReaderEnabledFor, comailSpaceType } from "../lib/comail.ts";
import { getSessionFromRequest } from "../lib/session.ts";

export function registerOAuthRoutes(app: App<any>): App<any> {
  // Login redirect
  app = app.get("/login", (ctx) => getOAuth().handleLogin(ctx.req));

  app = app.post("/connect/comail", async (ctx) => {
    if (
      ctx.req.headers.get("origin") !== new URL(getBaseUrl()).origin ||
      (await ctx.req.json().catch(() => null))?.from !== "test-lab"
    ) return new Response(null, { status: 403 });
    const { session } = await getSessionFromRequest(ctx.req);
    if (!session || !comailReaderEnabledFor(session.did)) {
      return new Response(null, { status: 404 });
    }
    try {
      const url = await connectMail(session.did, session.handle);
      return Response.json({ url: url.href });
    } catch {
      return Response.json({ error: "Could not start Comail authorization" }, {
        status: 502,
      });
    }
  });

  app = app.get("/oauth/callback", async (ctx) => {
    const params = new URL(ctx.req.url).searchParams;
    const personal = params.get("state")?.startsWith("private-");
    if (!personal && !params.get("state")?.startsWith("mail-")) {
      return getOAuth().handleCallback(ctx.req);
    }
    const { session } = await getSessionFromRequest(ctx.req);
    try {
      if (
        session &&
        await (personal ? finishPrivate : finishMail)(session.did, params)
      ) {
        return new Response(null, {
          status: 302,
          headers: { Location: "/settings#lab" },
        });
      }
    } catch { /* never echo authorization details */ }
    return new Response(
      (personal ? "Private bookmarks" : "Comail") +
        " authorization failed. Return to Test Lab and reconnect with the same account.",
      { status: 403 },
    );
  });

  // OAuth client metadata (required by AT Protocol OAuth)
  function metadata(kind: "mail" | "private" | "base" = "base") {
    const mail = kind === "mail";
    const personal = kind === "private";
    if (mail && !comailSpaceType()) return new Response(null, { status: 404 });
    const baseUrl = getBaseUrl();
    return new Response(
      JSON.stringify({
        client_name: personal
          ? "kipclip · Private bookmarks"
          : mail
          ? "kipclip · Comail reader"
          : "kipclip",
        client_id: baseUrl +
          (personal
            ? "/private-bookmarks-client-metadata.json"
            : mail
            ? "/comail-client-metadata.json"
            : "/oauth-client-metadata.json"),
        client_uri: baseUrl,
        redirect_uris: [`${baseUrl}/oauth/callback`],
        scope: personal ? privateScope : mail ? mailScope() : BASE_OAUTH_SCOPES,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        application_type: "web",
        token_endpoint_auth_method: "none",
        dpop_bound_access_tokens: true,
        logo_uri: `${baseUrl}/static/images/kip-vignette.png`,
      }),
      {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600",
        },
      },
    );
  }
  app = app.get("/oauth-client-metadata.json", () => metadata());
  app = app.get("/comail-client-metadata.json", () => metadata("mail"));
  app = app.get(
    "/private-bookmarks-client-metadata.json",
    () => metadata("private"),
  );
  return app;
}
