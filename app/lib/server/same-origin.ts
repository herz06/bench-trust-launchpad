import "server-only";
import { serverEnv } from "./env";

/**
 * True when a state-changing request comes from Bench's own pages. Browsers
 * send Origin with every POST, and session cookies are SameSite=Lax, so a
 * request without Bench's origin is refused rather than trusted.
 */
export function isSameOrigin(request: Request): boolean {
  return request.headers.get("origin") === serverEnv.APP_ORIGIN;
}
