"use client";

import { useState } from "react";
import type { Address } from "@solana/kit";
import {
  useMarketToken,
  useMarketTokens,
  useMarketTrades,
  useSolUsdHours,
  useTokenConnections,
} from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { useHoldings } from "@/app/lib/hooks/use-portfolio";
import type { KnownPerson } from "@/app/lib/identity/types";
import { geckoterminalIntervalFor } from "@/app/lib/market/geckoterminal-chart";
import { ownerOf } from "@/app/lib/market/trade-rows";
import { tradeAmountLabel, tradeUsdRate } from "@/app/lib/market/hour-rates";
import { pullTakenOut, rowsWithPulls } from "@/app/lib/market/trades-list";
import type {
  MarketLiveTokenPayload,
  MarketPull,
  SolUsdRate,
} from "@/app/lib/market/types";
import {
  ago,
  agoLabel,
  formatPct,
  formatUsd,
  lamportsLabel,
  money,
  priceLabel,
} from "@/app/lib/money";
import { handleOf, tokenLabel, type People } from "@/app/lib/people/join";
import { CONNECTIONS_SHOWN } from "@/app/lib/people/shown-connections";
import {
  connectionCircles,
  type ConnectionCircle,
} from "@/app/lib/people/token-connections";
import { valueOf } from "@/app/lib/portfolio/positions";
import { useSession } from "@/app/lib/session/session";
import { formatTokens } from "@/app/lib/trade/amounts";
import { TokenChart } from "../token-chart";
import { AppShell } from "./app-shell";
import { Avatar, CopyAddress, TapTooltip, XLink } from "./bench-ui";
import { SaleNotOpen, SalePage } from "./sale-view";
import { TokenAvatar } from "./token-avatar";
import { BackLink, type From } from "./token-back-link";
import { TopHoldersList } from "./top-holders";
import { TradeBox } from "./trade-box";

export type { From };

/**
 * One connection: their picture where the viewer may see them, its TT
 * number in a circle otherwise (2026-12-02: "the profile pictures should
 * also show in the token page under connections- but there only the one
 * the person can see, not the standard token image"); on hover, who it is
 * and what its owner is trusted with. The viewer's own connections come
 * first, with no ring and no "your connection" since 2026-11-30 (UI round
 * 10: their name already shows who they are).
 */
function ConnectionCircleView({ circle }: { circle: ConnectionCircle }) {
  const name = tokenLabel(circle.number, circle.person ?? undefined);
  const tip = `${name} · ${
    circle.trustedWith
      ? `trusted with ${money(circle.trustedWith)}`
      : "not live yet"
  }`;
  return (
    <TapTooltip tip={tip}>
      {circle.person ? (
        <button type="button" className="cn-tt cn-pic" aria-label={tip}>
          <Avatar
            handle={`@${handleOf(circle.person)}`}
            url={circle.person.avatarUrl}
          />
        </button>
      ) : (
        <button type="button" className="cn-tt" aria-label={tip}>
          <small>TT</small>
          <b>{circle.number}</b>
        </button>
      )}
    </TapTooltip>
  );
}

/**
 * The people the token's owner is connected with, by TT number, for
 * everyone (decided 2026-11-14), by picture where the viewer may see them
 * (2026-12-02): the viewer themselves first, then their own connections,
 * then by what each one's owner is trusted with. One line of the first 5, and "Show more"
 * beside the count opens all of them in the box itself, which grows down
 * its column (decided 2026-11-18: no pop-up). Names only where the viewer
 * may see the person (app/lib/people/token-connections.ts).
 */
function ConnectionBox({
  number,
  count,
  mutual,
  people,
}: {
  number: number;
  /** The token's public count; the list's own total once it is in, so the two never differ. */
  count: number | null;
  mutual: readonly number[];
  people: People;
}) {
  const [allShown, setAllShown] = useState(false);
  const { list } = useTokenConnections(number);
  const { market: tokens } = useMarketTokens();
  const circles = list
    ? connectionCircles({
        numbers: list.numbers,
        mutual,
        people,
        tokens: tokens?.tokens ?? [],
      })
    : null;
  const total = list?.total ?? count;
  const more = circles !== null && circles.length > CONNECTIONS_SHOWN;
  const shown =
    circles === null || (more && !allShown)
      ? circles?.slice(0, CONNECTIONS_SHOWN)
      : circles;
  return (
    <div className="panel cn-box">
      <div className="sec-head">
        <h3>Connections</h3>
        <span className="cn-head-end">
          <span className="note num">{total ?? "—"}</span>
          {more && (
            <button
              type="button"
              className="btn sm cn-showmore"
              aria-expanded={allShown}
              onClick={() => setAllShown((open) => !open)}
            >
              {allShown ? "Show less" : "Show more"}
            </button>
          )}
        </span>
      </div>
      {shown && shown.length > 0 && (
        <div className={`cn-avs${allShown ? " cn-grid" : ""}`}>
          {shown.map((circle) => (
            <ConnectionCircleView key={circle.number} circle={circle} />
          ))}
        </div>
      )}
      {allShown && list && list.total > list.numbers.length && (
        <p className="note">
          The first {list.numbers.length} of {list.total} are shown.
        </p>
      )}
    </div>
  );
}

/** An amount as a route writes it, a whole number in full; 0 for anything else. */
const units = (text: string): bigint =>
  /^[0-9]+$/.test(text) ? BigInt(text) : 0n;

/**
 * The token's trades, the newest first, as the chain has them
 * (app/lib/server/pool-trades.ts): each with its time, what was paid or
 * received and who traded. A trader is a token number, with the person
 * behind it where the viewer may see them, or a bare wallet. Amounts in
 * dollars at SOL's price in the trade's hour, the SOL in brackets (decided
 * 2026-11-18; app/lib/market/hour-rates.ts); in SOL alone where that hour's
 * price isn't known.
 *
 * The owner's pulls are rows of it too, each where its time puts it (the
 * user, 2026-12-03: "yes a pull row in trades"; app/lib/market/trades-list.ts):
 * "Pull", what it took out of the pool, and the owner as the trader.
 */
function TradesList({
  number,
  readAt,
  solUsd,
  people,
  pulls,
}: {
  number: number;
  /** Unix time, in seconds, of the page's newest numbers: what "ago" counts from. */
  readAt: number;
  /** Today's rate: for a trade of the last two hours whose hour has no price yet. */
  solUsd: SolUsdRate | null;
  people: People;
  /** The token's pulls, as its own route gives them; null where they can't be read. */
  pulls: readonly MarketPull[] | null;
}) {
  const { trades, more, loadMore, loadingMore, error } =
    useMarketTrades(number);
  const rows = rowsWithPulls(trades, pulls, more);
  const { rates } = useSolUsdHours(rows);
  return (
    <>
      <div className="tablewrap">
        <table className="trades">
          <thead>
            <tr>
              <th>Time</th>
              <th>Side</th>
              <th>Amount</th>
              <th>Tokens</th>
              <th>Trader</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((row) => {
              if (row.kind === "pull") {
                const takenOut = pullTakenOut(row.pull);
                return (
                  <tr key={row.key}>
                    <td title={new Date(row.at * 1_000).toUTCString()}>
                      {agoLabel(row.at, readAt)}
                    </td>
                    <td className="down">Pull</td>
                    <td className="num">
                      {takenOut === null
                        ? "—"
                        : tradeAmountLabel(
                            takenOut,
                            tradeUsdRate(row.at, rates, solUsd, readAt)
                          )}
                    </td>
                    <td className="num">—</td>
                    <td>
                      <span className="num">
                        {tokenLabel(number, people.get(number))}
                      </span>
                    </td>
                    <td>
                      <CopyAddress
                        address={row.pull.signature}
                        label="Transaction"
                      />
                    </td>
                  </tr>
                );
              }
              const { trade } = row;
              return (
                <tr key={row.key}>
                  <td
                    title={
                      trade.at === null
                        ? undefined
                        : new Date(trade.at * 1_000).toUTCString()
                    }
                  >
                    {trade.at === null ? "—" : agoLabel(trade.at, readAt)}
                  </td>
                  <td className={trade.side === "buy" ? "up" : "down"}>
                    {trade.side === "buy" ? "Buy" : "Sell"}
                  </td>
                  <td className="num">
                    {tradeAmountLabel(
                      trade.amount,
                      tradeUsdRate(trade.at, rates, solUsd, readAt)
                    )}
                  </td>
                  <td className="num">{formatTokens(units(trade.tokens))}</td>
                  <td>
                    {"tt" in trade.trader ? (
                      <span className="num">
                        {tokenLabel(
                          trade.trader.tt,
                          people.get(trade.trader.tt)
                        )}
                      </span>
                    ) : (
                      <CopyAddress
                        address={trade.trader.wallet}
                        label="Wallet"
                      />
                    )}
                  </td>
                  <td>
                    <CopyAddress
                      address={trade.signature}
                      label="Transaction"
                    />
                  </td>
                </tr>
              );
            })}
            {(rows === null || rows.length === 0) && (
              <tr>
                <td
                  colSpan={6}
                  style={{
                    textAlign: "center",
                    color: "var(--muted)",
                    padding: 28,
                  }}
                >
                  {trades
                    ? more
                      ? "No trades among the pool's newest transactions. Load more looks further back."
                      : "No trades yet."
                    : error
                      ? "The trades can't be read right now. Trying again."
                      : "Loading…"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {more && (
        <div className="cx-more">
          <button
            type="button"
            className="btn"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </>
  );
}

/**
 * Under the chart, one tab each: the token's trades, and its largest
 * holders (decided 2026-11-14). Top holders is read once its tab is first
 * opened; from then on both stay on the page, in one place with only the
 * chosen one shown, so switching tabs doesn't move the page (bench.css:
 * .hl-stack).
 */
function TokenActivity({
  number,
  readAt,
  solUsd,
  people,
  pulls,
}: {
  number: number;
  readAt: number;
  solUsd: SolUsdRate | null;
  people: People;
  pulls: readonly MarketPull[] | null;
}) {
  const [tab, setTab] = useState<"trades" | "holders">("trades");
  const [holdersOpened, setHoldersOpened] = useState(false);
  return (
    <div className="tp-trades">
      <nav className="subnav" role="tablist" aria-label="Trades and holders">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "trades"}
          onClick={() => setTab("trades")}
        >
          Trades
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "holders"}
          onClick={() => {
            setTab("holders");
            setHoldersOpened(true);
          }}
        >
          Top Holders
        </button>
      </nav>
      <div className="hl-stack">
        <div role="tabpanel" aria-label="Trades" data-shown={tab === "trades"}>
          <TradesList
            number={number}
            readAt={readAt}
            solUsd={solUsd}
            people={people}
            pulls={pulls}
          />
        </div>
        {holdersOpened && (
          <div
            role="tabpanel"
            aria-label="Top Holders"
            data-shown={tab === "holders"}
          >
            <TopHoldersList number={number} people={people} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * How far the price moved in the last 24 hours, beside the price, from
 * GeckoTerminal (decided 2026-11-14): "—" where there is no figure, as on
 * devnet, which GeckoTerminal doesn't follow.
 */
function DayChange({ change }: { change: number | null }) {
  return change === null ? (
    <span className="tp-chg note num">— 24h</span>
  ) : (
    <span className={`tp-chg num ${change >= 0 ? "up" : "down"}`}>
      {formatPct(change)} 24h
    </span>
  );
}

/**
 * "You hold $1.20": what the signed-in member holds of this token, at its
 * price, read by their own browser (app/lib/hooks/use-portfolio.ts). Nothing
 * for a visitor, or for a member who holds none.
 */
function YouHold({
  token,
  solUsd,
}: {
  token: MarketLiveTokenPayload["token"];
  solUsd: number | null;
}) {
  const { me } = useSession();
  const { holdings } = useHoldings(me?.wallet ?? null);
  const amount = holdings?.tokens.get(token.mint as Address)?.amount ?? 0n;
  const value = amount > 0n ? valueOf(amount, token.price.sol) : null;
  if (value === null) return null;
  return (
    <>
      {" "}
      <span className="pill live plain" style={{ fontSize: 11 }}>
        You hold {lamportsLabel(value, solUsd)}
      </span>
    </>
  );
}

function LivePage({
  market,
  owner,
  mutual,
  people,
  from,
}: {
  market: MarketLiveTokenPayload;
  /** Who is behind the token, where the viewer may see them. */
  owner: KnownPerson | null;
  /** The token numbers of the viewer's connections who are connected to the owner. */
  mutual: readonly number[];
  people: People;
  from: From;
}) {
  const { token } = market;
  return (
    <div className="tp">
      <BackLink from={from} />
      <div className="tp-head">
        <TokenAvatar owner={owner} pulls={token.pulls} size="lg" />
        <div className="tp-id">
          <h1>
            {tokenLabel(token.number, owner ?? undefined)}
            {owner && <XLink handle={owner.xHandle} />}
          </h1>
          <div className="note">
            <CopyAddress address={token.mint} label="Token address" /> · live{" "}
            {ago(token.launchedAt, market.readAt)}
            <YouHold token={token} solUsd={market.solUsd?.usd ?? null} />
          </div>
        </div>
        <div className="tp-price">
          <span className="price num">{priceLabel(token.price)}</span>
          <DayChange change={token.trend?.change24hPct ?? null} />
        </div>
      </div>
      <div className="tp-strip ts-strip">
        <div>
          <small>Market cap</small>
          <b className="num">{money(token.marketCap)}</b>
        </div>
        <div>
          <small>Trusted with</small>
          <b className="num">{money(token.trustedWith)}</b>
        </div>
        <div>
          <small>Holders</small>
          <b className="num">
            {market.holders === null
              ? "—"
              : market.holders.toLocaleString("en-US")}
          </b>
        </div>
        <div>
          {/* In place of the connections' count, which their box shows (decided 2026-11-18). */}
          <small>Volume (24h)</small>
          <b className="num">
            {token.trend?.volume24hUsd == null
              ? "—"
              : formatUsd(token.trend.volume24hUsd)}
          </b>
        </div>
      </div>
      {/* The chart, the trades right under it, the trade box and the
          connections beside them (bench.css: .tp-live; decided
          2026-11-18). */}
      <div className="tp-grid tp-live">
        <div className="tp-chart">
          <TokenChart
            source={market.chart}
            mint={token.mint}
            pool={token.pool}
            interval={geckoterminalIntervalFor(token.launchedAt, market.readAt)}
            className="h-full w-full"
          />
        </div>
        <aside className="tp-side">
          <TradeBox market={market} />
          <ConnectionBox
            number={token.number}
            count={token.connections}
            mutual={mutual}
            people={people}
          />
        </aside>
        <TokenActivity
          key={token.number}
          number={token.number}
          readAt={market.readAt}
          solUsd={market.solUsd}
          people={people}
          pulls={market.pullHistory}
        />
      </div>
      {market.solUsd === null && (
        <span className="note">Prices are shown in SOL for now.</span>
      )}
    </div>
  );
}

/**
 * Whether the owner under `key` was confirmed by any answer this visit:
 * true from the first answer that confirmed them, for as long as the key
 * stays the same.
 */
function useConfirmedOnce(key: string | null, confirmed: boolean): boolean {
  const [seen, setSeen] = useState<string | null>(null);
  // Kept from an earlier answer: set while rendering, as React allows for
  // what follows from the answers themselves.
  if (key !== null && confirmed && seen !== key) setSeen(key);
  return confirmed || (key !== null && seen === key);
}

/**
 * A token's page, by its number: `TT 12` is /token/12. One address for the
 * token's whole life (docs/docs-index.md, step 9, parts 3 and 5): the page
 * of its trusted sale until it is live, the live token's page from then
 * on, and before there is a token at all, what the viewer may know about
 * one being on its way. The page follows the chain: a sale that launches
 * while it is open turns into the live page by itself.
 */
export function TokenView({ number, from }: { number: number; from: From }) {
  const { market, error } = useMarketToken(number);
  const { people, mutual, mineLoaded } = usePeople();
  const tab =
    from === "connect"
      ? "connect"
      : from === "profile" || from === "portfolio"
        ? "profile"
        : "trade";
  // A token's number and mint never change hands: once an answer confirmed
  // whose this sale is, a later answer that can't tell (Bench's database out
  // of reach) doesn't take the name away.
  const saleKey = market?.sale
    ? `${market.sale.number}:${market.sale.mint}`
    : null;
  const saleConfirmed = useConfirmedOnce(
    saleKey,
    market?.sale?.ownerConfirmed === true
  );
  return (
    <AppShell view="token" tab={tab}>
      <section aria-label={`TT ${number}`}>
        {market?.token ? (
          <LivePage
            market={market}
            // A person is put to the token only where its own answer
            // confirms its owner (app/lib/market/trade-rows.ts: ownerOf).
            owner={ownerOf(market.token, people)}
            mutual={
              market.token.ownerConfirmed
                ? (mutual[String(market.token.number)] ?? [])
                : []
            }
            people={people}
            from={from}
          />
        ) : market?.sale ? (
          <SalePage
            market={market}
            // As for a live token: only where an answer confirmed its owner.
            owner={ownerOf(
              { number: market.sale.number, ownerConfirmed: saleConfirmed },
              people
            )}
            people={people}
            mineLoaded={mineLoaded}
            // A request that failed leaves the answer before it on the page.
            failing={error !== undefined}
            from={from}
          />
        ) : error?.code === "not_found" ? (
          <SaleNotOpen
            number={number}
            people={people}
            mineLoaded={mineLoaded}
            from={from}
          />
        ) : (
          <div className="tp">
            <BackLink from={from} />
            <div className="empty">
              {error ? "Could not load this token. Trying again." : "Loading…"}
            </div>
          </div>
        )}
      </section>
    </AppShell>
  );
}
