import "server-only";
import { JITO_MAINNET_ENDPOINTS } from "../jito/block-engine";
import { serverEnv, type Cluster } from "./env";
import { TRADE_PATHS } from "./trade-paths";

/**
 * The Content Security Policy of every page (proxy.ts sets it, with a new
 * nonce per request; the plan's group C). Scripts run only where Bench's
 * server put them: those that carry the request's nonce, which Next gives
 * its own (it reads the nonce from this header), and those they load
 * (`'strict-dynamic'`). Nothing else runs, whatever a page shows.
 *
 * - **script-src** `'nonce-…' 'strict-dynamic'`; in development also
 *   `'unsafe-eval'`, which React's debugging needs (never in a build).
 * - **style-src** `'self' 'unsafe-inline'`: the pages put styles in
 *   attributes (React's `style`, some 90 of them, sent in the server's
 *   HTML), and vaul's drawer and next-themes add `<style>` elements as they
 *   run. A style can't run code; scripts are what the policy holds.
 * - **img-src** `'self'` and X's two picture hosts (avatars,
 *   app/lib/avatar.ts): nothing else is drawn from elsewhere. A picture from
 *   another host is refused, and the page shows the initials instead.
 * - **font-src** `'self'`: next/font serves the fonts from Bench.
 * - **connect-src** `'self'`, Turnkey's API (the browser's Turnkey client,
 *   TURNKEY_API_URL; the fake organization's is Bench's own), the browser's
 *   RPC (PUBLIC_SOLANA_RPC_URL, or the cluster's public one), and Jito's
 *   block engines where large trades go to them from the browser
 *   (trade-paths.ts: mainnet); in development the dev
 *   server's websocket too. CoinGecko and Birdeye aren't among them: their
 *   APIs are asked by Bench's server only, and the page shows the chart in
 *   a frame.
 * - **frame-src** the two embedded charts a token's page can show
 *   (app/lib/market/geckoterminal-chart.ts, birdeye-chart.ts) and nothing
 *   else: both are named whichever the server's MARKET_DATA_SOURCE picks.
 *   Cloudflare Turnstile's challenge, the bot check on X's sign-in (the
 *   verification round's R-H-01), was here too until it was removed on
 *   2026-12-03.
 * - **object-src** `'none'`, **base-uri** `'none'`, **form-action**
 *   `'self'`, **frame-ancestors** `'none'` (no site may frame Bench; the
 *   framing headers of next.config.ts say it for everything else).
 * - **default-src** `'self'` for anything not named (the docs page's video).
 *
 * No Trusted Types: nobody has run every page under them yet.
 */

/** X's picture hosts: the avatars (app/lib/avatar.ts). */
export const IMAGE_ORIGINS = ["https://pbs.twimg.com", "https://abs.twimg.com"];

/** The embedded charts: GeckoTerminal's (app/lib/market/geckoterminal-chart.ts: GECKOTERMINAL_POOL_URL) and Birdeye's (birdeye-chart.ts: BIRDEYE_CHART_BASE_URL). */
export const FRAME_ORIGINS = [
  "https://www.geckoterminal.com",
  "https://embed.birdeye.so",
];

/** A new nonce: 16 random bytes in base64, as Next reads it from the header. */
export function newNonce(): string {
  return btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))
  );
}

/** The origin of `url`, or null for one that isn't a URL. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** What the browser fetches from besides Bench itself, from the server's settings. */
export function connectOrigins(
  settings: {
    TURNKEY_API_URL: string;
    PUBLIC_SOLANA_RPC_URL: string;
    SOLANA_CLUSTER: Cluster;
  },
  tradePaths: Record<Cluster, "plain" | "jito"> = TRADE_PATHS
): string[] {
  const origins = [
    originOf(settings.TURNKEY_API_URL),
    originOf(settings.PUBLIC_SOLANA_RPC_URL),
    ...(tradePaths[settings.SOLANA_CLUSTER] === "jito"
      ? JITO_MAINNET_ENDPOINTS.map(originOf)
      : []),
  ];
  return [...new Set(origins.filter((origin) => origin !== null))];
}

export type PolicyInputs = {
  nonce: string;
  /** `next dev`: React's eval and the dev server's websocket. */
  development: boolean;
  /** connectOrigins' answer. */
  connect: readonly string[];
  /** Bench's own origin, for the dev server's websocket. */
  appOrigin: string;
};

/** The policy as one header value. */
export function contentSecurityPolicy(inputs: PolicyInputs): string {
  const devSocket = inputs.development
    ? [inputs.appOrigin.replace(/^http/, "ws")]
    : [];
  const directives: [string, ...string[]][] = [
    ["default-src", "'self'"],
    [
      "script-src",
      `'nonce-${inputs.nonce}'`,
      "'strict-dynamic'",
      ...(inputs.development ? ["'unsafe-eval'"] : []),
    ],
    ["style-src", "'self'", "'unsafe-inline'"],
    ["img-src", "'self'", ...IMAGE_ORIGINS],
    ["font-src", "'self'"],
    ["connect-src", "'self'", ...inputs.connect, ...devSocket],
    ["frame-src", ...FRAME_ORIGINS],
    ["object-src", "'none'"],
    ["base-uri", "'none'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
  return directives.map((directive) => directive.join(" ")).join("; ");
}

let sources: Omit<PolicyInputs, "nonce"> | undefined;

/**
 * The policy's parts that come from the server's settings, read once per
 * process. Settings that can't be read leave the browser Bench alone to
 * talk to: a server in that state doesn't start in production anyway.
 */
export function pagePolicySources(): Omit<PolicyInputs, "nonce"> {
  if (sources) return sources;
  const development = process.env.NODE_ENV === "development";
  try {
    sources = {
      development,
      connect: connectOrigins(serverEnv),
      appOrigin: serverEnv.APP_ORIGIN,
    };
    return sources;
  } catch {
    return { development, connect: [], appOrigin: "http://localhost:3002" };
  }
}
