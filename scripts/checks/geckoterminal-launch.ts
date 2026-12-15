/**
 * How soon after its launch a new DLMM Pro pool is on GeckoTerminal: its
 * price, its chart page, its first candle and its token's 24h figures
 * (docs/docs-index.md, step 61).
 *
 *   npm run check:geckoterminal [-- --minutes <n>] [--pools <n>]
 *
 * It watches GeckoTerminal's list of new DLMM Pro pools for an hour, or
 * `--minutes`, or until `--pools` of them have been through, and asks about
 * each new one what Bench's site would ask:
 * - whether it is listed, and with a price;
 * - the page the site puts in its chart's frame (geckoterminal-chart.ts),
 *   which is a 404 until GeckoTerminal knows the pool;
 * - the request for its first candle (first-candles.ts), with the same wait
 *   on GeckoTerminal's side: its answers are kept for 10 seconds;
 * - the request for its token's 24h figures (market-trends.ts).
 * One line a pool, in seconds after its first trade: GeckoTerminal lists a
 * pool once it has one, and a launch on Bench opens the pool and makes the
 * first trade in the same transaction. The check learns of a pool from that
 * list, which can be some 20 seconds behind the candle itself (seen
 * 2026-12-14): what GeckoTerminal had earlier shows the moment of the
 * listing.
 * Every token of Bench's trades in such a pool, so one that launches
 * meanwhile shows among them, by its name.
 *
 * Reads only, and no wallet or RPC is involved. COINGECKO_API_KEY comes from
 * .env.local and is never printed. About 750 credits an hour of the plan's
 * 500,000 a month. Exit code 0 when every pool had its candle within three
 * minutes of its listing, or none opened; 1 when one didn't; 2 when the
 * check couldn't start or CoinGecko refuses the key.
 */
import {
  askCoinGecko,
  COINGECKO_ONCHAIN_URL,
} from "../../app/lib/server/coingecko";
import { firstCandleUrl, hasCandle } from "../../app/lib/server/first-candles";
import {
  dayFiguresOf,
  dayFiguresUrl,
} from "../../app/lib/server/market-trends";
import { geckoterminalChartUrl } from "../../app/lib/market/geckoterminal-chart";
import {
  after,
  firstTradeAt,
  parseLaunchArguments,
  poolsSince,
  type LaunchCheckArguments,
  type ListedPool,
} from "../lib/geckoterminal-launch";

const USAGE =
  "usage: npm run check:geckoterminal [-- --minutes <n>] [--pools <n>]";
/** How often the list of new pools is asked for. */
const LIST_EVERY_MS = 5_000;
/** How often a new pool's chart page, first candle and figures are asked for. */
const POOL_EVERY_MS = 2_000;
/** How long a new pool gets to have them all, from its listing. */
const POOL_WAIT_MS = 3 * 60_000;

let parsed: LaunchCheckArguments;
try {
  parsed = parseLaunchArguments(process.argv.slice(2));
} catch (error) {
  console.error(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}
const apiKey = process.env.COINGECKO_API_KEY?.trim() ?? "";
if (!apiKey) {
  console.error("COINGECKO_API_KEY isn't set (.env.local)");
  process.exit(2);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/** CoinGecko's answer, or null; what went wrong is said once per code. */
const said = new Set<string>();
async function ask(url: string): Promise<unknown> {
  const answer = await askCoinGecko(url, apiKey, fetch);
  if (typeof answer !== "string") return answer.body;
  if (answer === "http_401" || answer === "http_403") {
    console.error(`CoinGecko refuses the key (${answer})`);
    process.exit(2);
  }
  // A 404 is the answer for a pool GeckoTerminal doesn't know yet.
  if (answer !== "http_404" && !said.has(answer)) {
    said.add(answer);
    console.error(`CoinGecko: ${answer}`);
  }
  return null;
}

/** Whether GeckoTerminal has the page the site shows this pool's chart in. */
async function hasChartPage(pool: string): Promise<boolean> {
  try {
    const response = await fetch(geckoterminalChartUrl({ pool }), {
      signal: AbortSignal.timeout(10_000),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

/** Whether GeckoTerminal has either of a token's 24h figures. */
async function hasDayFigures(mint: string): Promise<boolean> {
  const day = dayFiguresOf(await ask(dayFiguresUrl(mint)), mint);
  return (
    day !== "bad_answer" &&
    (day.change24hPct !== null || day.volume24hUsd !== null)
  );
}

/** Asks again and again until `there` says so, or its time is over: when it did, or null. */
async function whenThere(
  there: () => Promise<boolean>
): Promise<number | null> {
  const giveUpAt = Date.now() + POOL_WAIT_MS;
  for (;;) {
    if (await there()) return Date.now();
    if (Date.now() >= giveUpAt) return null;
    await pause(POOL_EVERY_MS);
  }
}

/** Follows one new pool and says when it had what: how long after its first trade its candle was there, or null. */
async function follow(
  pool: ListedPool,
  listedAt: number
): Promise<number | null> {
  const [pageAt, candleAt, figuresAt] = await Promise.all([
    whenThere(() => hasChartPage(pool.address)),
    whenThere(
      async () => hasCandle(await ask(firstCandleUrl(pool.address))) === true
    ),
    whenThere(() => hasDayFigures(pool.mint)),
  ]);
  const tradedAt = firstTradeAt(
    await ask(
      `${COINGECKO_ONCHAIN_URL}/networks/solana/pools/${encodeURIComponent(pool.address)}/trades`
    )
  );
  // Where the first trade isn't known, the pool's creation stands in.
  const from = tradedAt ?? pool.createdAt;
  const since = (at: number | null) => after(at, from);
  console.log(
    `${pool.name}  ${pool.address}  created ${clock(pool.createdAt)} UTC, ${
      tradedAt === null
        ? "first trade unknown. After its creation:"
        : `first trade ${clock(tradedAt)}. After it:`
    } ${pool.priced ? "listed with a price" : "listed"} ${since(listedAt)}, chart page ${since(pageAt)}, first candle ${since(candleAt)}, 24h figures ${since(figuresAt)}`
  );
  return candleAt === null ? null : candleAt - from;
}

const startedAt = Date.now();
const until = startedAt + parsed.minutes * 60_000;
console.log(
  `Watching for new DLMM Pro pools until ${clock(until)} UTC${
    parsed.pools === null ? "" : `, or until ${parsed.pools} have opened`
  }.`
);
const seen = new Set<string>();
const followed: Array<Promise<number | null>> = [];
for (let round = 0; Date.now() < until; round++) {
  // `round` makes each request an address of its own: GeckoTerminal's answers
  // are kept for 30 seconds by address, and this one is to be fresh.
  const body = await ask(
    `${COINGECKO_ONCHAIN_URL}/pools/megafilter?networks=solana&dexes=meteora-dlmm-pro&sort=pool_created_at_desc&t=${startedAt}-${round}`
  );
  for (const pool of poolsSince(body, startedAt) ?? []) {
    if (seen.has(pool.address) || seen.size === parsed.pools) continue;
    seen.add(pool.address);
    followed.push(follow(pool, Date.now()));
  }
  if (seen.size === parsed.pools) break;
  await pause(LIST_EVERY_MS);
}

const took = await Promise.all(followed);
const inTime = took.filter((ms) => ms !== null);
if (took.length === 0) console.log("No new DLMM Pro pool opened.");
else
  console.log(
    `${inTime.length} of ${took.length} had their first candle within ${POOL_WAIT_MS / 60_000} minutes of their listing${
      inTime.length > 0
        ? `, the slowest ${Math.round(Math.max(...inTime) / 1000)} s after its first trade`
        : ""
    }.`
  );
process.exit(inTime.length === took.length ? 0 : 1);
