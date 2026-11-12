"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Tooltip } from "radix-ui";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { useHoldings } from "@/app/lib/hooks/use-portfolio";
import {
  totalLabel,
  tradeRows,
  type TradeFilter,
  type TradeRow,
} from "@/app/lib/market/trade-rows";
import { ago, money, priceLabel } from "@/app/lib/money";
import { handleOf, tokenLabel } from "@/app/lib/people/join";
import { holdsToken } from "@/app/lib/portfolio/positions";
import { useSession } from "@/app/lib/session/session";
import {
  CONNECTIONS_SHOWN,
  shownDots,
} from "@/app/lib/people/shown-connections";
import { AppShell } from "./app-shell";
import { Avatar, CopyAddress, XLink } from "./bench-ui";
import { TokenAvatar } from "./token-avatar";

const FILTERS: Array<[TradeFilter, string]> = [
  ["mcap", "Top market cap"],
  ["new", "New"],
  ["public", "Public profiles"],
  ["anon", "Anonymous"],
];

const COLUMNS = 5;

/**
 * How many people a token's owner is connected with. The viewer's own
 * connections among them are drawn by name. The others are plain dots: who
 * is connected to whom stays private, so not even their token numbers show.
 */
function ConnectionsCell({ row }: { row: TradeRow }) {
  const count = row.token.connections;
  if (count === null) return <span className="note">—</span>;
  const named = row.mutual.slice(0, CONNECTIONS_SHOWN);
  const dots = shownDots(count, named.length);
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
          {Array.from({ length: dots }, (_, index) => (
            <span key={`anon-${index}`} className="bstack-i">
              <span className="av xs anon" />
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
  const { people, publicNumbers, mutual } = usePeople();
  // What the member holds, read by their own browser: "You hold".
  const { me } = useSession();
  const { holdings } = useHoldings(me?.wallet ?? null);
  const [filter, setFilter] = useState<TradeFilter>("mcap");
  const [search, setSearch] = useState("");

  const rows = useMemo(
    () =>
      market
        ? tradeRows({
            tokens: market.tokens,
            people,
            publicNumbers,
            mutual,
            filter,
            search,
          })
        : null,
    [market, people, publicNumbers, mutual, filter, search]
  );

  return (
    <AppShell view="trade">
      <section role="tabpanel" aria-label="Trade">
        <div
          className="stats"
          style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}
        >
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
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Token</th>
                <th>Connections</th>
                <th>Price</th>
                <th>Market cap</th>
                <th>Trusted</th>
              </tr>
            </thead>
            <tbody>
              {market &&
                rows?.map((row) => {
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
                            pulled={row.pulled}
                            size="sm"
                          />
                          <div>
                            <b>{row.label}</b>
                            {row.owner && <XLink handle={row.owner.xHandle} />}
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
                      <td>{priceLabel(token.price)}</td>
                      <td>{money(token.marketCap)}</td>
                      <td>{money(token.trustedWith)}</td>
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
        <p className="note">
          A token&apos;s connections are the people its owner is connected with.
          Who they are stays private: you see the ones you are connected with
          yourself. A red circle marks an owner who has pulled the liquidity of
          their token.
        </p>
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
