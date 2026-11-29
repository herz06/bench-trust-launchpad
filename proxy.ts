import { NextResponse, type NextRequest } from "next/server";
import {
  contentSecurityPolicy,
  newNonce,
  pagePolicySources,
} from "./app/lib/server/content-security-policy";

/**
 * Next's proxy (the file once called middleware): every page gets the strict
 * Content Security Policy (app/lib/server/content-security-policy.ts) with a
 * nonce of its own.
 *
 * - **The nonce reaches Next** through the request's own
 *   Content-Security-Policy header: Next reads `'nonce-…'` from it while it
 *   renders and puts it on its scripts (node_modules/next/dist/server/
 *   app-render/get-script-nonce-from-header.js). `x-nonce` carries it too,
 *   for a server component that adds a script of its own (the theme's).
 * - **Pages render per request,** so each gets a nonce: the site's layout
 *   reads the session's cookie on every one (app/(site)/layout.tsx). A page
 *   Next built ahead would carry no nonce, and its scripts wouldn't run.
 * - **Not for /api, static files or the router's prefetches.** The routes
 *   answer JSON, and a body is read only by its route, with a cap
 *   (app/lib/server/read-body.ts). Where the proxy runs, Next copies a
 *   request's body for it first: 1 byte at the most since the verification
 *   round's N-09 (next.config.ts: PROXY_BODY_COPY_BYTES; it was 10 MiB), so
 *   a POST to a page holds no memory, only its connection; the edge refuses
 *   methods other than GET and HEAD on pages (the go-live list). The
 *   framing and security headers of next.config.ts cover every answer; on
 *   a page, this header replaces their Content-Security-Policy, and says
 *   frame-ancestors 'none' too.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = newNonce();
  const policy = contentSecurityPolicy({ nonce, ...pagePolicySources() });
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [{ type: "header", key: "next-router-prefetch" }],
    },
  ],
};
