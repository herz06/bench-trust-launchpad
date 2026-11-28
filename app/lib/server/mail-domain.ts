import "server-only";
import { promises as dns } from "node:dns";
import { serverEnv } from "./env";

/**
 * Whether an address's domain takes mail, asked where a member enters an
 * address: the sign-up's email step and a change of address in Settings
 * (the verification round's N-06). An address whose domain has no mail
 * server gets no code anyway; refused at once, it costs no mail, no
 * bounce at Resend, and no room in a day's cap of codes.
 *
 * - **A mail server:** the domain's MX records, unless the only one is the
 *   "null MX" (`.`, RFC 7505: this domain takes no mail). A domain without
 *   MX records takes mail at its own address (RFC 5321, section 5.1): one
 *   with an A or AAAA record does too.
 * - **No mail server:** the name doesn't exist, or it has neither MX nor
 *   address records, or only the null MX.
 * - **Unknown:** DNS didn't answer in time, or answered with an error. The
 *   address is taken then: a resolver's bad moment mustn't stop sign-ups.
 *   The code's own mail decides.
 * - **Kept** for 10 minutes per domain (up to 10,000 domains), what DNS
 *   said, not what it didn't: a form sent again asks nothing.
 * - Outside production nothing is asked (`serverMailDomainCheck`): tests
 *   and dev machines use made-up domains, and no test asks DNS.
 *
 * Nothing is logged of an address or a domain.
 */

/** What DNS says of an address's domain (see above). */
export type MailDomainVerdict = "mail" | "no_mail" | "unknown";

/** The three lookups the check makes; tests pass their own. */
export type MailDomainResolver = {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  resolve4(domain: string): Promise<string[]>;
  resolve6(domain: string): Promise<string[]>;
};

/** What a member reads where an address is refused for its domain. */
export const NO_MAIL_SERVER =
  "That address can't receive mail: its domain has no mail server. Check it, or use another address.";

/** How long one lookup may take. */
export const MAIL_DOMAIN_TIMEOUT_MS = 3_000;
/** How long what DNS said of a domain is kept. */
export const MAIL_DOMAIN_KEPT_MS = 10 * 60_000;
/** The most domains kept at once: past it, the oldest goes. */
export const MAIL_DOMAIN_MAX_KEPT = 10_000;

/** DNS's answers that a name has no records of the kind asked, or doesn't exist. */
const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

/** The domain of `address`, lowercase, without a final dot; null where there is none. */
export function domainOf(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at < 1) return null;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  return domain.length > 0 ? domain : null;
}

type Lookup<T> = { ok: true; value: T } | { ok: false; none: boolean };

/** One lookup, given up after `timeoutMs`: its records, or whether DNS said there are none. */
async function lookUp<T>(
  ask: () => Promise<T>,
  timeoutMs: number
): Promise<Lookup<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Lookup<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, none: false }), timeoutMs);
  });
  try {
    return await Promise.race([
      ask().then(
        (value): Lookup<T> => ({ ok: true, value }),
        (error: unknown): Lookup<T> => ({
          ok: false,
          none: NO_RECORDS.has(String((error as { code?: unknown }).code)),
        })
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What DNS says of `domain` (see above). */
async function verdictOf(
  domain: string,
  resolver: MailDomainResolver,
  timeoutMs: number
): Promise<MailDomainVerdict> {
  const mx = await lookUp(() => resolver.resolveMx(domain), timeoutMs);
  if (mx.ok) {
    const servers = mx.value.filter(
      (record) => record.exchange !== "" && record.exchange !== "."
    );
    if (servers.length > 0) return "mail";
    // Only the null MX: this domain says it takes no mail.
    if (mx.value.length > 0) return "no_mail";
  } else if (!mx.none) return "unknown";
  // No MX records: the domain's own address takes mail, if it has one.
  const [v4, v6] = await Promise.all([
    lookUp(() => resolver.resolve4(domain), timeoutMs),
    lookUp(() => resolver.resolve6(domain), timeoutMs),
  ]);
  if ((v4.ok && v4.value.length > 0) || (v6.ok && v6.value.length > 0))
    return "mail";
  const said = (lookup: Lookup<string[]>) =>
    lookup.ok ? lookup.value.length === 0 : lookup.none;
  return said(v4) && said(v6) ? "no_mail" : "unknown";
}

/** A check of addresses' domains (see above), with what it keeps of each. */
export function createMailDomainCheck(
  deps: {
    resolver?: MailDomainResolver;
    timeoutMs?: number;
    keptMs?: number;
    maxKept?: number;
    /** Default: the monotonic clock. */
    now?: () => number;
  } = {}
): (address: string) => Promise<MailDomainVerdict> {
  const resolver = deps.resolver ?? dns;
  const timeoutMs = deps.timeoutMs ?? MAIL_DOMAIN_TIMEOUT_MS;
  const keptMs = deps.keptMs ?? MAIL_DOMAIN_KEPT_MS;
  const maxKept = deps.maxKept ?? MAIL_DOMAIN_MAX_KEPT;
  const now = deps.now ?? (() => performance.now());
  const kept = new Map<string, { verdict: MailDomainVerdict; until: number }>();
  return async (address) => {
    const domain = domainOf(address);
    if (domain === null) return "no_mail";
    const known = kept.get(domain);
    if (known && known.until > now()) return known.verdict;
    kept.delete(domain);
    const verdict = await verdictOf(domain, resolver, timeoutMs);
    if (verdict !== "unknown") {
      if (kept.size >= maxKept) {
        const oldest = kept.keys().next();
        if (!oldest.done) kept.delete(oldest.value);
      }
      kept.set(domain, { verdict, until: now() + keptMs });
    }
    return verdict;
  };
}

let check: ((address: string) => Promise<MailDomainVerdict>) | undefined;

/**
 * This server's check: DNS in production; outside production every
 * domain is taken (see above).
 */
export function serverMailDomainCheck(): (
  address: string
) => Promise<MailDomainVerdict> {
  if (serverEnv.NODE_ENV !== "production") return async () => "mail";
  check ??= createMailDomainCheck();
  return check;
}

/**
 * Throws `refusal()` where `address`'s domain has no mail server; takes it
 * where it has one, or where DNS couldn't say (one fixed line, nothing of
 * the address).
 */
export async function refuseUnmailableAddress(
  address: string,
  check: (address: string) => Promise<MailDomainVerdict>,
  refusal: () => Error
): Promise<void> {
  const verdict = await check(address);
  if (verdict === "no_mail") throw refusal();
  if (verdict === "unknown")
    console.error("[mail-domain] an address's domain couldn't be checked");
}
