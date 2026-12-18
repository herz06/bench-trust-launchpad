/**
 * What scripts/checks/geckoterminal-launch.ts reads of its arguments, of
 * GeckoTerminal's list of new pools and of a pool's trades there. Pure, so
 * `npm test` covers it.
 */

export type LaunchCheckArguments = {
  /** How long to wait for new pools, in minutes. */
  minutes: number;
  /** After how many new pools to stop; null: none, the time alone. */
  pools: number | null;
};

/** How long the check waits for new pools unless told otherwise. */
export const DEFAULT_MINUTES = 60;

/**
 * `--minutes <n>` and `--pools <n>`, each a whole number from 1, once at the
 * most. Throws with words for whoever typed them.
 */
export function parseLaunchArguments(
  argv: readonly string[]
): LaunchCheckArguments {
  const given = new Map<string, number>();
  for (let at = 0; at < argv.length; at += 2) {
    const flag = argv[at];
    if (flag !== "--minutes" && flag !== "--pools")
      throw new Error("only --minutes and --pools can be given");
    if (given.has(flag)) throw new Error(`${flag} is given twice`);
    const value = argv[at + 1] ?? "";
    if (!/^[1-9][0-9]{0,4}$/.test(value))
      throw new Error(`${flag} takes a whole number from 1`);
    given.set(flag, Number(value));
  }
  return {
    minutes: given.get("--minutes") ?? DEFAULT_MINUTES,
    pools: given.get("--pools") ?? null,
  };
}

export type ListedPool = {
  address: string;
  /** As GeckoTerminal names it: "TT23 / SOL". */
  name: string;
  /** The token it is the pool of, by its mint. */
  mint: string;
  /** When the pool was created, in unix milliseconds: its block's time, to the second. */
  createdAt: number;
  /** Whether it is listed with a price in dollars. */
  priced: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The mint of a listed pool's token, from `{ base_token: { data: { id: "solana_<mint>" } } }`; null where it isn't said. */
function baseMint(relationships: unknown): string | null {
  const token = isRecord(relationships) ? relationships.base_token : null;
  const data = isRecord(token) ? token.data : null;
  const id = isRecord(data) ? data.id : null;
  return typeof id === "string" && /^solana_[A-Za-z0-9]+$/.test(id)
    ? id.slice("solana_".length)
    : null;
}

/**
 * The pools of GeckoTerminal's list, `{ data: [{ attributes: { address,
 * name, pool_created_at, base_token_price_usd }, relationships: {
 * base_token: { data: { id: "solana_<mint>" } } } }, …] }`, created at
 * `since` (unix milliseconds) or later. One without an address, a token or
 * a time is left out; null where the answer isn't such a list.
 */
export function poolsSince(body: unknown, since: number): ListedPool[] | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  const pools: ListedPool[] = [];
  for (const entry of body.data as unknown[]) {
    if (!isRecord(entry)) continue;
    const { attributes } = entry;
    const mint = baseMint(entry.relationships);
    if (
      !isRecord(attributes) ||
      typeof attributes.address !== "string" ||
      mint === null
    )
      continue;
    const createdAt = Date.parse(String(attributes.pool_created_at));
    if (!(createdAt >= since)) continue;
    pools.push({
      address: attributes.address,
      name: typeof attributes.name === "string" ? attributes.name : "(no name)",
      mint,
      createdAt,
      priced: Number(attributes.base_token_price_usd) > 0,
    });
  }
  return pools;
}

/** How many of a pool's trades GeckoTerminal lists: its newest. */
export const TRADES_LISTED = 300;

/**
 * When a pool was first traded in, in unix milliseconds: the oldest of
 * GeckoTerminal's list of its trades, `{ data: [{ attributes: {
 * block_timestamp } }, …] }`. Null where there is none, where the answer
 * isn't such a list, and where the list is full: it holds the newest alone
 * then.
 */
export function firstTradeAt(body: unknown): number | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  if (body.data.length >= TRADES_LISTED) return null;
  let first: number | null = null;
  for (const entry of body.data as unknown[]) {
    const attributes = isRecord(entry) ? entry.attributes : null;
    const at = isRecord(attributes)
      ? Date.parse(String(attributes.block_timestamp))
      : NaN;
    if (Number.isFinite(at) && (first === null || at < first)) first = at;
  }
  return first;
}

/** "42 s" after `since`, both in unix milliseconds; "—" where it never came. */
export const after = (at: number | null, since: number): string =>
  at === null ? "—" : `${Math.max(0, Math.round((at - since) / 1000))} s`;
