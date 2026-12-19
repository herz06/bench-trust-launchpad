import "server-only";
import { z } from "zod";
import { rpcUrlProblem } from "../chain/rpc-url";
import {
  CLIENT_ADDRESS_RULE,
  parseClientAddressSource,
} from "./client-address";
import {
  DEFAULT_MAIL_DAILY_CAPS,
  isMailKind,
  type MailKind,
} from "./mail-kinds";
import {
  DEFAULT_PAYER_BUDGET,
  DEFAULT_SETTLE_DAILY_MAX_LAMPORTS,
  isPayerSpendKind,
  type PayerAllowance,
  type PayerSpendKind,
} from "./payer-kinds";

/**
 * The server's settings, validated on first use (as in phase 1's env.ts), so
 * `next build` works without them. Phase 1's wallet-crypto.ts, kept unchanged,
 * reads WALLET_ENCRYPTION_KEY and DEV_MOCKS from here. `.env.example` lists
 * every variable.
 *
 * - **A production build runs as production** (the verification round's
 *   N-25): Next writes NODE_ENV into the build (`next build` inlines
 *   `process.env.NODE_ENV` as "production"), and a production build started
 *   with another NODE_ENV, as a host whose variables were copied from a dev
 *   file would, doesn't start, rather than run with dev rules: dev mocks,
 *   no address header, no keys, unsigned cookies.
 * - **Turnkey's parent key is a file** (R-H-07): TURNKEY_API_PRIVATE_KEY_PATH,
 *   as Bench's other server keys are; the key itself in a variable,
 *   TURNKEY_API_PRIVATE_KEY, only on a dev machine. On Railway the start
 *   command writes the file (scripts/start-with-key-files.sh).
 * - **Scripts and jobs have a key of their own** (R-H-07):
 *   TURNKEY_SCRIPT_API_PUBLIC_KEY and TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH,
 *   another Turnkey API user's. Next's server, which Next marks
 *   (NEXT_RUNTIME), takes the server's key and refuses the scripts'; a
 *   process Next doesn't run (a job, a script) refuses the server's in
 *   production, and asks Turnkey with the scripts' (turnkey-api-key.ts). The
 *   two public keys may never be one.
 */

/**
 * NODE_ENV as the build has it: Next writes the word into its server
 * bundles, so in a production build this is "production" whatever the
 * process is told. Under node or bun, with no build, it is the process's.
 */
const BUILT_NODE_ENV = process.env.NODE_ENV;

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? value.trim() : undefined));

/** The fake Turnkey organization's ids (dev builds with TURNKEY_FAKE=1; fake-turnkey.dev.ts). */
export const FAKE_TURNKEY_ORGANIZATION_ID = "fake-bench-organization";
export const FAKE_X_CREDENTIAL_ID = "fake-x-credential";
export const FAKE_X_CLIENT_ID = "fake-x-client";
/** The fake organization's session profile: sessions that may only sign (fake-turnkey.dev.ts). */
export const FAKE_SESSION_PROFILE_ID = "fake-bench-signing-profile";

/**
 * The clusters the app runs on. Mainnet since 2026-11-30 (docs/docs-index.md,
 * step 23). The cluster's name decides how pulls and large trades leave
 * (pull-runtime.ts, trade-paths.ts), which treasury a trade names
 * (treasury-pins.ts) and where charts come from (market-runtime.ts), so:
 * production names it and never takes the default; mainnet runs with
 * NODE_ENV=production alone (both below); and a process checks at start
 * that its RPC is the chain named here (server-keys-start.ts:
 * checkClusterAtStart).
 */
export const CLUSTERS = ["localnet", "devnet", "mainnet"] as const;
export type Cluster = (typeof CLUSTERS)[number];

/**
 * Where a token's chart and SOL's price by the hour come from, the first
 * being the default (MARKET_DATA_SOURCE, below; decided 2026-12-14).
 */
export const MARKET_DATA_SOURCES = ["geckoterminal", "birdeye"] as const;
export type MarketDataSource = (typeof MARKET_DATA_SOURCES)[number];

/**
 * Each cluster's public RPC endpoint: what the browser gets without
 * PUBLIC_SOLANA_RPC_URL, and the server without SOLANA_RPC_URL. Production
 * names both (below), so mainnet's public endpoint, which limits requests
 * hard, is never a default there. It is listed all the same: these are the
 * endpoints that carry no key, so one of them may be both RPCs
 * (`publicRpcProblem`).
 */
export const PUBLIC_RPC_URLS: Record<Cluster, string> = {
  localnet: "http://localhost:8899",
  devnet: "https://api.devnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};

/** `value` as a URL; null for one that isn't. */
function urlOf(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** One RPC, however it is written: scheme, host and port, path (trailing slashes aside) and query. */
const rpcKey = (url: URL) =>
  `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`;

/** An RPC on this machine (a local validator, or a local chain that forks devnet): no key, and no visitor reaches it. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Why PUBLIC_SOLANA_RPC_URL can't be served to every visitor, or null. An
 * RPC provider's key travels in a query string, or in a user name and
 * password, so neither may be there. Nor may the server's own RPC
 * (SOLANA_RPC_URL), which may carry a key in its path, unless it is one
 * that can't: a cluster's public endpoint, or one on this machine, as a
 * rehearsal on a local chain sets both to. Never names either value.
 */
function publicRpcProblem(
  publicRpc: string,
  serverRpc: string | undefined
): string | null {
  const url = urlOf(publicRpc);
  if (!url) return null; // refused as no URL already
  if (url.search)
    return "must not carry a query string: it is served to every visitor";
  if (url.username || url.password)
    return "must not carry a user name or password: it is served to every visitor";
  const server = serverRpc === undefined ? null : urlOf(serverRpc);
  if (
    server &&
    rpcKey(server) === rpcKey(url) &&
    !LOOPBACK_HOSTS.has(url.hostname) &&
    !Object.values(PUBLIC_RPC_URLS).some(
      (known) => rpcKey(new URL(known)) === rpcKey(url)
    )
  )
    return "must not be SOLANA_RPC_URL, which may carry a key: it is served to every visitor";
  return null;
}

/** Each process's share of Turnkey's plan rate by default (turnkey-throttle.ts): the server's, and a job's run on its own. */
export const DEFAULT_SERVER_REQUESTS_PER_SECOND = 2;
export const DEFAULT_JOB_REQUESTS_PER_SECOND = 1;

/** Requests a second: above 0, at most 99, whole or with a fraction (0.5). */
const requestsPerSecond = optionalString.pipe(
  z
    .string()
    .regex(
      /^(?:[0-9]{1,2}(?:\.[0-9]+)?|\.[0-9]+)$/,
      "requests a second: a number above 0, at most 99"
    )
    .transform(Number)
    .refine(
      (rate) => rate > 0,
      "requests a second: a number above 0, at most 99"
    )
    .optional()
);

/**
 * Why the browser's RPC (PUBLIC_SOLANA_RPC_URL) can't be served, for its
 * scheme, or null (the verification round's N-05): Bench's provider, over
 * https; http only for an RPC on this machine, outside production. A page
 * served over https can't reach an http RPC anyway, and production names
 * one that every visitor reaches.
 */
function publicRpcSchemeProblem(
  publicRpc: string,
  production: boolean
): string | null {
  const url = urlOf(publicRpc);
  if (!url) return null; // refused as no URL already
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
    return production
      ? "must be https in production: it is every visitor's RPC"
      : null;
  return production
    ? "must be https in production: it is every visitor's RPC"
    : "must be https (http only for an RPC on this machine)";
}

/**
 * `name=value` pairs separated by commas ("code=500,notice=800"): each name
 * once. Null for a list that isn't written so.
 */
function namedValues(value: string): Map<string, string> | null {
  const pairs = new Map<string, string>();
  for (const part of value.split(",")) {
    const match = /^\s*([a-z_]+)\s*=\s*([^=,\s]+)\s*$/.exec(part);
    if (!match || pairs.has(match[1])) return null;
    pairs.set(match[1], match[2]);
  }
  return pairs;
}

/** Lamports for SOL written as a decimal ("25", "0.05"); null for anything else. */
function solAmount(value: string): bigint | null {
  const match = /^(\d{1,9})(?:\.(\d{1,9}))?$/.exec(value);
  if (!match) return null;
  return (
    BigInt(match[1]) * 1_000_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"))
  );
}

/** How MAIL_DAILY_CAPS is written, said when it isn't. */
const MAIL_DAILY_CAPS_RULE =
  "kind=count pairs separated by commas (code=2000,closing_soon=10000): kinds from code, recovery_code, replacement, notice, invitation, closing_soon, level_public; counts whole, 0 to 1000000";

/** How ALERT_EMAILS is written, said when it isn't. */
const ALERT_EMAILS_RULE =
  "email addresses separated by commas (first@example.com,second@example.com), ten at the most";

/** The most addresses alerts go to: each alert is a mail to every one of them. */
const ALERT_EMAILS_AT_MOST = 10;

/** The addresses ALERT_EMAILS names, each once; none without it. Null for a value that isn't a list of addresses. */
function alertEmails(value: string | undefined): string[] | null {
  if (value === undefined) return [];
  const addresses = [
    ...new Set(
      value
        .split(",")
        .map((address) => address.trim())
        .filter(Boolean)
    ),
  ];
  if (addresses.length > ALERT_EMAILS_AT_MOST) return null;
  for (const address of addresses)
    if (
      address.length > 254 ||
      !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>".]+$/.test(address)
    )
      return null;
  return addresses;
}

/** How PAYER_BUDGET_SOL is written, said when it isn't. */
const PAYER_BUDGET_RULE =
  "kind=day/member pairs in SOL separated by commas (deposit=25/0.05): kinds from token_opening, deposit, first_pull_key, pull_key_change, fee_claim; a member's amount at most the day's";

/** Every kind's cap a day: the defaults, with what MAIL_DAILY_CAPS names in their place. Null for a value that isn't one. */
function mailDailyCaps(
  value: string | undefined
): Record<MailKind, number> | null {
  const caps = { ...DEFAULT_MAIL_DAILY_CAPS };
  if (value === undefined) return caps;
  const pairs = namedValues(value);
  if (!pairs) return null;
  for (const [kind, count] of pairs) {
    if (!isMailKind(kind) || !/^\d{1,7}$/.test(count)) return null;
    const cap = Number(count);
    if (cap > 1_000_000) return null;
    caps[kind] = cap;
  }
  return caps;
}

/** Every kind's allowance: the defaults, with what PAYER_BUDGET_SOL names in their place. Null for a value that isn't one. */
function payerBudget(
  value: string | undefined
): Record<PayerSpendKind, PayerAllowance> | null {
  const budget = { ...DEFAULT_PAYER_BUDGET };
  if (value === undefined) return budget;
  const pairs = namedValues(value);
  if (!pairs) return null;
  for (const [kind, amounts] of pairs) {
    if (!isPayerSpendKind(kind)) return null;
    const [day, member, ...rest] = amounts.split("/");
    if (rest.length > 0 || member === undefined) return null;
    const dayLamports = solAmount(day);
    const memberLamports = solAmount(member);
    if (
      dayLamports === null ||
      memberLamports === null ||
      memberLamports > dayLamports
    )
      return null;
    budget[kind] = { day: dayLamports, member: memberLamports };
  }
  return budget;
}

const runtimeEnvSchema = z
  .object({
    /**
     * Said, never assumed (the second review's H-34): Next sets it for the
     * server (`next dev`, `next build`, `next start`), `bun test` for the
     * tests, and everything else that reads these settings, the jobs and
     * scripts, must be told. A job on a production host that isn't told
     * refuses to start, rather than take dev mocks or the fake Turnkey as
     * development would: production says NODE_ENV=production, a dev
     * machine NODE_ENV=development (in .env.local).
     */
    NODE_ENV: z.enum(
      ["development", "test", "production"],
      "must be production on a production host or development on a dev machine (in .env.local): nothing assumes one"
    ),
    DATABASE_URL: z.string().min(1),
    /** Local development only: dev wallets and the dev routes and pages. Refused in production. */
    BENCH_DEV_MOCKS: optionalString.transform((value) => value === "1"),
    /** Encrypts wallet details in the database. Base64 of 32 random bytes. Optional only with dev mocks. */
    WALLET_ENCRYPTION_KEY: optionalString,
    /**
     * Which chain this is: localnet where it isn't said, on a dev machine.
     * Production says it (below): the default would send a mainnet server's
     * pulls and large trades the plain way.
     */
    SOLANA_CLUSTER: z.enum(CLUSTERS).optional(),
    /**
     * The server's RPC: simulates, sends and confirms relayed transactions. It
     * may carry an API key, so it never goes into a response or a log. https,
     * or http on this machine only (../chain/rpc-url.ts).
     */
    SOLANA_RPC_URL: optionalString.pipe(z.url().optional()),
    /**
     * The RPC the browser reads blockhashes and accounts from, served to
     * every visitor. Must not carry a secret: one with a query string, a
     * user name or password, or the value of SOLANA_RPC_URL is refused.
     */
    PUBLIC_SOLANA_RPC_URL: optionalString.pipe(z.url().optional()),
    /**
     * Up to this many live tokens, the leaderboard reads their holders from
     * the chain on demand; above it, it takes what `npm run index-holders`
     * stored (leaderboard-runtime.ts). 0 always takes what was stored.
     */
    LEADERBOARD_LIVE_TOKENS: optionalString.pipe(
      z
        .string()
        .regex(/^(0|[1-9][0-9]{0,8})$/, "a whole number from 0")
        .transform(Number)
        .optional()
    ),
    /**
     * Bench's payer: a Solana CLI keypair file, outside git; in production a
     * secret the host holds as a file (server-keys.ts; decided 2026-11-27).
     */
    BENCH_PAYER_KEYPAIR_PATH: optionalString,
    /** The passkeys' relying party: Bench's top-level domain (localhost locally). */
    PASSKEY_RP_ID: optionalString,
    /** Bench's origin, which every passkey approval must name. */
    PASSKEY_ORIGIN: optionalString.pipe(z.url().optional()),
    /** Bench's public URL: same-origin checks and the X login's redirect. */
    APP_URL: optionalString.pipe(z.url().optional()),
    /** Turnkey: the X login, members' wallets and their browsers' signing sessions. */
    TURNKEY_API_URL: optionalString.pipe(z.url().optional()),
    TURNKEY_ORGANIZATION_ID: optionalString,
    /** The server's API key pair in Bench's parent organization: its public half, and its private half as a file. */
    TURNKEY_API_PUBLIC_KEY: optionalString,
    TURNKEY_API_PRIVATE_KEY_PATH: optionalString,
    /** The server's private key itself, in the variable: a dev machine only; refused in production. */
    TURNKEY_API_PRIVATE_KEY: optionalString,
    /** The scripts' and jobs' own API key pair, another Turnkey user's (turnkey-api-key.ts). */
    TURNKEY_SCRIPT_API_PUBLIC_KEY: optionalString,
    TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: optionalString,
    /** Set by Next for the processes it runs ("nodejs"): what tells the server from a job. */
    NEXT_RUNTIME: optionalString,
    /**
     * The session profile every member's signing session is made under: it
     * may only sign transactions, and delete its own key at sign-out
     * (scripts/turnkey-session-profile.ts makes it; docs/connections-and-approvals.md,
     * Wallet authority).
     */
    TURNKEY_SESSION_PROFILE_ID: optionalString,
    /** The X app's OAuth 2.0 credential in Turnkey, and the X app's client ID. */
    TURNKEY_X_OAUTH2_CREDENTIAL_ID: optionalString,
    TURNKEY_X_CLIENT_ID: optionalString,
    /**
     * Each process's share of Turnkey's plan rate (turnkey-throttle.ts; the
     * passkey review's finding 5), in requests a second: the server's
     * (default 2) and a job's run on its own (default 1). Everything that
     * runs at once must add up to the plan's rate, 3 on Pro.
     */
    TURNKEY_SERVER_REQUESTS_PER_SECOND: requestsPerSecond,
    TURNKEY_JOB_REQUESTS_PER_SECOND: requestsPerSecond,
    /**
     * Local development only: a fake Turnkey organization and a fake X login
     * stand in for the real ones (app/lib/server/fake-turnkey.dev.ts). Needs
     * dev mocks; refused in production.
     */
    TURNKEY_FAKE: optionalString.transform((value) => value === "1"),
    /**
     * Bench's uploader key for token files on Arweave (Turbo): a Solana CLI
     * keypair file outside git, one per environment, never bench_payer's
     * (permanent-storage.ts).
     */
    METADATA_UPLOADER_KEYPAIR_PATH: optionalString,
    /**
     * Local development and rehearsals only: the fake permanent storage
     * (app/lib/server/permanent-storage-fake.dev.ts) stands in for Arweave, so
     * nothing goes onto the real one. Needs dev mocks; refused in production.
     */
    PERMANENT_STORAGE_FAKE: optionalString.transform((value) => value === "1"),
    /**
     * The trusted-sale approval key, a Solana CLI keypair file outside git,
     * one per environment (approval-signer.ts): in production a secret the
     * host holds as a file (server-keys.ts; decided 2026-11-27).
     */
    APPROVAL_SIGNER_KEYPAIR_PATH: optionalString,
    /**
     * Birdeye's API key, used only where MARKET_DATA_SOURCE is `birdeye`:
     * SOL's price by the hour (birdeye-hours.ts), which is CoinGecko's
     * otherwise (since 2026-12-14). A secret: it goes into the request to
     * Birdeye and never into a response or a log. With that setting it is
     * required in production where the site runs; without it, it may stay
     * set, so that the setting alone brings Birdeye back.
     */
    BIRDEYE_API_KEY: optionalString,
    /**
     * CoinGecko's API key, of a paid plan (Analyst): the SOL/USD rate behind
     * every figure in dollars (sol-usd.ts; since 2026-12-02); SOL's price by
     * the hour, so that a trade shows in the dollars of its own hour
     * (coingecko-hours.ts; since 2026-12-14); and on mainnet GeckoTerminal's
     * 24-hour figures and 7-day line of each live token (market-trends.ts)
     * and whether it has a new token's first candle (first-candles.ts). A
     * secret: it goes into the requests to CoinGecko and never into a
     * response or a log. Required in production where the site runs (`web`);
     * the jobs never ask CoinGecko and need none. Without it the market data
     * is in SOL alone, and no token has those figures.
     */
    COINGECKO_API_KEY: optionalString,
    /**
     * Resend's API key: Bench's mails, which are the code that confirms an
     * email address and the notice of a new invitation (mailer.ts). A secret:
     * it goes into the request to Resend and never into a response or a log.
     * Without it a dev build keeps its mails in an outbox and sends none.
     */
    RESEND_API_KEY: optionalString,
    /** Who Bench's mails come from, as Resend takes it: `Bench <hello@bench.markets>`. */
    MAIL_FROM: optionalString,
    /**
     * Resend's API key for security mail alone (mail-kinds.ts: codes, a lost
     * passkey's code and notices, a pull key's replacement, a change of
     * address), the verification round's N-06: meant to be another Resend
     * team's than RESEND_API_KEY, so that a flood of other mail can't use up
     * its quota (Bench starts with one team and two keys of it, decided
     * 2026-12-01: mail-kinds.ts). Required in production, and never
     * RESEND_API_KEY's value. Outside production, without it, security mail
     * takes RESEND_API_KEY.
     */
    RESEND_SECURITY_API_KEY: optionalString,
    /** Who security mail comes from, where its team sends from another domain; MAIL_FROM by default. */
    SECURITY_MAIL_FROM: optionalString,
    /** Mails a day of each kind, for every server together (mail-kinds.ts): `code=2000,closing_soon=10000`; the defaults otherwise. */
    MAIL_DAILY_CAPS: optionalString,
    /**
     * Who gets Bench's alerts by email (alerts.ts; decided 2026-12-01:
     * alerts reach people by email only): comma-separated addresses, ten
     * at the most. Every log line marked `[alert]`, `[turnkey-alert]`,
     * `[payer-alert]` or `[mail-alert]`, from the web server and from the
     * jobs, and every failed run of a job is mailed to each of them,
     * through the security mail's key. Required in production; without it
     * nothing is mailed.
     */
    ALERT_EMAILS: optionalString,
    // TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, the keys of the bot check
    // on X's sign-in (Cloudflare Turnstile, the verification round's
    // R-H-01), are read no more since it was removed on 2026-12-03. A host
    // that still has them starts as before: a setting this schema doesn't
    // name is dropped.
    /**
     * What Bench's payer may pay for members in a day, by kind
     * (payer-kinds.ts): `deposit=50/0.05`, the day's total and a member's
     * amount in SOL; the defaults otherwise.
     */
    PAYER_BUDGET_SOL: optionalString,
    /**
     * The most the settle job may count in a day, in SOL, over all its runs
     * (payer-kinds.ts; decided 2026-11-28): 40 by default in production.
     * Outside production there is none unless it is set: a local chain's
     * tests and rehearsals have no day to keep.
     */
    SETTLE_SALES_DAILY_MAX_SOL: optionalString,
    /**
     * TwittrAPI's API key: finding an X account by its handle, so that an
     * invite is addressed to the account's id (x-directory.ts;
     * docs/connections-and-approvals.md, section 1). A secret, like the
     * others. A dev build with the fake X login needs none: its accounts are
     * made up. (Until step 63 the lookup was twitterapi.io's, under
     * TWITTERAPI_IO_KEY: that service ended on 2026-12-19, and its key is
     * read by nothing any more.)
     */
    TWITTRAPI_API_KEY: optionalString,
    /**
     * Where a browser's address comes from, for the limits per browser
     * (client-address.ts; the passkey review's finding 3):
     * `cf-connecting-ip` where every request comes through Cloudflare, or
     * `x-forwarded-for:<n>` for n proxies in front of Bench that each add
     * to that header. Required in production: the server doesn't start
     * without it (instrumentation.ts). It replaces BEHIND_CLOUDFLARE.
     */
    CLIENT_ADDRESS_HEADER: optionalString,
    /** Founders by X account id (comma-separated): network members without an invitation. */
    FOUNDER_X_USER_IDS: optionalString.transform((value) =>
      (value ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    ),
    /**
     * Bench's own test accounts for the trial launch, by X account id
     * (comma-separated; docs/docs-index.md, step 19). A listed account gets
     * its token number from the trial range at its first sign-in
     * (signup.ts), is a network member without an invitation (network.ts),
     * and connects only with other listed accounts (invites.ts). An account
     * must be listed before it first signs in: a number never changes.
     */
    TRIAL_X_USER_IDS: optionalString.transform((value) =>
      (value ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    ),
    /**
     * `1` while the trial runs: Bench's lists show the trial tokens like any
     * token. Anything else, or unset, hides them (trial-filter.ts), so a
     * setting that gets lost never shows them. Read once, at start.
     */
    TRIAL_TOKENS_SHOWN: optionalString.transform((value) => value === "1"),
    /**
     * `1` while closing a Trusted Sale is paused: the close's two routes
     * refuse (close-sale-handlers.ts), "closing soon" can't be announced
     * (closing-soon-handlers.ts), and My Token says so in place of both
     * buttons. For the days between a change at Meteora that a close's
     * launch depends on and Bench's own update for it: a sale closed then
     * couldn't launch. Open sales, deposits and withdrawals go on. Anything
     * else, or unset, pauses nothing. Read once, at start.
     */
    CLOSES_PAUSED: optionalString.transform((value) => value === "1"),
    /**
     * Where a token's chart and SOL's price by the hour come from:
     * `geckoterminal`, the default, is GeckoTerminal's chart and CoinGecko's
     * hours; `birdeye` is Birdeye's of both, as it was until 2026-12-14, and
     * needs BIRDEYE_API_KEY. The SOL/USD rate and the 24-hour figures are
     * CoinGecko's either way. Any other word is refused. Read once, at start.
     */
    MARKET_DATA_SOURCE: optionalString.pipe(
      z
        .enum(
          MARKET_DATA_SOURCES,
          `must be ${MARKET_DATA_SOURCES.join(" or ")}, or left out for ${MARKET_DATA_SOURCES[0]}`
        )
        .default(MARKET_DATA_SOURCES[0])
    ),
  })
  .transform((env, context) => {
    const built = builtNodeEnvFor.current;
    // A production build says production, whatever it was told (N-25).
    if (built === "production" && env.NODE_ENV !== "production")
      context.addIssue({
        code: "custom",
        path: ["NODE_ENV"],
        message:
          "must be production: this is a production build, which never runs with dev rules",
      });
    const production = env.NODE_ENV === "production" || built === "production";
    const cluster: Cluster = env.SOLANA_CLUSTER ?? "localnet";
    // Mainnet holds real SOL: production's rules alone. Outside production
    // the dev mocks, the fake Turnkey and the fake storage may be on, both
    // server keys are optional and the database's role isn't checked.
    if (cluster === "mainnet" && env.NODE_ENV !== "production")
      context.addIssue({
        code: "custom",
        path: ["SOLANA_CLUSTER"],
        message:
          "mainnet runs with NODE_ENV=production only: no dev rules where the SOL is real",
      });
    const devMocks = env.BENCH_DEV_MOCKS && !production;
    if (env.BENCH_DEV_MOCKS && env.NODE_ENV === "production") {
      context.addIssue({
        code: "custom",
        path: ["BENCH_DEV_MOCKS"],
        message: "must not be set in production",
      });
    }
    if (env.TURNKEY_FAKE && !devMocks) {
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_FAKE"],
        message: "needs BENCH_DEV_MOCKS=1 and is refused in production",
      });
    }
    if (env.PERMANENT_STORAGE_FAKE && !devMocks) {
      context.addIssue({
        code: "custom",
        path: ["PERMANENT_STORAGE_FAKE"],
        message: "needs BENCH_DEV_MOCKS=1 and is refused in production",
      });
    }
    const clientAddress = parseClientAddressSource(env.CLIENT_ADDRESS_HEADER);
    if (clientAddress === "invalid") {
      context.addIssue({
        code: "custom",
        path: ["CLIENT_ADDRESS_HEADER"],
        message: CLIENT_ADDRESS_RULE,
      });
    }
    if (!devMocks && !env.WALLET_ENCRYPTION_KEY) {
      context.addIssue({
        code: "custom",
        path: ["WALLET_ENCRYPTION_KEY"],
        message: "is required",
      });
    }
    // The server's RPC over https, or on this machine (the second review's
    // H-13): nobody on the way may answer for the chain Bench signs against.
    const serverRpc = env.SOLANA_RPC_URL && rpcUrlProblem(env.SOLANA_RPC_URL);
    if (serverRpc) {
      context.addIssue({
        code: "custom",
        path: ["SOLANA_RPC_URL"],
        message: serverRpc,
      });
    }
    const publicRpc =
      env.PUBLIC_SOLANA_RPC_URL &&
      publicRpcProblem(env.PUBLIC_SOLANA_RPC_URL, env.SOLANA_RPC_URL);
    if (publicRpc) {
      context.addIssue({
        code: "custom",
        path: ["PUBLIC_SOLANA_RPC_URL"],
        message: publicRpc,
      });
    }
    // Bench's provider as every visitor's RPC, over https (N-05).
    const publicScheme =
      env.PUBLIC_SOLANA_RPC_URL &&
      publicRpcSchemeProblem(env.PUBLIC_SOLANA_RPC_URL, production);
    if (publicScheme) {
      context.addIssue({
        code: "custom",
        path: ["PUBLIC_SOLANA_RPC_URL"],
        message: publicScheme,
      });
    }
    // Security mail goes through a key of its own (N-06).
    if (
      env.RESEND_SECURITY_API_KEY &&
      env.RESEND_SECURITY_API_KEY === env.RESEND_API_KEY
    )
      context.addIssue({
        code: "custom",
        path: ["RESEND_SECURITY_API_KEY"],
        message:
          "must be another key than RESEND_API_KEY: security mail has a key of its own",
      });
    const mailCaps = mailDailyCaps(env.MAIL_DAILY_CAPS);
    if (!mailCaps)
      context.addIssue({
        code: "custom",
        path: ["MAIL_DAILY_CAPS"],
        message: MAIL_DAILY_CAPS_RULE,
      });
    const alertAddresses = alertEmails(env.ALERT_EMAILS);
    if (!alertAddresses)
      context.addIssue({
        code: "custom",
        path: ["ALERT_EMAILS"],
        message: ALERT_EMAILS_RULE,
      });
    const budget = payerBudget(env.PAYER_BUDGET_SOL);
    if (!budget)
      context.addIssue({
        code: "custom",
        path: ["PAYER_BUDGET_SOL"],
        message: PAYER_BUDGET_RULE,
      });
    const settleDailyMax =
      env.SETTLE_SALES_DAILY_MAX_SOL === undefined
        ? DEFAULT_SETTLE_DAILY_MAX_LAMPORTS
        : solAmount(env.SETTLE_SALES_DAILY_MAX_SOL);
    if (settleDailyMax === null || settleDailyMax === 0n)
      context.addIssue({
        code: "custom",
        path: ["SETTLE_SALES_DAILY_MAX_SOL"],
        message: "an amount of SOL above 0 (20, 2.5)",
      });
    // Turnkey over https: the server's stamped requests and the X tokens
    // in them cross no network in the clear (the verification round's
    // N-18); http only on this machine, outside production.
    if (env.TURNKEY_API_URL) {
      const url = new URL(env.TURNKEY_API_URL);
      if (
        url.protocol !== "https:" &&
        !(
          url.protocol === "http:" &&
          LOOPBACK_HOSTS.has(url.hostname) &&
          !production
        )
      )
        context.addIssue({
          code: "custom",
          path: ["TURNKEY_API_URL"],
          message:
            "must be https (http only on this machine, outside production)",
        });
    }
    // Turnkey's API keys (R-H-07): which process holds which, and never one key for both.
    const inServer = Boolean(env.NEXT_RUNTIME);
    if (env.TURNKEY_API_PRIVATE_KEY && env.TURNKEY_API_PRIVATE_KEY_PATH)
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_API_PRIVATE_KEY"],
        message:
          "and TURNKEY_API_PRIVATE_KEY_PATH are both set: set only the path",
      });
    if (production && env.TURNKEY_API_PRIVATE_KEY)
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_API_PRIVATE_KEY"],
        message:
          "must not be set in production: the key is a file, named by TURNKEY_API_PRIVATE_KEY_PATH",
      });
    if (production && inServer && env.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH)
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH"],
        message:
          "must not be set for the server: the scripts' key is theirs alone",
      });
    if (production && !inServer && env.TURNKEY_API_PRIVATE_KEY_PATH)
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_API_PRIVATE_KEY_PATH"],
        message:
          "must not be set for a job or script: they use TURNKEY_SCRIPT_API_PUBLIC_KEY and TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH",
      });
    if (
      env.TURNKEY_SCRIPT_API_PUBLIC_KEY &&
      env.TURNKEY_API_PUBLIC_KEY &&
      env.TURNKEY_SCRIPT_API_PUBLIC_KEY.toLowerCase() ===
        env.TURNKEY_API_PUBLIC_KEY.toLowerCase()
    )
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_SCRIPT_API_PUBLIC_KEY"],
        message: "must be another key than the server's TURNKEY_API_PUBLIC_KEY",
      });
    if (
      Boolean(env.TURNKEY_SCRIPT_API_PUBLIC_KEY) !==
      Boolean(env.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH)
    )
      context.addIssue({
        code: "custom",
        path: ["TURNKEY_SCRIPT_API_PUBLIC_KEY"],
        message:
          "and TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH go together: set both or neither",
      });
    if (
      env.WALLET_ENCRYPTION_KEY &&
      Buffer.from(env.WALLET_ENCRYPTION_KEY, "base64").length !== 32
    ) {
      context.addIssue({
        code: "custom",
        path: ["WALLET_ENCRYPTION_KEY"],
        message: "must be base64 of 32 bytes",
      });
    }
    if (env.NODE_ENV === "production") {
      // Defaults are for local development; production names everything.
      const required = {
        // Which chain: never the default (see SOLANA_CLUSTER, above).
        SOLANA_CLUSTER: env.SOLANA_CLUSTER,
        SOLANA_RPC_URL: env.SOLANA_RPC_URL,
        PASSKEY_RP_ID: env.PASSKEY_RP_ID,
        PASSKEY_ORIGIN: env.PASSKEY_ORIGIN,
        APP_URL: env.APP_URL,
        TURNKEY_ORGANIZATION_ID: env.TURNKEY_ORGANIZATION_ID,
        TURNKEY_API_PUBLIC_KEY: env.TURNKEY_API_PUBLIC_KEY,
        // The server's own key file; a job's key is asked for when it calls Turnkey.
        ...(inServer
          ? { TURNKEY_API_PRIVATE_KEY_PATH: env.TURNKEY_API_PRIVATE_KEY_PATH }
          : {}),
        TURNKEY_X_OAUTH2_CREDENTIAL_ID: env.TURNKEY_X_OAUTH2_CREDENTIAL_ID,
        TURNKEY_X_CLIENT_ID: env.TURNKEY_X_CLIENT_ID,
        TURNKEY_SESSION_PROFILE_ID: env.TURNKEY_SESSION_PROFILE_ID,
        // The market data's: the site asks CoinGecko, and Birdeye where
        // MARKET_DATA_SOURCE says so; the jobs ask neither.
        ...(inServer ? { COINGECKO_API_KEY: env.COINGECKO_API_KEY } : {}),
        ...(inServer && env.MARKET_DATA_SOURCE === "birdeye"
          ? { BIRDEYE_API_KEY: env.BIRDEYE_API_KEY }
          : {}),
        RESEND_API_KEY: env.RESEND_API_KEY,
        RESEND_SECURITY_API_KEY: env.RESEND_SECURITY_API_KEY,
        MAIL_FROM: env.MAIL_FROM,
        // Whom an alert reaches: there is no other way it reaches anyone.
        // At least one address (a value that isn't a list is said above).
        ALERT_EMAILS:
          alertAddresses === null || alertAddresses.length > 0
            ? env.ALERT_EMAILS
            : "",
        TWITTRAPI_API_KEY: env.TWITTRAPI_API_KEY,
        // Every visitor's RPC: Bench's provider, named (N-05).
        PUBLIC_SOLANA_RPC_URL: env.PUBLIC_SOLANA_RPC_URL,
      };
      for (const [key, value] of Object.entries(required)) {
        if (!value) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: "is required",
          });
        }
      }
    }
    // Every passkey answer names the origin and the RP ID it was made for, and
    // the server checks both (webauthn-verify.ts): they must be Bench's own.
    {
      const appOrigin = new URL(env.APP_URL ?? "http://localhost:3002").origin;
      const passkeyOrigin = (
        env.PASSKEY_ORIGIN ?? "http://localhost:3002"
      ).replace(/\/+$/, "");
      if (passkeyOrigin !== appOrigin)
        context.addIssue({
          code: "custom",
          path: ["PASSKEY_ORIGIN"],
          message: "must be Bench's own origin, APP_URL's",
        });
      const rpId = env.PASSKEY_RP_ID ?? "localhost";
      const host = new URL(appOrigin).hostname;
      if (host !== rpId && !host.endsWith(`.${rpId}`))
        context.addIssue({
          code: "custom",
          path: ["PASSKEY_RP_ID"],
          message: "must be APP_URL's host or a domain it ends in",
        });
    }
    const publicRpcUrl = PUBLIC_RPC_URLS[cluster];
    const appUrl = (env.APP_URL ?? "http://localhost:3002").replace(/\/+$/, "");
    const fake = Boolean(env.TURNKEY_FAKE && devMocks);
    // The fake organization answers on this app's own dev routes and pages.
    const turnkey = fake
      ? {
          TURNKEY_ORGANIZATION_ID: FAKE_TURNKEY_ORGANIZATION_ID,
          TURNKEY_API_PUBLIC_KEY: "",
          TURNKEY_X_OAUTH2_CREDENTIAL_ID: FAKE_X_CREDENTIAL_ID,
          TURNKEY_X_CLIENT_ID: FAKE_X_CLIENT_ID,
          TURNKEY_SESSION_PROFILE_ID: FAKE_SESSION_PROFILE_ID,
        }
      : {
          TURNKEY_ORGANIZATION_ID: env.TURNKEY_ORGANIZATION_ID ?? "",
          TURNKEY_API_PUBLIC_KEY: env.TURNKEY_API_PUBLIC_KEY ?? "",
          TURNKEY_X_OAUTH2_CREDENTIAL_ID:
            env.TURNKEY_X_OAUTH2_CREDENTIAL_ID ?? "",
          TURNKEY_X_CLIENT_ID: env.TURNKEY_X_CLIENT_ID ?? "",
          TURNKEY_SESSION_PROFILE_ID: env.TURNKEY_SESSION_PROFILE_ID ?? "",
        };
    const keys = fake
      ? {
          TURNKEY_API_PRIVATE_KEY: "",
          TURNKEY_API_PRIVATE_KEY_PATH: "",
          TURNKEY_SCRIPT_API_PUBLIC_KEY: "",
          TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "",
        }
      : {
          TURNKEY_API_PRIVATE_KEY: env.TURNKEY_API_PRIVATE_KEY ?? "",
          TURNKEY_API_PRIVATE_KEY_PATH: env.TURNKEY_API_PRIVATE_KEY_PATH ?? "",
          TURNKEY_SCRIPT_API_PUBLIC_KEY:
            env.TURNKEY_SCRIPT_API_PUBLIC_KEY ?? "",
          TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH:
            env.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH ?? "",
        };
    const hasApiKey = Boolean(
      keys.TURNKEY_API_PRIVATE_KEY ||
      keys.TURNKEY_API_PRIVATE_KEY_PATH ||
      keys.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH
    );
    return {
      ...turnkey,
      ...keys,
      /** Which Turnkey key this process takes (turnkey-api-key.ts): the server's in Next's server, the scripts' elsewhere. */
      PROCESS_KIND: (inServer ? "server" : "script") as "server" | "script",
      TURNKEY_FAKE: fake,
      TURNKEY_SERVER_REQUESTS_PER_SECOND:
        env.TURNKEY_SERVER_REQUESTS_PER_SECOND ??
        DEFAULT_SERVER_REQUESTS_PER_SECOND,
      TURNKEY_JOB_REQUESTS_PER_SECOND:
        env.TURNKEY_JOB_REQUESTS_PER_SECOND ?? DEFAULT_JOB_REQUESTS_PER_SECOND,
      /** Sign-in with X works only with every Turnkey setting in place, or the fake org. */
      SIGN_IN_CONFIGURED:
        fake || (Object.values(turnkey).every(Boolean) && hasApiKey),
      TURNKEY_API_URL: fake
        ? `${appUrl}/api/dev/turnkey`
        : (env.TURNKEY_API_URL ?? "https://api.turnkey.com").replace(
            /\/+$/,
            ""
          ),
      APP_URL: appUrl,
      APP_ORIGIN: new URL(appUrl).origin,
      /** Must match the callback URL registered with the X app (phase 1's path). */
      X_REDIRECT_URI: `${appUrl}/auth/turnkey/callback`,
      X_AUTHORIZE_URL: fake
        ? `${appUrl}/dev/fake-x`
        : "https://x.com/i/oauth2/authorize",
      FOUNDER_X_USER_IDS: env.FOUNDER_X_USER_IDS,
      TRIAL_X_USER_IDS: env.TRIAL_X_USER_IDS,
      TRIAL_TOKENS_SHOWN: env.TRIAL_TOKENS_SHOWN,
      CLOSES_PAUSED: env.CLOSES_PAUSED,
      MARKET_DATA_SOURCE: env.MARKET_DATA_SOURCE,
      /** Null where it isn't set: production then doesn't start (client-address.ts). */
      CLIENT_ADDRESS: clientAddress === "invalid" ? null : clientAddress,
      NODE_ENV: env.NODE_ENV,
      DATABASE_URL: env.DATABASE_URL,
      DEV_MOCKS: devMocks,
      WALLET_ENCRYPTION_KEY: env.WALLET_ENCRYPTION_KEY ?? "",
      SOLANA_CLUSTER: cluster,
      SOLANA_RPC_URL: env.SOLANA_RPC_URL ?? publicRpcUrl,
      PUBLIC_SOLANA_RPC_URL: env.PUBLIC_SOLANA_RPC_URL ?? publicRpcUrl,
      LEADERBOARD_LIVE_TOKENS: env.LEADERBOARD_LIVE_TOKENS ?? 50,
      BENCH_PAYER_KEYPAIR_PATH: env.BENCH_PAYER_KEYPAIR_PATH ?? "",
      METADATA_UPLOADER_KEYPAIR_PATH: env.METADATA_UPLOADER_KEYPAIR_PATH ?? "",
      APPROVAL_SIGNER_KEYPAIR_PATH: env.APPROVAL_SIGNER_KEYPAIR_PATH ?? "",
      /** Empty without a key: then no hour has SOL's price, and an older trade is shown in SOL alone. */
      BIRDEYE_API_KEY: env.BIRDEYE_API_KEY ?? "",
      /** Empty without a key: then there is no SOL/USD rate, nothing is shown in dollars, and no live token has a 24-hour figure or a 7-day line. */
      COINGECKO_API_KEY: env.COINGECKO_API_KEY ?? "",
      /** Empty without a key: a dev build then keeps its mails in an outbox. */
      RESEND_API_KEY: env.RESEND_API_KEY ?? "",
      MAIL_FROM: env.MAIL_FROM ?? "",
      /** Empty without one: outside production security mail then takes RESEND_API_KEY (outside-runtime.ts). */
      RESEND_SECURITY_API_KEY: env.RESEND_SECURITY_API_KEY ?? "",
      SECURITY_MAIL_FROM: env.SECURITY_MAIL_FROM ?? env.MAIL_FROM ?? "",
      MAIL_DAILY_CAPS: mailCaps ?? { ...DEFAULT_MAIL_DAILY_CAPS },
      /** Empty without the setting: nothing is mailed then (alerts.ts). */
      ALERT_EMAILS: alertAddresses ?? [],
      PAYER_BUDGET: budget ?? { ...DEFAULT_PAYER_BUDGET },
      /** Null outside production unless SETTLE_SALES_DAILY_MAX_SOL is set: no ceiling then. */
      SETTLE_SALES_DAILY_MAX_LAMPORTS:
        env.SETTLE_SALES_DAILY_MAX_SOL === undefined && !production
          ? null
          : (settleDailyMax ?? DEFAULT_SETTLE_DAILY_MAX_LAMPORTS),
      /** Empty without a key: no X account can be looked up, except the fake login's. */
      TWITTRAPI_API_KEY: env.TWITTRAPI_API_KEY ?? "",
      /** Token files go to the fake permanent storage (dev builds only), not Arweave. */
      PERMANENT_STORAGE_FAKE: Boolean(env.PERMANENT_STORAGE_FAKE && devMocks),
      PASSKEY_RP_ID: env.PASSKEY_RP_ID ?? "localhost",
      PASSKEY_ORIGIN: (env.PASSKEY_ORIGIN ?? "http://localhost:3002").replace(
        /\/+$/,
        ""
      ),
    };
  });

export type ServerEnv = z.infer<typeof runtimeEnvSchema>;

let parsed: ServerEnv | undefined;

/** The build's NODE_ENV for the parse under way (`parseServerEnv`'s `built`). */
const builtNodeEnvFor: { current: string | undefined } = {
  current: BUILT_NODE_ENV,
};

/**
 * Validates settings (the process environment by default). Exported for
 * tests, which may say what the build's NODE_ENV is (`built`).
 */
export function parseServerEnv(
  source: Record<string, string | undefined> = process.env,
  { built = BUILT_NODE_ENV }: { built?: string } = {}
): ServerEnv {
  builtNodeEnvFor.current = built;
  const result = runtimeEnvSchema.safeParse(source);
  if (!result.success) {
    // Names and reasons only, never values.
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid server environment:\n${problems}`);
  }
  return result.data;
}

/** Validated lazily on first access, so `next build` works without secrets. */
export const serverEnv = new Proxy({} as ServerEnv, {
  get(_, key: keyof ServerEnv) {
    parsed ??= parseServerEnv();
    return parsed[key];
  },
});
