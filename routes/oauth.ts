/**
 * OAuth routes.
 * Handles login flow and OAuth client metadata.
 */

import type { App } from "../lib/http-app.ts";
import { getBaseUrl, getOAuth } from "../lib/oauth-config.ts";
import { comailReaderEnabledFor, comailScopes } from "../lib/comail.ts";
import { getSessionFromRequest } from "../lib/session.ts";

export function registerOAuthRoutes(app: App<any>): App<any> {
  // Login redirect
  app = app.get("/login", (ctx) => getOAuth().handleLogin(ctx.req));

  // Re-authorize with the Comail Space scope. The scope is part of the OAuth
  // client configuration, so consent happens through the normal login flow.
  app = app.get("/connect/comail", async (ctx) => {
    const { session } = await getSessionFromRequest(ctx.req);
    if (!session) {
      return new Response(null, {
        status: 302,
        headers: { Location: "/login" },
      });
    }
    if (!comailReaderEnabledFor(session.did)) {
      return new Response("Not available", { status: 404 });
    }
    const target = `/login?handle=${encodeURIComponent(session.handle)}` +
      `&redirect=${encodeURIComponent("/settings")}`;
    return new Response(null, { status: 302, headers: { Location: target } });
  });

  // OAuth callback
  app = app.get("/oauth/callback", (ctx) => getOAuth().handleCallback(ctx.req));

  // OAuth client metadata (required by AT Protocol OAuth)
  app = app.get("/oauth-client-metadata.json", () => {
    const baseUrl = getBaseUrl();
    return new Response(
      JSON.stringify({
        client_name: "kipclip",
        client_id: `${baseUrl}/oauth-client-metadata.json`,
        client_uri: baseUrl,
        redirect_uris: [`${baseUrl}/oauth/callback`],
        scope: comailScopes(),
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
  });

  return app;
}
