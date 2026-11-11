"use client";

import { useState } from "react";
import { TokenChart } from "../../components/token-chart";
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
 * - one token's numbers from its own route (`GET /api/market/tokens/<n>`);
 * - the chart: Birdeye's embedded widget where Birdeye follows the cluster,
 *   a note where it doesn't. Birdeye knows mainnet only, so the last section
 *   embeds the widget for any mainnet token, to see what it offers.
 *
 * Read-only: nothing here signs or sends anything.
 */

const when = (unixSeconds: number) =>
  new Date(unixSeconds * 1000).toLocaleString();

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
        <code>BIRDEYE_API_KEY</code> in <code>.env.local</code> for dollars.
      </p>
    );
  return (
    <p className="text-sm text-muted">
      1 SOL = <span className="font-mono">${solUsd.usd}</span>, by Birdeye as of{" "}
      {when(solUsd.asOf)}
      {solUsd.stale
        ? ". Birdeye didn't answer the last time: this is the rate from before."
        : "."}
    </p>
  );
}

function notes(token: MarketToken): string {
  return [
    token.atMinimum ? "at the pool's minimum: nobody can sell" : "",
    token.restartPending ? "a restart is owed: no pull until it has run" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/** One token: its numbers and its chart. */
function TokenDetail({ number }: { number: number }) {
  const { market, error } = useMarketToken(number);
  if (!market)
    return (
      <p className="text-sm text-muted">
        {error ? `Couldn't load TT ${number}: ${error.message}` : "Loading…"}
      </p>
    );
  const { token, chart } = market;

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
    </div>
  );
}

export function MarketDev() {
  const { market, error } = useMarketTokens();
  const [selected, setSelected] = useState<number | null>(null);
  const [preview, setPreview] = useState({ mint: "", pool: "" });
  const [shown, setShown] = useState<{ mint: string; pool: string } | null>(
    null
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
          from the chain, in dollars first. The chart is Birdeye&apos;s; a pull
          is listed, not drawn on it. This page exists only in dev builds.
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
          Birdeye&apos;s widget, with a mainnet token
        </h2>
        <p className="text-sm text-muted">
          Birdeye follows mainnet only, so Bench&apos;s own tokens have no chart
          here. Name any mainnet token and its DAMM v2 pool to see the widget as
          a token page will embed it: does it offer market cap and SOL prices,
          and does it stay on the pool named?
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
        <button
          className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          disabled={!preview.mint || !preview.pool}
          onClick={() => setShown({ ...preview })}
        >
          Show the chart
        </button>
        {shown && (
          <TokenChart
            key={`${shown.mint}:${shown.pool}`}
            source="birdeye"
            mint={shown.mint}
            pool={shown.pool}
          />
        )}
      </section>
    </main>
  );
}
