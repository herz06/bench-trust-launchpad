import "server-only";

/**
 * The bot check on X sign-in (the verification round's R-H-01): Cloudflare
 * Turnstile. The sign-in page's widget hands the browser a token, which the
 * X step's request carries (POST /api/auth/x, `turnstileToken`); Bench's
 * server asks Cloudflare whether it is good (`siteverify`, with the
 * client's address) after the per-browser limit and the body, and before
 * the count of everyone's sign-ins (passkey-handlers.ts: handleSignInX), so
 * junk requests can't fill that count.
 *
 * - **Fails closed:** no token, a token Cloudflare doesn't take, an answer
 *   that can't be read, a hostname or an action that aren't Bench's, a
 *   timeout or a network error: no sign-in. The log says which, never the
 *   token, the address or Cloudflare's own words.
 * - **One request, to Cloudflare alone:** no redirect is followed, and the
 *   secret goes in the request's body and nowhere else.
 * - **Tests pass their own `fetch`:** nothing here reaches the network in a
 *   test.
 */

/** Cloudflare's endpoint that checks a Turnstile token. */
export const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** How long Cloudflare gets to answer. */
export const BOT_CHECK_TIMEOUT_MS = 5_000;

/** The action the sign-in page's widget names (`data-action`), checked in Cloudflare's answer. */
export const BOT_CHECK_ACTION = "x-sign-in";

/** Whether a sign-in's bot-check token is good, for the client at `remoteIp`. Never throws. */
export type BotCheck = (
  token: string | undefined,
  remoteIp: string | null
) => Promise<boolean>;

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Why a token was refused, as the log says it: one word, never the token. */
type Refusal =
  "missing" | "refused" | "unreadable" | "hostname" | "action" | "unavailable";

function refused(reason: Refusal): false {
  console.error(`[passkeys] bot check refused: ${reason}`);
  return false;
}

/**
 * A bot check against Cloudflare's `siteverify`, with Bench's secret key.
 * `hostname`, if given, is the only host whose widget's tokens count (the
 * site's own: `bench.markets`); the action must be `BOT_CHECK_ACTION`.
 */
export function createBotCheck(deps: {
  secretKey: string;
  hostname?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}): BotCheck {
  const send: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  return async (token, remoteIp) => {
    if (!token || token.length > 2048) return refused("missing");
    const body = new URLSearchParams({
      secret: deps.secretKey,
      response: token,
    });
    if (remoteIp) body.set("remoteip", remoteIp);
    let answer: unknown;
    try {
      const response = await send(SITEVERIFY_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(deps.timeoutMs ?? BOT_CHECK_TIMEOUT_MS),
      });
      if (!response.ok) return refused("unavailable");
      answer = await response.json();
    } catch {
      return refused("unavailable");
    }
    if (typeof answer !== "object" || answer === null)
      return refused("unreadable");
    const { success, hostname, action } = answer as {
      success?: unknown;
      hostname?: unknown;
      action?: unknown;
    };
    if (success !== true) return refused("refused");
    if (deps.hostname !== undefined && hostname !== deps.hostname)
      return refused("hostname");
    if (action !== BOT_CHECK_ACTION) return refused("action");
    return true;
  };
}
