/**
 * The X step's bot-check token (Cloudflare Turnstile; the verification
 * round's R-H-01), handed from the sign-in page, which runs the widget
 * (turnstile-widget.ts), to the request that sends X's answer to Bench
 * (POST /api/auth/x, `turnstileToken`). Kept in this tab's memory for that
 * one request and taken once: a token works once at Cloudflare anyway.
 * No DOM, no server-only code.
 */

let token: string | null = null;

/** Keeps the widget's token for the X step's request. */
export function setBotCheckToken(value: string | null): void {
  token = value;
}

/** The kept token, once: the X step's request carries it (undefined when there is none). */
export function takeBotCheckToken(): string | undefined {
  const taken = token;
  token = null;
  return taken ?? undefined;
}
