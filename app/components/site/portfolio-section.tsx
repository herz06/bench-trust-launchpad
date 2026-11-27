"use client";

import Link from "next/link";
import { address, type Address } from "@solana/kit";
import { useMemo } from "react";
import useSWR from "swr";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { refreshHoldings, usePortfolio } from "@/app/lib/hooks/use-portfolio";
import { useSaleOutcomes } from "@/app/lib/hooks/use-sale-outcomes";
import { useTokenCosts } from "@/app/lib/hooks/use-token-costs";
import { WSOL_MINT_ADDRESS } from "@/app/lib/launch-addresses";
import { ownerOf } from "@/app/lib/market/trade-rows";
import { lamportsLabel } from "@/app/lib/money";
import type { People } from "@/app/lib/people/join";
import { tokenLabel } from "@/app/lib/people/join";
import {
  NO_WARNINGS,
  portfolioWarnings,
} from "@/app/lib/portfolio/account-warnings";
import {
  costOf,
  totalsOf,
  worthOf,
  type Position,
  type PositionCost,
} from "@/app/lib/portfolio/positions";
import {
  outcomeSentence,
  waitingSentence,
  type SaleOutcome,
} from "@/app/lib/portfolio/sale-outcome";
import { shortAddress } from "@/app/lib/short-address";
import { formatTokens } from "@/app/lib/trade/amounts";
import { findTraderAccounts } from "@/app/lib/trade/instructions";
import { AccountWarning, useAccountFix } from "./account-warning";
import { Spark } from "./bench-ui";
import { TokenAvatar } from "./token-avatar";

/** A profit or a loss, signed: "+$1.20", "−$0.40". */
function signed(lamports: bigint, solUsd: number | null): string {
  return `${lamports < 0n ? "−" : "+"}${lamportsLabel(lamports < 0n ? -lamports : lamports, solUsd)}`;
}

/** A profit or a loss against what it cost, to a tenth of a percent; null where nothing was paid. */
function percent(pnl: bigint, invested: bigint): string | null {
  if (invested <= 0n) return null;
  const tenths = Number((pnl * 1_000n) / invested);
  return `${tenths < 0 ? "−" : "+"}${(Math.abs(tenths) / 10).toFixed(1)}%`;
}

/**
 * My Portfolio (docs/README__Bench.md, Profile): how many positions, what
 * they cost, what they are worth and the profit or loss, and each position
 * with a link to its token's page. Everything is read by the member's own
 * browser from the chain (app/lib/hooks/use-portfolio.ts and
 * use-token-costs.ts); Bench's server learns nothing of it.
 *
 * What a position cost is the average cost of the tokens held now, from the
 * history of its accounts. Where that history doesn't add up, or reaches
 * further back than is read, it isn't guessed: the position shows no profit
 * or loss, and neither do the totals.
 *
 * Beside a token that came by a trusted sale, the member's own outcome
 * there (step 15): what bought how many tokens at what average price, and
 * what came back (app/lib/hooks/use-sale-outcomes.ts). Its tokens cost what
 * bought them, not the whole deposit. Tokens that wait for the member
 * after the payout are said there too, with why and what to do: Open
 * account where they have none, Receive in a new account where their
 * account has someone else's close authority or another wallet holds it
 * (the second review's H-04).
 *
 * Above the positions, what others may do with the member's accounts of
 * Bench's tokens and their wrapped-SOL account
 * (app/lib/portfolio/account-warnings.ts), with Revoke where a delegate
 * stands.
 */
export function PortfolioSection({ wallet }: { wallet: string }) {
  const { holdings, positions, solUsd, failed } = usePortfolio(wallet);
  const { market } = useMarketTokens();
  // The wallet's associated wrapped-SOL account: its own address, worked
  // out once.
  const { data: wsol } = useSWR(["wsol-account", wallet], async () => {
    const owner = address(wallet);
    return (await findTraderAccounts(owner, WSOL_MINT_ADDRESS)).wsol;
  });
  const warnings = useMemo(() => {
    if (!holdings || !market || !wsol) return NO_WARNINGS;
    // Bench's tokens by mint: the live ones, and those of the member's
    // deposits and of tokens that wait for them (a delegate can be set on
    // an account of a token before it launches).
    const numbers = new Map<string, number>(
      market.tokens.map((token) => [token.mint, token.number])
    );
    for (const held of [holdings.deposits, holdings.waiting])
      for (const [mint, { number }] of held)
        if (number !== null && !numbers.has(mint)) numbers.set(mint, number);
    return portfolioWarnings({
      permissions: holdings.permissions,
      labelOf: (mint) => {
        const number = numbers.get(mint);
        return number === undefined ? null : tokenLabel(number);
      },
      wsol,
    });
  }, [holdings, market, wsol]);
  const { costs, failed: costsFailed } = useTokenCosts(wallet, positions);
  const { outcomes } = useSaleOutcomes(
    wallet,
    positions,
    costs !== undefined || costsFailed
  );
  const { people } = usePeople();

  if (!positions)
    return (
      <div className="empty" role="status">
        {failed
          ? "Your portfolio can't be read right now. Trying again."
          : "Loading…"}
      </div>
    );

  const totals = totalsOf(positions, costs ?? null);
  const money = (lamports: bigint) => lamportsLabel(lamports, solUsd);
  /** Still being worked out, rather than not to be told. */
  const costsPending = costs === undefined && !costsFailed;
  const pct =
    totals.pnl !== null && totals.invested !== null
      ? percent(totals.pnl, totals.invested)
      : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="stats">
        <div className="stat">
          <small>Positions</small>
          <b className="num">{totals.count}</b>
        </div>
        <div className="stat">
          <small>Invested</small>
          <b className="num">
            {totals.invested !== null
              ? money(totals.invested)
              : costsPending
                ? "…"
                : "—"}
          </b>
        </div>
        <div className="stat">
          <small>Current value</small>
          <b className="num">{money(totals.value)}</b>
        </div>
        <div className="stat">
          <small>Profit / loss</small>
          {totals.pnl !== null ? (
            <>
              <b className={`num ${totals.pnl < 0n ? "down" : "up"}`}>
                {signed(totals.pnl, solUsd)}
              </b>
              {pct && (
                <em className={totals.pnl < 0n ? "down" : "up"}>{pct}</em>
              )}
            </>
          ) : (
            <b className="num">{costsPending ? "…" : "—"}</b>
          )}
        </div>
      </div>

      <AccountWarning
        warnings={warnings}
        wallet={wallet}
        onDone={() => void refreshHoldings()}
      />

      {positions.length === 0 ? (
        <div className="empty">
          No positions yet. Buy a live token on{" "}
          <Link prefetch={false} href="/trade">
            Trade
          </Link>
          , or deposit into a connection&apos;s trusted sale.
        </div>
      ) : (
        <div className="list pf">
          <div className="pf-head">
            <span className="pf-tok">Token</span>
            <span className="pspark">Last 7 Days</span>
            <span className="amt">Position</span>
            <span className="pf-act" />
          </div>
          {positions.map((position) => (
            <PositionRow
              key={`${position.kind}:${position.kind === "token" ? position.token.mint : position.mint}`}
              position={position}
              cost={costOf(position, costs ?? null)}
              outcome={
                position.kind === "token"
                  ? outcomes?.get(position.token.mint as Address)
                  : undefined
              }
              people={people}
              money={money}
              solUsd={solUsd}
              wallet={wallet}
            />
          ))}
        </div>
      )}

      {totals.invested === null && !costsPending && positions.length > 0 && (
        <p className="note">
          What some of your tokens cost can&apos;t be told from their history,
          so it isn&apos;t guessed: the totals show no cost and no profit or
          loss.
        </p>
      )}
      {totals.received && (
        <p className="note">
          Some of your tokens came other than through your own buys on Bench or
          a trusted sale&apos;s payout (sent to you, or bought elsewhere). They
          count as costing nothing.
        </p>
      )}
    </div>
  );
}

function PositionRow({
  position,
  cost,
  outcome,
  people,
  money,
  solUsd,
  wallet,
}: {
  position: Position;
  cost: PositionCost | undefined;
  /** The member's own outcome in the token's trusted sale, where they had an order in it. */
  outcome: SaleOutcome | undefined;
  people: People;
  money: (lamports: bigint) => string;
  solUsd: number | null;
  wallet: string;
}) {
  const fix = useAccountFix(wallet, () => void refreshHoldings());
  const worth = worthOf(position);
  if (position.kind === "deposit") {
    const label =
      position.number === null
        ? `Token ${shortAddress(position.mint)}`
        : tokenLabel(position.number);
    return (
      <div className="row">
        <TokenAvatar owner={null} pulls={0} size="sm" />
        <div className="who">
          <b>{label}</b>
          <small>
            <span className="pill presale" style={{ fontSize: 11 }}>
              Trusted sale
            </span>{" "}
            your deposit
          </small>
        </div>
        {/* Not live yet: no price to draw. */}
        <span className="pspark">
          <span className="note">—</span>
        </span>
        <div className="amt num">
          <b>{money(worth)}</b>
        </div>
        <span className="pf-act">
          {position.number !== null && (
            <Link
              prefetch={false}
              className="btn sm"
              href={`/token/${position.number}?from=portfolio`}
              style={{ textDecoration: "none" }}
            >
              View
            </Link>
          )}
        </span>
      </div>
    );
  }

  const { token, waiting } = position;
  // A person only where the token's owner is confirmed (trade-rows.ts).
  const owner = ownerOf(token, people);
  const invested = cost?.invested ?? null;
  // Nothing held (only tokens that wait): no profit or loss to show yet.
  const pnl =
    invested === null || position.amount === 0n ? null : worth - invested;
  // What the trusted sale came to, and what of it waits for the member.
  const sale = outcome
    ? outcomeSentence(outcome, money, solUsd, waiting ?? null)
    : waiting
      ? waitingSentence(waiting)
      : null;
  return (
    <div className="row">
      <TokenAvatar owner={owner} pulls={token.pulls} size="sm" />
      <div className="who">
        <b>{tokenLabel(token.number, owner ?? undefined)}</b>
        <small>
          <span className="pill live" style={{ fontSize: 11 }}>
            Live
          </span>{" "}
          {position.amount === 0n && waiting
            ? `${formatTokens(waiting.tokens)} tokens waiting`
            : `${formatTokens(position.amount)} tokens`}
          {cost?.received && (
            <>
              {" "}
              <span
                className="pill"
                style={{ fontSize: 11 }}
                title="Some of these tokens came other than through your own buys here or a payout (sent to you, or bought elsewhere): they count as costing nothing."
              >
                Received
              </span>
            </>
          )}
        </small>
        {sale && (
          <small style={{ display: "block" }}>
            {sale}
            {waiting?.reason === "no_account" && (
              <>
                {" "}
                <button
                  type="button"
                  className="btn sm"
                  disabled={!fix.ready}
                  onClick={() =>
                    fix.open(token.mint as Address, tokenLabel(token.number))
                  }
                >
                  Open account
                </button>
              </>
            )}
            {(waiting?.reason === "close_authority" ||
              waiting?.reason === "handed_away") && (
              <>
                {" "}
                <button
                  type="button"
                  className="btn sm"
                  // The claim names the sale's token state: without it,
                  // nothing to build.
                  disabled={!fix.ready || waiting.tokenState === null}
                  onClick={() => {
                    if (waiting.tokenState)
                      fix.receive(
                        token.mint as Address,
                        tokenLabel(token.number),
                        waiting.tokenState
                      );
                  }}
                >
                  Receive in a new account
                </button>
              </>
            )}
          </small>
        )}
      </div>
      {/* The token's 7-day line, from Birdeye; "—" on devnet. */}
      <span className="pspark">
        <Spark series={token.trend?.spark7d} width={90} height={26} />
      </span>
      <div className="amt num">
        <b>{money(worth)}</b>
        {pnl !== null && (
          <small className={pnl < 0n ? "down" : "up"}>
            {signed(pnl, solUsd)}
            {invested !== null && percent(pnl, invested)
              ? ` ${percent(pnl, invested)}`
              : ""}
          </small>
        )}
      </div>
      <span className="pf-act">
        <Link
          prefetch={false}
          className="btn sm"
          href={`/token/${token.number}?from=portfolio`}
          style={{ textDecoration: "none" }}
        >
          View
        </Link>
      </span>
    </div>
  );
}
