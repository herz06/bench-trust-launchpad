import "server-only";

/**
 * Where a browser's address comes from, for the limits per browser
 * (passkey-runtime.ts: clientOf; the passkey review's finding 3). Which
 * header can be trusted depends on what stands in front of Bench, so
 * production names it (CLIENT_ADDRESS_HEADER), and a server without it
 * doesn't start (`checkClientAddressAtStart`, from instrumentation.ts):
 *
 * - `cf-connecting-ip`: every request comes through Cloudflare, which sets
 *   it to the visitor's address. Only where the origin answers nothing that
 *   doesn't come through Cloudflare: anyone who reaches it directly can send
 *   the header themselves.
 * - `x-forwarded-for:<n>`: n proxies stand in front of Bench, each adding
 *   the address it was reached from to the end of X-Forwarded-For. The
 *   browser's address is then the n-th from the right, the one the outermost
 *   proxy added. Never the first: that one the client writes itself, and
 *   proxies that add to the header keep it (Cloudflare and nginx's
 *   `$proxy_add_x_forwarded_for` among them). Next itself sets the header
 *   only where none came, so without a proxy the client chooses it whole.
 *
 * A request that doesn't carry what the setting expects (no
 * cf-connecting-ip, fewer than n addresses) has no address: such requests
 * share one key, `unknown`, which no proxy's request ever counts against.
 *
 * Development and tests without the setting take `x-forwarded-for:1`: `next
 * dev` has no proxy, and Next sets the header to the socket's address.
 */
export type ClientAddressSource =
  | { header: "cf-connecting-ip" }
  | { header: "x-forwarded-for"; proxies: number };

/** Development's and the tests' source where CLIENT_ADDRESS_HEADER isn't set. */
export const DEVELOPMENT_CLIENT_ADDRESS: ClientAddressSource = {
  header: "x-forwarded-for",
  proxies: 1,
};

/** What a setting must be: the reason given for one that isn't. */
export const CLIENT_ADDRESS_RULE =
  "must be cf-connecting-ip, or x-forwarded-for:<n> where n (1 to 9) proxies in front of Bench each add to that header";

/**
 * CLIENT_ADDRESS_HEADER as a source: null where it isn't set, "invalid" for
 * text that isn't one (env.ts refuses it).
 */
export function parseClientAddressSource(
  text: string | undefined
): ClientAddressSource | null | "invalid" {
  if (text === undefined) return null;
  const value = text.trim().toLowerCase();
  if (value === "cf-connecting-ip") return { header: "cf-connecting-ip" };
  const forwarded = /^x-forwarded-for:([1-9])$/.exec(value);
  if (forwarded)
    return { header: "x-forwarded-for", proxies: Number(forwarded[1]) };
  return "invalid";
}

/** The browser's address as the setting's header gives it, as text; null where the request carries none. */
export function clientAddressOf(
  headers: Headers,
  source: ClientAddressSource
): string | null {
  if (source.header === "cf-connecting-ip")
    return headers.get("cf-connecting-ip");
  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim());
  // Counted from the right: the proxies' own entries are the last ones.
  if (entries.length < source.proxies) return null;
  const entry = entries[entries.length - source.proxies];
  return entry === "" ? null : entry;
}

/** The setting in words, for the line at start: which header, never a value. */
function described(source: ClientAddressSource): string {
  return source.header === "cf-connecting-ip"
    ? "cf-connecting-ip (every request through Cloudflare)"
    : `the address the outermost of ${source.proxies} ${source.proxies === 1 ? "proxy" : "proxies"} added to x-forwarded-for`;
}

/**
 * The check at start (instrumentation.ts): production must name where the
 * browser's address comes from, or the process doesn't start. One line when
 * a setting is there.
 */
export function checkClientAddressAtStart(
  settings: {
    NODE_ENV: string;
    CLIENT_ADDRESS: ClientAddressSource | null;
  },
  log: (line: string) => void = (line) => console.info(line)
): void {
  if (settings.CLIENT_ADDRESS === null) {
    if (settings.NODE_ENV === "production")
      throw new Error(
        `CLIENT_ADDRESS_HEADER is required in production: it ${CLIENT_ADDRESS_RULE.replace(/^must be/, "is")}`
      );
    return;
  }
  log(
    `[client-address] a browser's address is ${described(settings.CLIENT_ADDRESS)}`
  );
}
