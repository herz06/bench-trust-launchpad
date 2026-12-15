"use client";

import { useState } from "react";
import useSWR from "swr";
import { TokenChart } from "../../components/token-chart";
import type { ChartTheme } from "../../lib/market/chart-theme";
import { useMarketToken, useMarketTokens } from "../../lib/hooks/use-market";
import type {
  MarketAmount,
  MarketPrice,
  MarketToken,
  SolUsdRate,
} from "../../lib/market/types";

/**
 * The market's numbers as Bench's routes give them, for a look at the real
 * thing before step 9 builds the token pages:
 *
 * - every live token's price, market cap and "trusted with", in dollars
 *   first and in SOL, kept up to date by the same hooks the pages will use
 *   (`GET /api/market/tokens`, polled);
 * - one token's pulls as its own route lists them
 *   (`GET /api/market/tokens/<n>`), and everything Bench has stored of it:
 *   fee claims, collections and each pull's check with its verdict
 *   (`GET /api/dev/market`, dev builds only);
 * - the chart: GeckoTerminal's or Birdeye's, embedded, where they follow
 *   the cluster, a note where they don't. Both know mainnet only, so the last
 *   section embeds either for any mainnet token, as a token's page does.
 *
 * Read-only: nothing here signs or sends anything.
 */

/** A stored event and a stored check, as `GET /api/dev/market` answers them: big integers as decimal strings. */
type StoredEvent = {
  signature: string;
  ordinal: number;
  kind: string;
  slot: string;
  blockTime: string;
  pullNumber: number | null;
  paidLamports: string | null;
  keptLamports: string | null;
  feesLamports: string | null;
  benchFeesLamports: string | null;
  tokensSold: string | null;
};
type StoredOutflow = {
  signature: string;
  slot: string;
  txIndex: number | null;
  leader: string | null;
  solOutLamports: string;
  tokenDelta: string;
};
type StoredCheck = {
  pullSignature: string;
  pullNumber: number | null;
  slot: string;
  txIndex: number;
  leader: string | null;
  windowStartSlot: string | null;
  outflows: StoredOutflow[];
  verdict: string;
};
type Stored = { events: StoredEvent[]; checks: StoredCheck[] };

async function fetchStored(number: number): Promise<Stored> {
  const response = await fetch(`/api/dev/market?number=${number}`, {
    cache: "no-store",
  });
  const body = (await response.json().catch(() => null)) as
    (Partial<Stored> & { error?: { message?: string } }) | null;
  if (!response.ok || !body?.events || !body.checks)
    throw new Error(
      body?.error?.message ?? `/api/dev/market answered ${response.status}`
    );
  return { events: body.events, checks: body.checks };
}

const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Lamports as SOL, exactly. */
function sol(lamports: string | null): string {
  if (lamports === null) return "–";
  const value = BigInt(lamports);
  const fraction = (value % LAMPORTS_PER_SOL)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${value / LAMPORTS_PER_SOL}${fraction ? `.${fraction}` : ""} SOL`;
}

/**
 * Whether a stored row is one a person has to look at: an instruction
 * stored without its amounts (its logs were cut off), or a transaction of
 * which it can't be told what Bench's program did in it.
 */
const notReadWhole = (event: StoredEvent) =>
  event.kind === "unreadable" || event.feesLamports === null;

const when = (unixSeconds: number | string) =>
  new Date(Number(unixSeconds) * 1000).toLocaleString();
const short = (text: string) => `${text.slice(0, 8)}…${text.slice(-4)}`;
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Dollars first; the SOL figure beside them, or alone where there is no rate. */
function Figure({ figure }: { figure: MarketAmount | MarketPrice }) {
  return figure.usd === null ? (
    <span className="font-mono">{figure.sol} SOL</span>
  ) : (
    <span className="font-mono">
      ${figure.usd}{" "}
      <span className="text-xs text-muted">({figure.sol} SOL)</span>
    </span>
  );
}

function Rate({ solUsd }: { solUsd: SolUsdRate | null }) {
  if (!solUsd)
    return (
      <p className="text-sm text-muted">
        No SOL/USD rate: every figure is in SOL. Set{" "}
        <code>COINGECKO_API_KEY</code> in <code>.env.local</code> for dollars.
      </p>
    );
  return (
    <p className="text-sm text-muted">
      1 SOL = <span className="font-mono">${solUsd.usd}</span>, by CoinGecko as
      of {when(solUsd.asOf)}
      {solUsd.stale
        ? ". CoinGecko didn't answer the last time: this is the rate from before."
        : "."}
    </p>
  );
}

function notes(token: MarketToken): string {
  return [token.atMinimum ? "at the pool's minimum: nobody can sell" : ""]
    .filter(Boolean)
    .join("; ");
}

/** One token: its numbers, its chart, its pulls, and what Bench has stored of it. */
function TokenDetail({ number }: { number: number }) {
  const { market, error } = useMarketToken(number);
  const stored = useSWR(["dev-market", number] as const, ([, asked]) =>
    fetchStored(asked)
  );
  if (!market)
    return (
      <p className="text-sm text-muted">
        {error ? `Couldn't load TT ${number}: ${error.message}` : "Loading…"}
      </p>
    );
  // The numbers below are a live token's.
  if (!market.token)
    return (
      <p className="text-sm text-muted">
        TT {number} isn&apos;t live: its Trusted Sale{" "}
        {market.sale.phase === "open" ? "is open" : `is ${market.sale.phase}`}.
      </p>
    );
  const { token, chart, pullHistory } = market;
  const fees = (stored.data?.events ?? []).reduce(
    (sum, event) => ({
      all: sum.all + BigInt(event.feesLamports ?? "0"),
      bench: sum.bench + BigInt(event.benchFeesLamports ?? "0"),
    }),
    { all: 0n, bench: 0n }
  );

  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted">Mint</dt>
        <dd className="break-all font-mono">{token.mint}</dd>
        <dt className="text-muted">Pool</dt>
        <dd className="break-all font-mono">{token.pool}</dd>
        <dt className="text-muted">Price</dt>
        <dd>
          <Figure figure={token.price} />
        </dd>
        <dt className="text-muted">Market cap</dt>
        <dd>
          <Figure figure={token.marketCap} />
        </dd>
        <dt className="text-muted">Trusted with</dt>
        <dd>
          <Figure figure={token.trustedWith} />
        </dd>
        <dt className="text-muted">Pulls</dt>
        <dd className="font-mono">
          {token.pulls}
          {token.lastPullAt !== null && `, the last ${when(token.lastPullAt)}`}
        </dd>
        {notes(token) && (
          <>
            <dt className="text-muted">Note</dt>
            <dd>{notes(token)}</dd>
          </>
        )}
      </dl>

      <TokenChart source={chart} mint={token.mint} pool={token.pool} />

      <div className="space-y-2">
        <h3 className="font-semibold">
          Pulls, as the token&apos;s route lists them
        </h3>
        {pullHistory === null ? (
          <p className="text-sm text-muted">
            Bench&apos;s record can&apos;t be read right now.
          </p>
        ) : pullHistory.length === 0 ? (
          <p className="text-sm text-muted">
            None stored
            {token.pulls > 0
              ? ` yet: the chain counts ${token.pulls}. They are read once they are final; run npm run index-tokens -- --run, or look again in a moment.`
              : "."}
          </p>
        ) : (
          <ul className="space-y-1 text-sm">
            {pullHistory.map((pull) => (
              <li key={pull.signature}>
                <span className="font-mono">#{pull.number ?? "?"}</span>{" "}
                {when(pull.at)}:{" "}
                {pull.paid === null ? (
                  "what it paid isn't on record (its logs were cut off)"
                ) : (
                  <>
                    paid <span className="font-mono">{pull.paid.sol} SOL</span>
                  </>
                )}
                {pull.kept !== null &&
                  pull.kept.lamports !== "0" &&
                  `, ${pull.kept.sol} SOL left waiting for the owner`}{" "}
                <span
                  className="font-mono text-xs text-muted"
                  title={pull.signature}
                >
                  {short(pull.signature)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-2">
        <h3 className="font-semibold">What Bench has stored (dev only)</h3>
        {stored.error ? (
          <p className="text-sm text-destructive">{message(stored.error)}</p>
        ) : !stored.data ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          <>
            <p className="text-sm text-muted">
              {stored.data.events.length} event(s); fees taken out of the
              position so far{" "}
              <span className="font-mono">{sol(fees.all.toString())}</span>, of
              which Bench&apos;s half{" "}
              <span className="font-mono">{sol(fees.bench.toString())}</span>.
            </p>
            <ul className="space-y-1 text-sm">
              {stored.data.events.map((event) => (
                <li key={`${event.signature}:${event.ordinal}`}>
                  <span className="font-mono">{event.kind}</span>{" "}
                  {when(event.blockTime)}
                  {event.paidLamports !== null &&
                    `, paid ${sol(event.paidLamports)}`}
                  {event.keptLamports !== null &&
                    event.keptLamports !== "0" &&
                    `, kept ${sol(event.keptLamports)}`}
                  {event.feesLamports !== null &&
                    `, fees ${sol(event.feesLamports)}`}
                  {notReadWhole(event) &&
                    (event.kind === "unreadable"
                      ? ": what Bench's program did in it can't be told"
                      : ", stored without its amounts")}{" "}
                  <span
                    className="font-mono text-xs text-muted"
                    title={event.signature}
                  >
                    {short(event.signature)}
                  </span>
                </li>
              ))}
            </ul>
            {stored.data.checks.map((check) => (
              <div key={check.pullSignature} className="text-sm">
                <p>
                  Pull #{check.pullNumber ?? "?"}:{" "}
                  <span className="font-mono">{check.verdict}</span>. Place{" "}
                  {check.txIndex} in slot {check.slot}, validator{" "}
                  <span className="font-mono" title={check.leader ?? ""}>
                    {check.leader ? short(check.leader) : "unknown"}
                  </span>
                  ; window{" "}
                  {check.windowStartSlot === null
                    ? "unknown (not through Bench)"
                    : `from slot ${check.windowStartSlot}`}
                  .
                </p>
                {check.outflows.map((outflow) => (
                  <p key={outflow.signature} className="pl-4 text-muted">
                    <span className="font-mono" title={outflow.signature}>
                      {short(outflow.signature)}
                    </span>{" "}
                    took {sol(outflow.solOutLamports)},{" "}
                    {BigInt(outflow.tokenDelta) > 0n
                      ? "a sell"
                      : BigInt(outflow.tokenDelta) < 0n
                        ? "liquidity withdrawn"
                        : "no tokens moved"}
                    , {(BigInt(check.slot) - BigInt(outflow.slot)).toString()}{" "}
                    slot(s) before the pull
                  </p>
                ))}
              </div>
            ))}
            {stored.data.checks.length === 0 && (
              <p className="text-sm text-muted">No pull checked yet.</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function MarketDev() {
  const { market, error } = useMarketTokens();
  const [selected, setSelected] = useState<number | null>(null);
  /** Bench's own test token on mainnet, TT 99000002: any other can be named. */
  const [preview, setPreview] = useState({
    mint: "QxsVnU33C7DJFAngmcJMVWhemibd4Y1mZQtJhVM3mbX",
    pool: "D7GPri4QrFaaDzE6hkC7yXYoukGK1jTmTJiZzrmGZquq",
  });
  const [shown, setShown] = useState<{ mint: string; pool: string } | null>(
    null
  );
  /** null: as the site is shown, which is what a token's page does. */
  const [chartTheme, setChartTheme] = useState<ChartTheme | null>(null);
  const [chartSource, setChartSource] = useState<"geckoterminal" | "birdeye">(
    "geckoterminal"
  );

  return (
    <main className="mx-auto w-full max-w-4xl space-y-6 px-4 py-10 text-foreground">
      <header className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted">
          Dev only
        </p>
        <h1 className="text-2xl font-semibold">Market</h1>
        <p className="text-sm text-muted">
          Every live token&apos;s numbers as Bench&apos;s routes give them: read
          from the chain, in dollars first. The chart is GeckoTerminal&apos;s or
          Birdeye&apos;s; a pull is listed, not drawn on it. This page exists
          only in dev builds.
        </p>
      </header>

      <section className="space-y-3 rounded-xl border border-border bg-card p-5">
        <h2 className="text-lg font-semibold">Live tokens</h2>
        {error && (
          <p className="text-sm text-destructive">
            Couldn&apos;t load the numbers: {error.message}
          </p>
        )}
        {!market ? (
          !error && <p className="text-sm text-muted">Loading…</p>
        ) : (
          <>
            <Rate solUsd={market.solUsd} />
            {market.tokens.length === 0 ? (
              <p className="text-sm text-muted">No token is live.</p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="text-xs uppercase tracking-wider text-muted">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Token</th>
                    <th className="py-1 pr-3 font-medium">Price</th>
                    <th className="py-1 pr-3 font-medium">Market cap</th>
                    <th className="py-1 pr-3 font-medium">Trusted with</th>
                    <th className="py-1 font-medium">Pulls</th>
                  </tr>
                </thead>
                <tbody>
                  {market.tokens.map((token) => (
                    <tr
                      key={token.mint}
                      className={`cursor-pointer border-t border-border align-top ${
                        selected === token.number ? "bg-primary/5" : ""
                      }`}
                      onClick={() => setSelected(token.number)}
                    >
                      <td className="py-2 pr-3 font-semibold">
                        TT {token.number}
                      </td>
                      <td className="py-2 pr-3">
                        <Figure figure={token.price} />
                      </td>
                      <td className="py-2 pr-3">
                        <Figure figure={token.marketCap} />
                      </td>
                      <td className="py-2 pr-3">
                        <Figure figure={token.trustedWith} />
                      </td>
                      <td className="py-2">
                        {token.pulls}
                        {token.lastPullAt !== null && (
                          <span className="text-xs text-muted">
                            {" "}
                            (last {when(token.lastPullAt)})
                          </span>
                        )}
                        {notes(token) && (
                          <span className="block text-xs text-muted">
                            {notes(token)}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>

      {selected !== null && (
        <section className="space-y-4 rounded-xl border border-border bg-card p-5">
          <h2 className="text-lg font-semibold">TT {selected}</h2>
          <TokenDetail key={selected} number={selected} />
        </section>
      )}

      <section className="space-y-3 rounded-xl border border-border bg-card p-5">
        <h2 className="text-lg font-semibold">
          Either chart, with a mainnet token
        </h2>
        <p className="text-sm text-muted">
          GeckoTerminal and Birdeye follow mainnet only, so this server&apos;s
          tokens have no chart here. Name any mainnet token and its pool to see
          the chart as a token&apos;s page embeds it: the fields name
          Bench&apos;s own test token TT 99000002.
        </p>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <input
            className="rounded-lg border border-border bg-transparent px-3 py-2 font-mono"
            placeholder="Mint"
            value={preview.mint}
            onChange={(event) =>
              setPreview({ ...preview, mint: event.target.value.trim() })
            }
          />
          <input
            className="rounded-lg border border-border bg-transparent px-3 py-2 font-mono"
            placeholder="Pool"
            value={preview.pool}
            onChange={(event) =>
              setPreview({ ...preview, pool: event.target.value.trim() })
            }
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            disabled={!preview.mint || !preview.pool}
            onClick={() => setShown({ ...preview })}
          >
            Show the chart
          </button>
          <span className="text-sm text-muted">From</span>
          {(["geckoterminal", "birdeye"] as const).map((source) => (
            <button
              key={source}
              aria-pressed={chartSource === source}
              className={`rounded-lg border px-3 py-2 text-sm ${
                chartSource === source
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border"
              }`}
              onClick={() => setChartSource(source)}
            >
              {source === "geckoterminal" ? "GeckoTerminal" : "Birdeye"}
            </button>
          ))}
          <span className="text-sm text-muted">Chart colours</span>
          {([null, "dark", "light"] as const).map((theme) => (
            <button
              key={theme ?? "site"}
              aria-pressed={chartTheme === theme}
              className={`rounded-lg border px-3 py-2 text-sm ${
                chartTheme === theme
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border"
              }`}
              onClick={() => setChartTheme(theme)}
            >
              {theme === null
                ? "As the site"
                : theme === "dark"
                  ? "Dark"
                  : "Light"}
            </button>
          ))}
        </div>
        {shown && (
          <TokenChart
            key={`${shown.mint}:${shown.pool}`}
            source={chartSource}
            mint={shown.mint}
            pool={shown.pool}
            theme={chartTheme ?? undefined}
          />
        )}
      </section>
    </main>
  );
}
