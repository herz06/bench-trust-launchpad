"use client";

import { useState } from "react";
import type { Address } from "@solana/kit";
import { useMarketToken, useMarketTrades } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { useHoldings } from "@/app/lib/hooks/use-portfolio";
import type { KnownPerson } from "@/app/lib/identity/types";
import {
  pullsNewestFirst,
  supplyShareLabel,
} from "@/app/lib/market/token-page";
import { ownerOf } from "@/app/lib/market/trade-rows";
import { tradeKey } from "@/app/lib/market/trades-list";
import type { MarketLiveTokenPayload } from "@/app/lib/market/types";
import {
  ago,
  agoLabel,
  formatSol,
  lamportsLabel,
  money,
  priceLabel,
} from "@/app/lib/money";
import { handleOf, tokenLabel, type People } from "@/app/lib/people/join";
import { shownConnections } from "@/app/lib/people/shown-connections";
import { valueOf } from "@/app/lib/portfolio/positions";
import { useSession } from "@/app/lib/session/session";
import { formatTokens } from "@/app/lib/trade/amounts";
import { TokenChart } from "../token-chart";
import { AppShell } from "./app-shell";
import { AnonAvatar, Avatar, CopyAddress, Modal, XLink } from "./bench-ui";
import { SaleNotOpen, SalePage } from "./sale-view";
import { TokenAvatar } from "./token-avatar";
import { BackLink, type From } from "./token-back-link";
import { TradeBox } from "./trade-box";

export type { From };

/**
 * The people the token's owner is connected with: how many, the viewer's
 * own connections among them by name, the others as plain images. Who the
 * others are stays private (docs/README__Bench.md, Trade).
 */
function ConnectionBox({
  count,
  mutual,
  people,
}: {
  count: number | null;
  mutual: readonly number[];
  people: People;
}) {
  const [allOpen, setAllOpen] = useState(false);
  const shown = shownConnections({ count, mutual, people });
  const nameOf = (person: KnownPerson) =>
    tokenLabel(person.tokenNumber, person);
  return (
    <div className="panel">
      <div className="sec-head">
        <h3>Connections</h3>
        <span className="note num">{count ?? "—"}</span>
      </div>
      {shown && shown.named.length + shown.dots > 0 && (
        <div className="cn-avs">
          {shown.named.map((person) => (
            <span
              key={person.tokenNumber}
              className="cn-av mut"
              tabIndex={0}
              data-tip={`${nameOf(person)} · your connection`}
              aria-label={`${nameOf(person)}, your connection`}
            >
              <Avatar
                handle={`@${handleOf(person)}`}
                url={person.avatarUrl}
                size="sm"
              />
            </span>
          ))}
          {Array.from({ length: shown.dots }, (_, index) => (
            <span key={`other-${index}`} className="cn-av" aria-hidden="true">
              <AnonAvatar size="sm" />
            </span>
          ))}
          {shown.more > 0 &&
            (shown.mutual.length > shown.named.length ? (
              <button
                type="button"
                className="cn-more"
                aria-label={`Show your ${shown.mutual.length} connections among them`}
                onClick={() => setAllOpen(true)}
              >
                +{shown.more}
              </button>
            ) : (
              <span
                className="cn-more"
                style={{
                  display: "grid",
                  placeItems: "center",
                  cursor: "default",
                }}
                aria-label={`and ${shown.more} more`}
              >
                +{shown.more}
              </span>
            ))}
        </div>
      )}
      <p className="note" style={{ margin: 0 }}>
        {count === null
          ? "How many people this token's owner is connected with can't be told right now."
          : "The people this token's owner is connected with. Who they are stays private: you see the ones you are connected with yourself."}
      </p>
      <Modal
        open={allOpen}
        onClose={() => setAllOpen(false)}
        title="Your connections among them"
        wide
      >
        <div className="cn-list cn-all">
          {shown?.mutual.map((person) => (
            <div key={person.tokenNumber} className="cn-row" tabIndex={0}>
              <Avatar
                handle={`@${handleOf(person)}`}
                url={person.avatarUrl}
                size="sm"
              />
              <span className="cn-name">{nameOf(person)}</span>
            </div>
          ))}
        </div>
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

/**
 * Each time the owner took the SOL out of the token, the newest first, as
 * Bench has it on record (docs/docs-index.md, step 8: a pull is listed, not
 * drawn on the chart). Amounts in SOL: the dollar rate of that moment isn't
 * kept.
 */
function PullsList({ market }: { market: MarketLiveTokenPayload }) {
  const { token, readAt } = market;
  const pulls = pullsNewestFirst(market.pullHistory);
  if (token.pulls === 0) return null;
  return (
    <div className="tp-trades">
      <h2>Pulls</h2>
      <div className="tablewrap">
        <table className="trades">
          <thead>
            <tr>
              <th>Time</th>
              <th>Pull</th>
              <th>Paid to the owner</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {pulls?.map((pull) => (
              <tr key={pull.signature}>
                <td title={new Date(pull.at * 1_000).toUTCString()}>
                  {agoLabel(pull.at, readAt)}
                </td>
                <td className="num">
                  {pull.number === null ? "—" : `#${pull.number}`}
                </td>
                <td className="num">
                  {pull.paid
                    ? formatSol(BigInt(pull.paid.lamports))
                    : "not on record"}
                </td>
                <td>
                  <CopyAddress address={pull.signature} label="Transaction" />
                </td>
              </tr>
            ))}
            {(pulls === null || pulls.length === 0) && (
              <tr>
                <td
                  colSpan={4}
                  style={{
                    textAlign: "center",
                    color: "var(--muted)",
                    padding: 28,
                  }}
                >
                  {pulls === null
                    ? "The list of pulls can't be read right now."
                    : "The pull is listed once it is final, a few seconds after it happened."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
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
    <div className="tp-trades">
      <h2>Trades</h2>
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
    </div>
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
        <TokenAvatar owner={owner} pulled={token.pulls > 0} size="lg" />
        <div className="tp-id">
          <h1>
            {tokenLabel(token.number, owner ?? undefined)}
            {owner && <XLink handle={owner.xHandle} />}
          </h1>
          <div className="note">
            {owner?.name ? `${owner.name} · ` : ""}
            <CopyAddress address={token.mint} label="Token address" /> · live{" "}
            {ago(token.launchedAt, market.readAt)}
            <YouHold token={token} solUsd={market.solUsd?.usd ?? null} />
          </div>
        </div>
        <div className="tp-price">
          <span className="price num">{priceLabel(token.price)}</span>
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
          <small>Bought in the trusted sale</small>
          <b className="num">
            {supplyShareLabel(token.presaleTokens)} of supply
          </b>
        </div>
      </div>
      {token.atMinimum && (
        <div className="callout" role="status">
          Nobody can sell this token right now. At its lowest price the pool
          holds no SOL to pay a seller with: that changes with the next buy.
        </div>
      )}
      <div className="tp-grid">
        <div className="tp-chart">
          <TokenChart
            source={market.chart}
            mint={token.mint}
            pool={token.pool}
            theme="light"
          />
        </div>
        <aside className="tp-side">
          <TradeBox market={market} />
          <ConnectionBox
            count={token.connections}
            mutual={mutual}
            people={people}
          />
        </aside>
      </div>
      <TradesList
        key={token.number}
        number={token.number}
        readAt={market.readAt}
        people={people}
      />
      <PullsList market={market} />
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
