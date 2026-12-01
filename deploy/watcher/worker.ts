/**
 * Bench's watcher: a Cloudflare Worker in an account of its own, apart from
 * the one that serves bench.markets (decided 2026-12-01; docs/docs-index.md,
 * step 26; docs/connections-and-approvals.md, Keeping Bench's site from
 * being taken over). Whoever takes over the site, its host or its domain
 * holds everything the site could use to raise an alarm, so the alarm is
 * raised from somewhere they don't hold: this Worker, its own mail key and
 * its own RPC key.
 *
 * - **Every minute** (`scheduled`) it reads Bench's program, settings and
 *   multisig, the members' pull-key accounts, the domain, the certificate
 *   log and the site's build, compares them with what it read last, and
 *   mails what differs (app/lib/watch/run.ts says what, and what it can't
 *   see). What it read last is kept in its KV, written only when it
 *   changed; findings that couldn't be mailed are kept with it and sent
 *   with the next run's.
 * - **Mondays at 08:00 UTC** it mails what it sees: a week without that
 *   mail means the watcher has stopped.
 * - **Turnkey's deliveries, a second copy** (`fetch`, a POST to a path
 *   ending in /api/turnkey/activity): Turnkey sends every activity of
 *   Bench's organization to the site and to here. The signature is checked
 *   before anything is read (app/lib/watch/webhook-signature.ts), and the
 *   activity is classified with the site's own code
 *   (app/lib/watch/turnkey-activity.ts). The watcher knows no member, so it
 *   reads only deliveries whose signed body names Bench's parent
 *   organization, names an organization in place of a member, and counts
 *   no signing floods (the site does).
 *
 * It holds no key of Bench's: it reads public chain data, public DNS and
 * the public site, and it can send nothing but mail. Settings: wrangler.jsonc.
 */
import { getBase58Decoder, getBase58Encoder, type Address } from "@solana/kit";
import type { DnsAnswer, DnsType, Issuance } from "../../app/lib/watch/domain";
import {
  runWatch,
  weeklyLines,
  type WatchConfig,
  type WatchDeps,
  type WatchState,
} from "../../app/lib/watch/run";
import {
  activityOfDelivery,
  classifyActivity,
} from "../../app/lib/watch/turnkey-activity";
import {
  verifyWebhookSignature,
  webhookKeysOfJwks,
  type WebhookKey,
} from "../../app/lib/watch/webhook-signature";

/** The Worker's key-value store, as far as it is used. */
type Store = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
};

export type WatcherEnv = {
  STATE: Store;
  /** The chain's node, with a key of the watcher's own. A secret. */
  RPC_URL: string;
  /** The mail provider's key, of the watcher's own. A secret. */
  RESEND_API_KEY: string;
  /** Who the watcher's mails come from: an address on a domain that isn't the site's. */
  MAIL_FROM: string;
  /** Who gets them: the multisig's signers, separated by commas. */
  ALERT_EMAILS: string;
  PROGRAM_ID: string;
  SQUADS_MULTISIG: string;
  DOMAIN: string;
  SITE_URL: string;
  /** Turnkey's API, for its webhook keys. */
  TURNKEY_API_URL?: string;
  /** Bench's parent organization at Turnkey; without it the copy of the deliveries isn't taken. */
  TURNKEY_PARENT_ORGANIZATION_ID?: string;
  TURNKEY_SESSION_PROFILE_ID?: string;
};

/** What is kept between runs: what was read last, findings that couldn't be mailed yet, and when it was written. */
type Kept = { watch: WatchState; unsent: string[]; savedAt?: number };

/** The cron that asks for the weekly mail; every other one is a run (wrangler.jsonc). */
export const WEEKLY_CRON = "0 8 * * 1";
/** How long any one request of a run gets. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** A delivery's body at the most, as on the site (turnkey-watch.ts). */
export const DELIVERY_MAX_BYTES = 512 * 1024;
/** How old a delivery's signed time may be, as on the site. */
export const DELIVERY_MAX_AGE_MS = 5 * 60_000;
/** Findings kept for a later mail, at the most. */
export const UNSENT_AT_MOST = 200;
/** Mails about Turnkey's deliveries in ten minutes, at the most. */
export const DELIVERY_MAILS_IN_TEN_MINUTES = 20;

const RESOLVERS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve",
] as const;
const CERTIFICATE_LOG = "https://api.certspotter.com/v1/issuances";
const RESEND_EMAILS = "https://api.resend.com/emails";

const hexOf = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function bytesOfBase64(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** `fetch`, as far as the watcher uses it. */
export type WatcherFetch = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

export function createWatcher(io: {
  fetch: WatcherFetch;
  /** Default: the wall clock. */
  now?: () => number;
}) {
  const now = io.now ?? Date.now;
  const timed = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  /** JSON from a GET, or a rejection that names no address. */
  async function getJson(url: string, headers: Record<string, string> = {}) {
    const response = await io.fetch(url, { headers, signal: timed() });
    if (!response.ok) throw new Error(`status ${response.status}`);
    return response.json();
  }

  function depsOf(env: WatcherEnv): WatchDeps {
    return {
      async rpc(method, params) {
        const response = await io.fetch(env.RPC_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: timed(),
        });
        if (!response.ok) throw new Error(`status ${response.status}`);
        const answer = (await response.json()) as {
          result?: unknown;
          error?: unknown;
        };
        if (answer.error !== undefined || answer.result === undefined)
          throw new Error("no result");
        return answer.result;
      },
      dns: (resolver, name: string, type: DnsType) =>
        getJson(
          `${RESOLVERS[resolver]}?name=${encodeURIComponent(name)}&type=${type}`,
          { accept: "application/dns-json" }
        ) as Promise<DnsAnswer>,
      async page(url) {
        const response = await io.fetch(url, {
          headers: { "cache-control": "no-cache" },
          signal: timed(),
        });
        return { status: response.status, text: await response.text() };
      },
      issuances: (domain, after) =>
        getJson(
          `${CERTIFICATE_LOG}?domain=${encodeURIComponent(domain)}&include_subdomains=true&expand=dns_names&expand=issuer&expand=issuer.caa_domains${
            after ? `&after=${encodeURIComponent(after)}` : ""
          }`
        ) as Promise<Issuance[]>,
      async hash(bytes) {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          bytes as Uint8Array<ArrayBuffer>
        );
        return hexOf(new Uint8Array(digest).subarray(0, 8));
      },
      base58: {
        encode: (bytes) => getBase58Decoder().decode(bytes),
        decode: (text) => new Uint8Array(getBase58Encoder().encode(text)),
      },
      base64: { decode: bytesOfBase64 },
    };
  }

  const configOf = (env: WatcherEnv): WatchConfig => ({
    program: env.PROGRAM_ID as Address,
    multisig: env.SQUADS_MULTISIG,
    domain: env.DOMAIN,
    siteUrl: env.SITE_URL,
  });

  /** One mail to every address: whether the mail provider took it. Never throws. */
  async function mail(
    env: WatcherEnv,
    subject: string,
    lines: readonly string[]
  ): Promise<boolean> {
    try {
      const to = env.ALERT_EMAILS.split(",")
        .map((address) => address.trim())
        .filter(Boolean);
      if (to.length === 0 || !env.RESEND_API_KEY || !env.MAIL_FROM)
        return false;
      const response = await io.fetch(RESEND_EMAILS, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.MAIL_FROM,
          to,
          subject,
          text: `${lines.join("\n")}\n`,
        }),
        signal: timed(),
        // A redirect would carry the mail, and the key, to wherever it points.
        redirect: "error",
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** What this Worker's own instance wrote last: the store can lag behind it. */
  let written: Kept | undefined;

  /**
   * What was kept. The store answers a read with a value up to a minute
   * old where it was written from another place, so where this instance
   * wrote something newer itself, that is what it goes on from. Where
   * another instance wrote last and the store still lags, a change can be
   * mailed a second time; it can't be missed.
   */
  async function kept(env: WatcherEnv): Promise<Kept> {
    const text = await env.STATE.get("state");
    let value: Kept = { watch: {}, unsent: [] };
    if (text)
      try {
        const parsed = JSON.parse(text) as Partial<Kept>;
        value = {
          watch: parsed.watch ?? {},
          unsent: Array.isArray(parsed.unsent) ? parsed.unsent : [],
          savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
        };
      } catch {
        // What can't be read is begun anew: the next run is a first reading.
      }
    if (written && (written.savedAt ?? 0) > (value.savedAt ?? 0))
      return structuredClone(written);
    return value;
  }

  /** What is compared to tell whether anything changed: everything kept but the time it was written. */
  const comparable = ({ watch, unsent }: Kept) =>
    JSON.stringify({ watch, unsent });

  /** Writes what is kept, with the time of the run that wrote it. */
  async function keep(env: WatcherEnv, value: Kept, at: number) {
    const saved = { watch: value.watch, unsent: value.unsent, savedAt: at };
    await env.STATE.put("state", JSON.stringify(saved));
    written = structuredClone(saved);
  }

  /** Turnkey's webhook keys: kept for an hour, asked again for an unknown key a minute apart at the most. */
  let keys: { list: WebhookKey[]; at: number } | undefined;
  async function webhookKeys(env: WatcherEnv, refresh: boolean) {
    const at = now();
    const age = keys ? at - keys.at : Infinity;
    if (!keys || age >= 60 * 60_000 || age < 0 || (refresh && age >= 60_000))
      keys = {
        list: webhookKeysOfJwks(
          await getJson(
            `${(env.TURNKEY_API_URL ?? "https://api.turnkey.com").replace(/\/+$/, "")}/public/v1/discovery/webhooks/jwks`
          )
        ),
        at,
      };
    return keys.list;
  }
  /** Deliveries seen (Turnkey may send one twice), and when the last mails about them went out. */
  const seen = new Set<string>();
  let mailedAt: number[] = [];

  return {
    async scheduled(
      event: { cron: string; scheduledTime: number },
      env: WatcherEnv
    ): Promise<void> {
      const value = await kept(env);
      const config = configOf(env);
      if (event.cron === WEEKLY_CRON) {
        const sent = await mail(
          env,
          `Bench watcher (${env.DOMAIN}): still watching`,
          weeklyLines(config, value.watch)
        );
        // Counted anew once the mail that lists them has gone out.
        if (sent && value.watch.certificates) {
          value.watch.certificates.expected = [];
          await keep(env, value, event.scheduledTime);
        }
        return;
      }
      const { state, findings } = await runWatch(
        config,
        depsOf(env),
        value.watch,
        event.scheduledTime
      );
      const toSend = [...value.unsent, ...findings];
      let unsent: string[] = [];
      if (toSend.length > 0) {
        const sent = await mail(
          env,
          `Bench watcher (${env.DOMAIN}): ${toSend[0].slice(0, 110)}${
            toSend.length > 1 ? ` (+${toSend.length - 1} more)` : ""
          }`,
          [
            ...toSend,
            "",
            `Seen by Bench's watcher at ${new Date(event.scheduledTime).toISOString().slice(0, 16).replace("T", " ")} UTC. It says each change once.`,
          ]
        );
        // Not taken: said again with the next run's, the newest kept.
        if (!sent) unsent = toSend.slice(-UNSENT_AT_MOST);
      }
      const next: Kept = { watch: state, unsent };
      // Written only when something changed: a quiet minute costs no write.
      if (comparable(next) !== comparable(value))
        await keep(env, next, event.scheduledTime);
    },

    async fetch(
      request: Request,
      env: WatcherEnv,
      context: { waitUntil(task: Promise<unknown>): void }
    ): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (
        request.method !== "POST" ||
        !path.endsWith("/api/turnkey/activity") ||
        !env.TURNKEY_PARENT_ORGANIZATION_ID
      )
        return new Response(null, { status: 404 });
      const body = await request.text();
      if (new TextEncoder().encode(body).length > DELIVERY_MAX_BYTES)
        return new Response(null, { status: 413 });
      const verify = async (refresh: boolean) =>
        verifyWebhookSignature({
          headers: request.headers,
          body,
          keys: await webhookKeys(env, refresh),
          maxAgeMs: DELIVERY_MAX_AGE_MS,
          nowMs: now(),
        });
      let verified: Awaited<ReturnType<typeof verify>>;
      try {
        verified = await verify(false);
        if (!verified.ok && verified.reason === "missing_key")
          verified = await verify(true);
      } catch {
        // Turnkey's keys can't be read: Turnkey tries again on a 5xx.
        return new Response(null, { status: 503 });
      }
      if (!verified.ok) return new Response(null, { status: 401 });
      if (seen.has(verified.eventId))
        return new Response(null, { status: 200 });
      seen.add(verified.eventId);
      if (seen.size > 1_000) seen.delete(seen.values().next().value as string);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return new Response(null, { status: 200 });
      }
      const parent = env.TURNKEY_PARENT_ORGANIZATION_ID;
      const claimed =
        parsed && typeof parsed === "object"
          ? (parsed as { parentOrganizationId?: unknown }).parentOrganizationId
          : undefined;
      const activity = activityOfDelivery(parsed);
      // Turnkey signs every customer's deliveries with the same keys: only
      // one whose signed body names Bench's parent organization is Bench's.
      if (
        !activity ||
        (claimed !== parent && activity.organizationId !== parent)
      )
        return new Response(null, { status: 200 });
      const finding = classifyActivity(activity, {
        parentOrganizationId: parent,
        sessionProfileId: env.TURNKEY_SESSION_PROFILE_ID ?? "",
      });
      if (finding.kind !== "alert") return new Response(null, { status: 200 });
      const at = now();
      mailedAt = mailedAt.filter(
        (sent) => at - sent < 10 * 60_000 && sent <= at
      );
      if (mailedAt.length >= DELIVERY_MAILS_IN_TEN_MINUTES)
        return new Response(null, { status: 200 });
      mailedAt.push(at);
      const outcome =
        finding.outcome === "done" ? "done" : "refused, an attempt";
      const where = finding.parent
        ? "in Bench's parent organization"
        : `in the sub-organization ${finding.organizationId}`;
      const line = `Turnkey: ${finding.what}: ${finding.type} (${outcome}), ${where}.`;
      const last = mailedAt.length === DELIVERY_MAILS_IN_TEN_MINUTES;
      context.waitUntil(
        mail(env, `Bench watcher (${env.DOMAIN}): ${line.slice(0, 110)}`, [
          line,
          "",
          "From Turnkey's own signed delivery, as the watcher's copy got it. Bench's site logs the same with the member's id.",
          ...(last
            ? [
                "",
                `This is the ${DELIVERY_MAILS_IN_TEN_MINUTES}th mail about deliveries in ten minutes: further ones are held back until that many minutes have passed.`,
              ]
            : []),
        ])
      );
      return new Response(null, { status: 200 });
    },
  };
}

const watcher = createWatcher({
  fetch: (input, init) => fetch(input, init),
});

/** What Cloudflare runs: the minute's cron (and Monday's), and Turnkey's deliveries. */
const worker = {
  scheduled: (
    event: { cron: string; scheduledTime: number },
    env: WatcherEnv,
    context: { waitUntil(task: Promise<unknown>): void }
  ) => context.waitUntil(watcher.scheduled(event, env)),
  fetch: watcher.fetch,
};

export default worker;
