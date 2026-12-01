/**
 * What the watcher reads of Bench's domain and of the site behind it
 * (deploy/watcher/worker.ts; docs/docs-index.md, step 26): the name
 * servers, the CAA and DNSSEC records, whether the site's addresses are
 * still Cloudflare's, the certificates issued for the domain, and the
 * site's build. Pure: answers in, facts out.
 */

/** Cloudflare's own address ranges (https://www.cloudflare.com/ips-v4 and ips-v6, read 2026-12-01). */
export const CLOUDFLARE_IPV4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
] as const;
export const CLOUDFLARE_IPV6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
] as const;

/** An IPv4 address as a number; null for anything else. */
function ipv4(address: string): bigint | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

/** An IPv6 address as a number; null for anything else (an address with a dotted tail is nobody's here). */
function ipv6(address: string): bigint | null {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const groups = (text: string) => (text === "" ? [] : text.split(":"));
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array<string>(missing).fill("0"), ...tail];
  let value = 0n;
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(`0x${group}`);
  }
  return value;
}

function inRange(
  value: bigint,
  range: string,
  parse: (address: string) => bigint | null,
  bits: bigint
): boolean {
  const [base, length] = range.split("/");
  const start = parse(base);
  if (start === null) return false;
  const shift = bits - BigInt(length);
  return value >> shift === start >> shift;
}

/** Whether `address` lies in one of Cloudflare's ranges. */
export function isCloudflareAddress(address: string): boolean {
  const four = ipv4(address);
  if (four !== null)
    return CLOUDFLARE_IPV4.some((range) => inRange(four, range, ipv4, 32n));
  const six = ipv6(address);
  if (six !== null)
    return CLOUDFLARE_IPV6.some((range) => inRange(six, range, ipv6, 128n));
  return false;
}

/** An answer of a DNS-over-HTTPS resolver's JSON API (Cloudflare's and Google's give the same). */
export type DnsAnswer = {
  Status?: number;
  /** Whether the resolver validated the answer with DNSSEC. */
  AD?: boolean;
  Answer?: { type?: number; data?: string }[];
};

const TYPES = { A: 1, NS: 2, AAAA: 28, DS: 43, CAA: 257 } as const;
export type DnsType = keyof typeof TYPES;

/** An answer's records of `type`, as text, sorted; null where the resolver didn't answer the question (anything but "no error" and "no such name"). */
export function recordsOf(answer: DnsAnswer, type: DnsType): string[] | null {
  if (answer.Status !== 0 && answer.Status !== 3) return null;
  return (answer.Answer ?? [])
    .filter((record) => record.type === TYPES[type])
    .map((record) => (record.data ?? "").trim())
    .filter(Boolean)
    .sort();
}

/** A name server's name as it is compared: lowercase, without the root's dot. */
export const hostName = (name: string) =>
  name.trim().toLowerCase().replace(/\.$/, "");

/**
 * A CAA record as it is compared: its tag and its value, lowercase, without
 * the flags and the quotes (`0 issue "letsencrypt.org"` → `issue
 * letsencrypt.org`); null for text that is no CAA record. Resolvers that
 * answer in the wire's hex (`\# 19 00 05 69 …`) are read too.
 */
export function caaRecord(data: string): string | null {
  const hex = /^\\#\s+\d+\s+([0-9a-fA-F\s]+)$/.exec(data.trim());
  if (hex) {
    const bytes = hex[1].replace(/\s+/g, "");
    if (bytes.length < 6 || bytes.length % 2) return null;
    const at = (i: number) =>
      Number.parseInt(bytes.slice(i * 2, i * 2 + 2), 16);
    const tagLength = at(1);
    let tag = "";
    for (let i = 0; i < tagLength; i++) tag += String.fromCharCode(at(2 + i));
    let value = "";
    for (let i = 2 + tagLength; i < bytes.length / 2; i++)
      value += String.fromCharCode(at(i));
    return `${tag} ${value}`.toLowerCase().trim();
  }
  const text = /^\d+\s+([A-Za-z0-9]+)\s+"?(.*?)"?$/.exec(data.trim());
  return text ? `${text[1]} ${text[2]}`.toLowerCase().trim() : null;
}

/** The certificate authorities a domain's CAA records let issue for it, by their CAA names. */
export function caaIssuers(records: readonly string[]): string[] {
  const issuers = new Set<string>();
  for (const record of records) {
    const [tag, ...rest] = record.split(" ");
    if (tag !== "issue" && tag !== "issuewild") continue;
    const name = rest.join(" ").split(";")[0].trim();
    if (name) issuers.add(name);
  }
  return [...issuers].sort();
}

export type DomainFacts = {
  nameServers: string[];
  caa: string[];
  /** A DS record at the parent, and the resolver validated the answer. */
  dnssec: boolean;
  /** The site's addresses that lie outside Cloudflare's ranges. */
  outsideCloudflare: string[];
  /** How many addresses the site has: none is a finding of its own. */
  addresses: number;
};

/**
 * A domain's facts from one resolver's five answers; null if any of them
 * isn't an answer (the resolver failed), so that nothing is concluded from
 * half a reading.
 */
export function domainFacts(answers: {
  ns: DnsAnswer;
  caa: DnsAnswer;
  ds: DnsAnswer;
  a: DnsAnswer;
  aaaa: DnsAnswer;
}): DomainFacts | null {
  const ns = recordsOf(answers.ns, "NS");
  const caa = recordsOf(answers.caa, "CAA");
  const ds = recordsOf(answers.ds, "DS");
  const a = recordsOf(answers.a, "A");
  const aaaa = recordsOf(answers.aaaa, "AAAA");
  if (!ns || !caa || !ds || !a || !aaaa) return null;
  const addresses = [...a, ...aaaa];
  return {
    nameServers: [...new Set(ns.map(hostName))].sort(),
    caa: [
      ...new Set(
        caa.map(caaRecord).filter((record): record is string => !!record)
      ),
    ].sort(),
    dnssec: ds.length > 0 && answers.ds.AD === true,
    outsideCloudflare: addresses.filter(
      (address) => !isCloudflareAddress(address)
    ),
    addresses: addresses.length,
  };
}

/** A certificate's issuance as the certificate log's API lists it (api.certspotter.com/v1/issuances, with the issuer's CAA names). */
export type Issuance = {
  id: string;
  dns_names?: string[];
  not_before?: string;
  issuer?: { friendly_name?: string; name?: string; caa_domains?: string[] };
};

/**
 * Whether a certificate came from an authority the domain's CAA records
 * name. Without any CAA record every authority may issue, and none is a
 * finding; an issuance that doesn't say its issuer's CAA names is one.
 */
export function issuedWithinCaa(
  issuance: Issuance,
  allowed: readonly string[]
): boolean {
  if (allowed.length === 0) return true;
  const names = issuance.issuer?.caa_domains ?? [];
  return names.some((name) => allowed.includes(name.toLowerCase()));
}

/** Who issued a certificate, for a person: the authority's name as the log gives it. */
export const issuerName = (issuance: Issuance) =>
  issuance.issuer?.friendly_name ||
  issuance.issuer?.name ||
  "an unnamed issuer";

/**
 * The site's build, from a page of it: Next writes the build's id into the
 * data every page starts with (`"b":"<id>"`). Null where a page carries
 * none. A new id means a new build was deployed, whatever changed in it.
 */
export function buildIdOf(html: string): string | null {
  const found = /\\?"b\\?":\\?"([A-Za-z0-9_-]{6,64})\\?"/.exec(html);
  return found ? found[1] : null;
}
