/**
 * Cloudflare Turnstile's widget on the sign-in page (the verification
 * round's R-H-01): loaded from Cloudflare when the page has X's answer to
 * send, rendered into the page's container, and answering its token, which
 * the X step's request carries (bot-check-token.ts). Bench's server asks
 * Cloudflare whether the token is good (app/lib/server/bot-check.ts).
 *
 * The script comes from `challenges.cloudflare.com`, added by this page's
 * own script, which the Content Security Policy's 'strict-dynamic' allows;
 * its frame needs `frame-src https://challenges.cloudflare.com`. A widget
 * that can't load or answer gives no token: Bench then refuses the sign-in,
 * and the page says to sign in with X again.
 */

export const TURNSTILE_SCRIPT =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** The action the widget names, which Bench's server checks in Cloudflare's answer (bot-check.ts: BOT_CHECK_ACTION). */
export const TURNSTILE_ACTION = "x-sign-in";

/** How long the page waits for the widget's token before it goes on without one. */
export const TURNSTILE_WAIT_MS = 60_000;

type TurnstileApi = {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action: string;
      appearance?: "always" | "execute" | "interaction-only";
      callback(token: string): void;
      "error-callback"?(): void;
      "expired-callback"?(): void;
      "timeout-callback"?(): void;
    }
  ): string | undefined;
  remove?(widgetId: string): void;
};

let loading: Promise<TurnstileApi | null> | null = null;

/** Turnstile's script, loaded once; null where it can't be. */
function loadTurnstile(): Promise<TurnstileApi | null> {
  const ready = (window as { turnstile?: TurnstileApi }).turnstile;
  if (ready) return Promise.resolve(ready);
  loading ??= new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () =>
      resolve((window as { turnstile?: TurnstileApi }).turnstile ?? null);
    script.onerror = () => {
      loading = null;
      resolve(null);
    };
    document.head.appendChild(script);
  });
  return loading;
}

/**
 * The widget's token for `siteKey`, rendered into `container`; null when it
 * can't load, fails, or gives none within `waitMs`. It shows itself only
 * when Cloudflare wants the member to do something.
 */
export async function turnstileToken(
  container: HTMLElement,
  siteKey: string,
  waitMs = TURNSTILE_WAIT_MS
): Promise<string | null> {
  const api = await loadTurnstile();
  if (!api) return null;
  return new Promise((resolve) => {
    let widget: string | undefined;
    const done = (token: string | null) => {
      window.clearTimeout(timer);
      if (widget) api.remove?.(widget);
      resolve(token);
    };
    const timer = window.setTimeout(() => done(null), waitMs);
    try {
      widget = api.render(container, {
        sitekey: siteKey,
        action: TURNSTILE_ACTION,
        appearance: "interaction-only",
        callback: (token) => done(token),
        "error-callback": () => done(null),
        "expired-callback": () => done(null),
        "timeout-callback": () => done(null),
      });
    } catch {
      done(null);
    }
  });
}

/** Turnstile's site key from Bench's public sign-in settings (GET /api/auth/config); null where Bench checks none. */
export async function turnstileSiteKey(
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = (
    input,
    init
  ) => fetch(input, init)
): Promise<string | null> {
  try {
    const response = await fetcher("/api/auth/config", { cache: "no-store" });
    if (!response.ok) return null;
    const json = (await response.json()) as { turnstileSiteKey?: unknown };
    return typeof json.turnstileSiteKey === "string" &&
      /^[A-Za-z0-9_-]{1,100}$/.test(json.turnstileSiteKey)
      ? json.turnstileSiteKey
      : null;
  } catch {
    return null;
  }
}
