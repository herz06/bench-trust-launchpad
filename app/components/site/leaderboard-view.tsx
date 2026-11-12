"use client";

import type { ReactNode } from "react";
import {
  useLeaderboard,
  useLeaderboardValues,
} from "@/app/lib/hooks/use-leaderboard";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { usePortfolio } from "@/app/lib/hooks/use-portfolio";
import type { KnownPerson } from "@/app/lib/identity/types";
import { rankOf } from "@/app/lib/market/leaderboard-rows";
import type { LeaderboardRow, MarketAmount } from "@/app/lib/market/types";
import { lamportsLabel } from "@/app/lib/money";
import { handleOf, type People } from "@/app/lib/people/join";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { AppShell } from "./app-shell";
import { AnonAvatar, Avatar, CopyAddress, XLink } from "./bench-ui";

const COLUMNS = 5;

/** An amount as the header and My Portfolio say it: dollars where there is a rate. */
const label = (amount: MarketAmount, solUsd: number | null) =>
  lamportsLabel(BigInt(amount.lamports), solUsd);

/**
 * Who a row is, as the viewer may see it. A row is a wallet with its TT
 * number where it owns a Bench token (app/lib/server/leaderboard.ts); a
 * name is put to it here, from the viewer's people lists, only where the
 * viewer may see who is behind that number (themselves, their connections,
 * people who invited them, public profiles). Otherwise the wallet's address.
 */
function Who({
  wallet,
  person,
}: {
  wallet: string | null;
  person: KnownPerson | null;
}) {
  return (
    <div className="tok">
      {person ? (
        <Avatar
          handle={`@${handleOf(person)}`}
          url={person.avatarUrl}
          size="sm"
        />
      ) : (
        <AnonAvatar size="sm" />
      )}
      <div>
        {person ? (
          <>
            <b>{person.name ?? `@${handleOf(person)}`}</b>
            <XLink handle={person.xHandle} />
          </>
        ) : (
          wallet && <CopyAddress address={wallet} label="Wallet address" />
        )}
        {person?.relation === "connection" && (
          <>
            {" "}
            <span className="pill live plain" style={{ fontSize: 10.5 }}>
              Connection
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/** Display only: rows don't open token pages, as in the prototype. */
function Row({
  row,
  people,
  mine,
  solUsd,
}: {
  row: LeaderboardRow;
  people: People;
  mine: boolean;
  solUsd: number | null;
}) {
  const person = row.tt === null ? null : (people.get(row.tt) ?? null);
  return (
    <tr className={mine ? "lb-mine" : undefined}>
      <td className="num lb-rank">{row.rank.toLocaleString("en-US")}</td>
      <td>
        <Who wallet={row.wallet} person={person} />
      </td>
      <td className="num">
        <b>{label(row.value, solUsd)}</b>
      </td>
      <td className="num">{row.tt === null ? "—" : `TT ${row.tt}`}</td>
      <td className="num">
        {row.trustedWith === null ? "—" : label(row.trustedWith, solUsd)}
      </td>
    </tr>
  );
}

/**
 * The viewer's own row, on top, worked out in their own browser: what they
 * hold is worth what My Portfolio says (the header's figure), and their
 * place is where that stands among the ranking's values, which everyone
 * gets alike. No request names their wallet, so Bench isn't told which row
 * is theirs. "—" for the place while they hold nothing that counts. They
 * are who they are to themselves, so their own name stands here from their
 * own session.
 */
function OwnRow({ me, wallet }: { me: MePayload; wallet: string }) {
  const { worth, solUsd, failed } = usePortfolio(wallet);
  const { values, failed: noValues } = useLeaderboardValues(true);
  const { market } = useMarketTokens();
  // The member's own live token, where the market confirms it is theirs:
  // its owner is the member whose number that is.
  const own = market?.tokens.find(
    (token) => token.number === me.tokenNumber && token.ownerConfirmed
  );
  const self: KnownPerson = {
    tokenNumber: me.tokenNumber,
    xHandle: me.xHandle,
    benchHandle: me.benchHandle,
    name: me.name,
    avatarUrl: me.avatarUrl,
    relation: "self",
  };
  // "…" while the first read is on its way, "—" while it can't be read.
  const unknown = failed ? "—" : "…";
  const place =
    worth === null
      ? unknown
      : values === null
        ? noValues
          ? "—"
          : "…"
        : rankOf(values, worth);
  return (
    <tr className="lb-me">
      <td className="num lb-rank">
        <small className="lb-you">You</small>
        {typeof place === "number"
          ? place.toLocaleString("en-US")
          : (place ?? "—")}
      </td>
      <td>
        <Who wallet={null} person={self} />
      </td>
      <td className="num">
        <b>{worth === null ? unknown : lamportsLabel(worth, solUsd)}</b>
      </td>
      {/* Their own number, as their profile shows it: also while their token isn't on the chain yet. */}
      <td className="num">{`TT ${me.tokenNumber}`}</td>
      <td className="num">{own ? label(own.trustedWith, solUsd) : "—"}</td>
    </tr>
  );
}

/**
 * The rate a signed-in member's header and My Portfolio say dollars at (the
 * market's): their own row and the list then agree with the header. Their
 * header reads the market's list already, so this asks nothing more.
 */
function WithMarketRate({
  fallback,
  children,
}: {
  fallback: number | null;
  children: (solUsd: number | null) => ReactNode;
}) {
  const { market } = useMarketTokens();
  return <>{children(market?.solUsd?.usd ?? fallback)}</>;
}

/** When the stored holders were read: the day too, as the job runs when it is run. */
function readTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The Leaderboard (docs/README__Bench.md, Leaderboard): every wallet that
 * holds a live Bench token or a trusted-sale deposit, by what that is worth,
 * the most first, 25 at a time. Public chain data from Bench; the names are
 * the viewer's own lists'.
 */
export function LeaderboardView() {
  const { me } = useSession();
  const { people } = usePeople();
  const board = useLeaderboard();
  const wallet = me?.wallet ?? null;
  const { first, rows } = board;
  // A visitor's dollars at the rate the ranking came with.
  const rankingRate = first?.solUsd?.usd ?? null;

  const table = (solUsd: number | null) => (
    <div className="tablewrap">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Person</th>
            <th>Portfolio value</th>
            <th>TT</th>
            <th>Trusted with</th>
          </tr>
        </thead>
        {me && wallet && (
          <tbody className="lb-pinned">
            <OwnRow me={me} wallet={wallet} />
          </tbody>
        )}
        <tbody>
          {rows?.map((row) => (
            <Row
              key={row.wallet}
              row={row}
              people={people}
              mine={row.wallet === wallet}
              solUsd={solUsd}
            />
          ))}
          {rows?.length === 0 && (
            <tr>
              <td colSpan={COLUMNS} className="lb-empty">
                Nobody holds any tokens yet.
              </td>
            </tr>
          )}
          {!rows && (
            <tr>
              <td colSpan={COLUMNS} className="lb-empty" role="status">
                {board.error
                  ? "The leaderboard can't be read right now. Trying again."
                  : "Loading…"}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );

  return (
    <AppShell view="leaderboard">
      <section role="tabpanel" aria-label="Leaderboard">
        {me && wallet ? (
          <WithMarketRate fallback={rankingRate}>{table}</WithMarketRate>
        ) : (
          table(rankingRate)
        )}
        {board.hasMore && (
          <div className="lb-more">
            <button
              type="button"
              className="btn"
              disabled={board.loadingMore}
              onClick={board.more}
            >
              {board.loadingMore ? "Loading…" : "Load more (25)"}
            </button>
          </div>
        )}
        <p className="note">
          Portfolio value adds up the live Bench tokens a wallet holds at
          today&apos;s price and its trusted-sale deposits. Trusted with is the
          SOL behind the wallet owner&apos;s own token. Only you, your
          connections, people who invited you and public profiles are shown by
          name.
          {first?.storedSince != null && (
            <>
              {" "}
              Holders as Bench last read them, on {readTime(first.storedSince)}.
            </>
          )}
          {first && !first.complete && (
            <>
              {" "}
              Not every token&apos;s holders could be read in full: some figures
              may be too low.
            </>
          )}
        </p>
      </section>
    </AppShell>
  );
}
