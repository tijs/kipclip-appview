/**
 * Comail mail reader status.
 *
 * The reader is configured by COMAIL_SPACE_TYPE and allowlisted per DID by
 * COMAIL_READER_DIDS. No mail is read here; this only tells the settings UI
 * whether the Connect flow is available.
 */
import type { App } from "../../lib/http-app.ts";
import {
  createAuthErrorResponse,
  getSessionFromRequest,
  setSessionCookie,
} from "../../lib/route-utils.ts";
import { comailStatus } from "../../lib/comail.ts";

export function registerComailRoutes(app: App<any>): App<any> {
  app = app.get("/api/comail/status", async (ctx) => {
    const { session, setCookieHeader, error } = await getSessionFromRequest(
      ctx.req,
    );
    if (!session) return createAuthErrorResponse(error);
    return setSessionCookie(
      Response.json(comailStatus(session.did)),
      setCookieHeader,
    );
  });
  return app;
}
