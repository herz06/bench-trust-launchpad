"use client";

import { useRouter } from "next/navigation";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Tooltip } from "radix-ui";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { useHoldings } from "@/app/lib/hooks/use-portfolio";
import {
  totalLabel,
  tradeRows,
  volumeTotalLabel,
  type TradeFilter,
  type TradeRow,
} from "@/app/lib/market/trade-rows";
import type { MarketToken } from "@/app/lib/market/types";
import { ago, formatPct, formatUsd, money, priceLabel } from "@/app/lib/money";
import { handleOf, tokenLabel } from "@/app/lib/people/join";
import { holdsToken } from "@/app/lib/portfolio/positions";
import { useSession } from "@/app/lib/session/session";
import {
  CONNECTIONS_SHOWN,
  shownDots,
} from "@/app/lib/people/shown-connections";
import { AppShell } from "./app-shell";
import { AnonAvatar, Avatar, CopyAddress, Spark, XLink } from "./bench-ui";
import { TokenAvatar } from "./token-avatar";

const FILTERS: Array<[TradeFilter, string]> = [
  ["trending", "Trending"],
  ["mcap", "Top market cap"],
  ["new", "New"],
  ["public", "Public profiles"],
  ["anon", "Anonymous"],
];

const COLUMNS = 8;
/** How many tokens the list shows at first, and how many more each "Load more" adds. */
const ROWS_PAGE = 25;

/**
 * A token's 24h change and volume, from GeckoTerminal (decided 2026-11-14):
 * "—" where there is no figure, as on devnet, which GeckoTerminal doesn't
 * follow.
 */
function Change({ token }: { token: MarketToken }) {
  const change = token.trend?.change24hPct ?? null;
  if (change === null) return <td className="note">—</td>;
  return <td className={change >= 0 ? "up" : "down"}>{formatPct(change)}</td>;
}
function Volume({ token }: { token: MarketToken }) {
  const volume = token.trend?.volume24hUsd ?? null;
  return volume === null ? (
    <td className="note">—</td>
  ) : (
    <td>{formatUsd(volume)}</td>
  );
}

/**
 * How many people a token's owner is connected with. The viewer's own
 * connections among them are drawn by name, and the viewer themselves
 * first where they are one (2026-12-02), then the public profiles among
 * them (2026-12-02, the user: "public profiles (like scootlesai) should be
 * visible there with image"); everyone else as the question mark of a
 * person who isn't shown (the user, 2026-12-02: "these connection images
 * should be the question mark"): the row only counts them. A token's own
 * page lists every one by TT number (decided 2026-11-14; token-view.tsx).
 */
function ConnectionsCell({ row }: { row: TradeRow }) {
  const count = row.token.connections;
  if (count === null) return <span className="note">—</span>;
  const named = [...row.mutual, ...row.publicConnections].slice(
    0,
    CONNECTIONS_SHOWN
  );
  const unseen = shownDots(count, named.length);
  return (
    <div className="backers">
      <Tooltip.Provider delayDuration={100}>
        <span className="bstack">
          {named.map((person) => (
            <Tooltip.Root key={person.tokenNumber}>
              <Tooltip.Trigger asChild>
                <span className="bstack-i" tabIndex={0}>
                  <Avatar
                    handle={`@${handleOf(person)}`}
                    url={person.avatarUrl}
                    size="xs"
                  />
                </span>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content className="bstack-tip" sideOffset={6}>
                  {tokenLabel(person.tokenNumber, person)}
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          ))}
          {Array.from({ length: unseen }, (_, index) => (
            <span key={`anon-${index}`} className="bstack-i">
              <AnonAvatar size="xs" />
            </span>
          ))}
        </span>
      </Tooltip.Provider>
      <span>
        <b className="num">{count}</b> connection{count === 1 ? "" : "s"}
      </span>
    </div>
  );
}

/** The Trade page: every live token, with who the viewer may see behind it. */
export function TradeView() {
  const router = useRouter();
  const { market, error } = useMarketTokens();
  const { people, publicNumbers, mutual, publicConnected } = usePeople();
  // What the member holds, read by their own browser: "You hold".
  const { me } = useSession();
  const { holdings } = useHoldings(me?.wallet ?? null);
  const [filter, setFilter] = useState<TradeFilter>("trending");
  const [search, setSearch] = useState("");
  // The list's room never shrinks during a visit: a filter or a search
  // with fewer tokens (none, say) leaves blank room below them instead of
  // pulling the page up (decided 2026-11-14).
  const listRef = useRef<HTMLDivElement>(null);
  const [listRoom, setListRoom] = useState(0);
  useLayoutEffect(() => {
    const height = listRef.current?.offsetHeight ?? 0;
    if (height > listRoom) setListRoom(height);
  });

  const rows = useMemo(
    () =>
      market
        ? tradeRows({
            tokens: market.tokens,
            people,
            publicNumbers,
            mutual,
            publicConnected,
            filter,
            search,
          })
        : null,
    [market, people, publicNumbers, mutual, publicConnected, filter, search]
  );
  // The first 25 rows, and 25 more for each "Load more" (decided
  // 2026-11-18); another filter or search starts again from 25.
  const view = `${filter}|${search}`;
  const [paging, setPaging] = useState({ view, count: ROWS_PAGE });
  const count = paging.view === view ? paging.count : ROWS_PAGE;
  const remaining = rows ? rows.length - count : 0;

  return (
    <AppShell view="trade">
      <section role="tabpanel" aria-label="Trade">
        <div className="stats">
          <div className="stat">
            <small>Live tokens</small>
            <b className="num">{market ? market.tokens.length : "…"}</b>
          </div>
          <div className="stat">
            <small>Combined market cap</small>
            <b className="num">
              {market
                ? totalLabel(market.tokens.map((token) => token.marketCap))
                : "…"}
            </b>
          </div>
          <div className="stat">
            <small>Trusted in total</small>
            <b className="num">
              {market
                ? totalLabel(market.tokens.map((token) => token.trustedWith))
                : "…"}
            </b>
          </div>
          <div className="stat">
            <small>24h volume</small>
            <b className="num">
              {market ? volumeTotalLabel(market.tokens) : "…"}
            </b>
          </div>
        </div>
        <div className="toolbar">
          <div className="chips" role="group" aria-label="Filter tokens">
            {FILTERS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="chip"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <input
            className="tsearch"
            type="search"
            placeholder="Search @handle or TT number"
            aria-label="Search tokens"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div ref={listRef} style={{ minHeight: listRoom || undefined }}>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Token</th>
                  <th>Connections</th>
                  <th>7d</th>
                  <th>Price</th>
                  <th>24h</th>
                  <th>Market cap</th>
                  <th>Trusted</th>
                  <th>Volume 24h</th>
                </tr>
              </thead>
              <tbody>
                {market &&
                  rows?.slice(0, count).map((row) => {
                    const { token } = row;
                    const href = `/token/${token.number}`;
                    return (
                      <tr
                        key={token.mint}
                        tabIndex={0}
                        onClick={() => router.push(href)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") router.push(href);
                        }}
                      >
                        <td>
                          <div className="tok">
                            <TokenAvatar
                              owner={row.owner}
                              pulls={row.token.pulls}
                              size="sm"
                            />
                            <div>
                              <b>{row.label}</b>
                              {row.owner && (
                                <XLink handle={row.owner.xHandle} />
                              )}
                              {holdings && holdsToken(holdings, token.mint) && (
                                <>
                                  {" "}
                                  <span
                                    className="pill live plain"
                                    style={{ fontSize: 10.5 }}
                                  >
                                    You hold
                                  </span>
                                </>
                              )}
                              <small>
                                <CopyAddress
                                  address={token.mint}
                                  label="Token address"
                                />{" "}
                                · {ago(token.launchedAt, market.readAt)}
                              </small>
                            </div>
                          </div>
                        </td>
                        <td className="backed">
                          <ConnectionsCell row={row} />
                        </td>
                        <td>
                          <Spark series={token.trend?.spark7d} />
                        </td>
                        <td>{priceLabel(token.price)}</td>
                        <Change token={token} />
                        <td>{money(token.marketCap)}</td>
                        {/* Trusted before the 24h volume (UI round 6, 2026-11-23). */}
                        <td>{money(token.trustedWith)}</td>
                        <Volume token={token} />
                      </tr>
                    );
                  })}
                {rows?.length === 0 && (
                  <tr>
                    <td
                      colSpan={COLUMNS}
                      style={{
                        textAlign: "center",
                        color: "var(--muted)",
                        padding: 28,
                      }}
                    >
                      No live tokens match this filter.
                    </td>
                  </tr>
                )}
                {!rows && (
                  <tr>
                    <td
                      colSpan={COLUMNS}
                      style={{
                        textAlign: "center",
                        color: "var(--muted)",
                        padding: 28,
                      }}
                    >
                      {error ? "Could not load tokens." : "Loading…"}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {remaining > 0 && (
            <div className="cx-more">
              <button
                type="button"
                className="btn"
                onClick={() => setPaging({ view, count: count + ROWS_PAGE })}
              >
                Load more ({Math.min(ROWS_PAGE, remaining)})
              </button>
            </div>
          )}
        </div>
        {market && market.solUsd === null && (
          <p className="note" role="status">
            The dollar rate is unavailable right now, so amounts are shown in
            SOL.
          </p>
        )}
        {market?.solUsd?.stale && (
          <p className="note" role="status">
            The live dollar rate is unavailable. Dollar amounts use the last
            known rate and may be off.
          </p>
        )}
      </section>
    </AppShell>
  );
}
