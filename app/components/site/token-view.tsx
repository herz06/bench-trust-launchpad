"use client";

import { useState } from "react";
import type { Address } from "@solana/kit";
import {
  useMarketToken,
  useMarketTokens,
  useMarketTrades,
  useTokenConnections,
} from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { useHoldings } from "@/app/lib/hooks/use-portfolio";
import type { KnownPerson } from "@/app/lib/identity/types";
import { ownerOf } from "@/app/lib/market/trade-rows";
import { tradeKey } from "@/app/lib/market/trades-list";
import type { MarketLiveTokenPayload } from "@/app/lib/market/types";
import {
  ago,
  agoLabel,
  formatPct,
  formatSol,
  formatUsd,
  lamportsLabel,
  money,
  priceLabel,
} from "@/app/lib/money";
import { tokenLabel, type People } from "@/app/lib/people/join";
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
import { CopyAddress, Modal, TapTooltip, XLink } from "./bench-ui";
import { SaleNotOpen, SalePage } from "./sale-view";
import { TokenAvatar } from "./token-avatar";
import { BackLink, type From } from "./token-back-link";
import { TopHoldersList } from "./top-holders";
import { TradeBox } from "./trade-box";

export type { From };

/** One connection: its TT number in a circle; on hover, who it is where the viewer may see them, and what its owner is trusted with. */
function ConnectionCircleView({ circle }: { circle: ConnectionCircle }) {
  const name = tokenLabel(circle.number, circle.person ?? undefined);
  const tip = `${name} · ${
    circle.trustedWith
      ? `trusted with ${money(circle.trustedWith)}`
      : "not live yet"
  }${circle.mutual ? " · your connection" : ""}`;
  return (
    <TapTooltip tip={tip}>
      <button
        type="button"
        className={`cn-tt${circle.mutual ? " mut" : ""}`}
        aria-label={tip}
      >
        <small>TT</small>
        <b>{circle.number}</b>
      </button>
    </TapTooltip>
  );
}

/**
 * The people the token's owner is connected with, by TT number, for
 * everyone (decided 2026-11-14): the viewer's own first, then by what each
 * one's owner is trusted with; the first 5 here and all of them in a
 * pop-up. Names only where the viewer may see the person
 * (app/lib/people/token-connections.ts).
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
  const [allOpen, setAllOpen] = useState(false);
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
  return (
    <div className="panel">
      <div className="sec-head">
        <h3>Connections</h3>
        <span className="note num">{total ?? "—"}</span>
      </div>
      {circles && circles.length > 0 && (
        <div className="cn-avs">
          {circles.slice(0, CONNECTIONS_SHOWN).map((circle) => (
            <ConnectionCircleView key={circle.number} circle={circle} />
          ))}
          {circles.length > CONNECTIONS_SHOWN && (
            <button
              type="button"
              className="btn sm cn-showmore"
              onClick={() => setAllOpen(true)}
            >
              Show more
            </button>
          )}
        </div>
      )}
      <Modal
        open={allOpen}
        onClose={() => setAllOpen(false)}
        title={`Connections (${total ?? circles?.length ?? 0})`}
        wide
      >
        <div className="cn-avs cn-grid">
          {circles?.map((circle) => (
            <ConnectionCircleView key={circle.number} circle={circle} />
          ))}
        </div>
        {list && list.total > list.numbers.length && (
          <p className="note">
            The first {list.numbers.length} of {list.total} are shown.
          </p>
        )}
        <div className="modal-acts">
          <button
            type="button"
            className="btn primary rd"
            onClick={() => setAllOpen(false)}
          >
            Close
          </button>
        </div>
      </Modal>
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
 * SOL: the dollar rate of that moment isn't kept.
 */
function TradesList({
  number,
  readAt,
  people,
}: {
  number: number;
  /** Unix time, in seconds, of the page's newest numbers: what "ago" counts from. */
  readAt: number;
  people: People;
}) {
  const { trades, more, loadMore, loadingMore, error } =
    useMarketTrades(number);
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
            {trades?.map((trade) => (
              <tr key={tradeKey(trade)}>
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
                  {formatSol(units(trade.amount.lamports))}
                </td>
                <td className="num">{formatTokens(units(trade.tokens))}</td>
                <td>
                  {"tt" in trade.trader ? (
                    <span className="num">
                      {tokenLabel(trade.trader.tt, people.get(trade.trader.tt))}
                    </span>
                  ) : (
                    <CopyAddress address={trade.trader.wallet} label="Wallet" />
                  )}
                </td>
                <td>
                  <CopyAddress address={trade.signature} label="Transaction" />
                </td>
              </tr>
            ))}
            {(trades === null || trades.length === 0) && (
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
  people,
}: {
  number: number;
  readAt: number;
  people: People;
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
          Top holders
        </button>
      </nav>
      <div className="hl-stack">
        <div role="tabpanel" aria-label="Trades" data-shown={tab === "trades"}>
          <TradesList number={number} readAt={readAt} people={people} />
        </div>
        {holdersOpened && (
          <div
            role="tabpanel"
            aria-label="Top holders"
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
 * Birdeye (decided 2026-11-14): "—" where there is no figure, as on devnet,
 * which Birdeye doesn't follow.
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
      <div className="tp-strip five">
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
          <small>Connections</small>
          <b className="num">{token.connections ?? "—"}</b>
        </div>
        <div>
          <small>Volume 24h</small>
          <b className="num">
            {token.trend?.volume24hUsd == null
              ? "—"
              : formatUsd(token.trend.volume24hUsd)}
          </b>
        </div>
      </div>
      <div className="tp-grid">
        <div className="tp-chart">
          {/* As tall as the trade box and the connections beside it (bench.css). */}
          <TokenChart
            source={market.chart}
            mint={token.mint}
            pool={token.pool}
            theme="light"
            className="h-full min-h-[420px] w-full"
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
      </div>
      <TokenActivity
        key={token.number}
        number={token.number}
        readAt={market.readAt}
        people={people}
      />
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
  const tab = from === "connect" || from === "profile" ? from : "trade";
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
