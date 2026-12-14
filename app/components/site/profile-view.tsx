"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { address } from "@solana/kit";
import { claimFees } from "@/app/lib/claim-fees/client";
import {
  announceClosingSoon,
  ClosingSoonRequestError,
} from "@/app/lib/closing-soon/client";
import {
  alreadyAnnouncedText,
  announcedText,
  CLOSING_SOON_BUTTON,
  CLOSING_SOON_CONFIRM_TEXT,
  CLOSING_SOON_CONFIRM_TITLE,
  CLOSING_SOON_DONE,
  CLOSING_SOON_TITLE,
  closingSoonBoxOf,
  closingSoonBoxText,
} from "@/app/lib/closing-soon/screen";
import {
  closeTrustedSale,
  CloseSaleRequestError,
  type CloseSaleOutcome,
} from "@/app/lib/close-sale/client";
import { ALL_CLOSES_PAUSED_TEXT } from "@/app/lib/close-sale/paused";
import { useDepositorsSeen } from "@/app/lib/hooks/use-badges";
import { useClosingSoon } from "@/app/lib/hooks/use-closing-soon";
import { useMarketToken } from "@/app/lib/hooks/use-market";
import {
  useClaimable,
  useMyHolders,
  useMyToken,
  MY_TOKEN_POLL_MS,
} from "@/app/lib/hooks/use-my-token";
import { usePeople } from "@/app/lib/hooks/use-people";
import { refreshHoldings, usePortfolio } from "@/app/lib/hooks/use-portfolio";
import { fetchSaleParticipants } from "@/app/lib/market/client";
import { supplyShareLabel } from "@/app/lib/market/token-page";
import {
  balanceLabel,
  formatSol,
  lamportsLabel,
  lamportsRounded,
  money,
} from "@/app/lib/money";
import {
  myTokenErrorMessage,
  myTokenMayBeRetried,
  PullEndedError,
  runMyTokenAction,
} from "@/app/lib/my-token/errors";
import {
  holderGroups,
  type HolderGroups,
  type MyHolder,
} from "@/app/lib/my-token/holders";
import {
  claimBoxOf,
  claimBoxText,
  closeBoxOf,
  myTokenOf,
  profileIsPublic,
  publishBoxOf,
  pullBoxOf,
  pullBoxText,
  pullDeadline,
  pullMayStart,
  RETIRED_TOKEN_TEXT,
  type MyTokenView,
} from "@/app/lib/my-token/screen";
import { handleOf, tokenLabel, type People } from "@/app/lib/people/join";
import { pullLiquidity } from "@/app/lib/pull/client";
import { isQuiet, setQuiet } from "@/app/lib/quiet";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { useLogin } from "@/app/lib/session/use-login";
import { AppShell } from "./app-shell";
import {
  AnonAvatar,
  Avatar,
  CopyAddress,
  LoadingSign,
  LockedTab,
  Modal,
  useToast,
  XLink,
} from "./bench-ui";
import { PortfolioSection } from "./portfolio-section";
import { useTransactionPopup } from "./transaction-popup-provider";

/**
 * The owner's profile and My Token (docs/docs-index.md, step 9, part 7):
 * the token's figures, closing the trusted sale, claiming fees, publishing
 * the profile and pulling the liquidity, and below them the token's holders
 * (or the sale's participants). While the sale is open, the slot that holds
 * Pull liquidity after the launch holds "Closing soon": the owner tells
 * their connections that they mean to close (docs/creator-withdrawal-model.md,
 * Closing the trusted sale, rule 7; app/lib/closing-soon/screen.ts).
 *
 * Everything a pull is built from is read by the owner's own browser when
 * the page opens and every 20 seconds (app/lib/hooks/use-my-token.ts). From
 * the press of Pull until the confirmation is cancelled or the pull has
 * ended, the site asks nobody anything (docs/creator-withdrawal-model.md,
 * Pull without warning 2 and 3): every SWR read waits (app/lib/quiet.ts),
 * whatever page the owner is on by then; a veil keeps the page from being
 * used while the pull runs; the code a pull needs (the passkey's, the
 * wallet's and its settings) is loaded before Pull is offered; and the
 * first request the pull makes to Bench is its relay. A pull is never tried
 * again from the pop-up. What the controls offer is worked out in
 * app/lib/my-token/screen.ts, what a failure says in errors.ts.
 */
export function ProfileView() {
  const { me } = useSession();
  const { login, pending } = useLogin();
  return (
    <AppShell view="profile" counted="depositors">
      <section role="tabpanel" aria-label="Profile">
        {!me ? (
          <>
            <div className="ph">
              <AnonAvatar size="lg" />
              <div className="meta">
                <h1 className="ph-name">Your profile</h1>
                <div className="line">
                  <span className="note">Not signed in</span>
                </div>
              </div>
            </div>
            <div className="lock">
              <h2>Sign in to see your token</h2>
              <p className="note">
                Your token opens with your first connection. Here you close its
                Trusted Sale, claim its fees and see who holds it.
              </p>
              <button
                type="button"
                className="btn primary"
                disabled={pending}
                onClick={() => void login()}
              >
                Sign in with X
              </button>
            </div>
          </>
        ) : (
          <SignedInProfile me={me} />
        )}
      </section>
    </AppShell>
  );
}

/** The clock in milliseconds, read again every five seconds. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * One of the profile's two figures (docs/README__Bench.md, Profile): in
 * dollars, with the SOL underneath to three decimals; in SOL alone without
 * a rate. The loading sign stays until the rate is in too, as in the
 * header, so the figure doesn't turn from SOL into dollars.
 */
function ProfileFigure({
  label,
  lamports,
  solUsd,
  rateRead,
}: {
  label: string;
  /** Null while it isn't read yet. */
  lamports: bigint | null;
  solUsd: number | null;
  /** Whether the market's answer, with its rate or without one, has come. */
  rateRead: boolean;
}) {
  const ready = lamports !== null && rateRead;
  return (
    <div className="ph-fig">
      <small>{label}</small>
      <b className="num">
        {ready ? balanceLabel(lamports, solUsd) : <LoadingSign />}
      </b>
      {ready && solUsd !== null && (
        <span className="note num">{formatSol(lamports)}</span>
      )}
    </div>
  );
}

function SignedInProfile({ me }: { me: MePayload }) {
  // The tab is in the address, `?tab=portfolio` for My Portfolio, so a link
  // there opens it from this page too: the header's Portfolio (since
  // 2026-12-08) and the way back from a token opened in My Portfolio.
  // Someone without a token yet is always on what they hold.
  const tab: "token" | "portfolio" =
    useSearchParams().get("tab") === "portfolio" || !me.network
      ? "portfolio"
      : "token";
  // A tab rewrites the address in place (Next's router follows it): no
  // load, and no step in the history.
  const setTab = (next: "token" | "portfolio") =>
    window.history.replaceState(
      null,
      "",
      next === "portfolio" ? "/profile?tab=portfolio" : "/profile"
    );
  const { read, config, failed, refresh } = useMyToken(me.wallet);
  const { holdings, worth, solUsd, rateRead } = usePortfolio(me.wallet);
  const now = useNow();
  const view = read ? myTokenOf(read.readiness, Math.floor(now / 1000)) : null;
  const pulls =
    view?.kind === "live" || view?.kind === "retired" ? view.pulls : 0;
  const isPublic = profileIsPublic(me.published, pulls);

  return (
    <>
      <div className="ph">
        <Avatar handle={`@${me.xHandle}`} url={me.avatarUrl} size="lg" />
        <div className="meta">
          <h1 className="ph-name">
            {me.name ?? "Your profile"}
            <XLink handle={me.xHandle} />
          </h1>
          {/* The Bench handle, then where the token stands, then who sees whose it is. */}
          <div className="line">
            <span className="ph-handle">@{me.handle}</span>
            {view && <TokenPill view={view} />}
            <span className="ph-pt">{isPublic ? "Public" : "Private"}</span>
          </div>
        </div>
        {me.wallet && (
          <div className="ph-figs">
            <ProfileFigure
              label="Balance"
              lamports={holdings?.lamports ?? null}
              solUsd={solUsd}
              rateRead={rateRead}
            />
            <ProfileFigure
              label="Portfolio"
              lamports={worth}
              solUsd={solUsd}
              rateRead={rateRead}
            />
          </div>
        )}
      </div>
      <nav className="subnav" role="tablist" aria-label="Profile sections">
        {me.network ? (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "token"}
            onClick={() => setTab("token")}
          >
            My Token (TT {me.tokenNumber})
          </button>
        ) : (
          // Opens with the first invite, as Connections does.
          <LockedTab label="My Token" role="tab" />
        )}
        <button
          type="button"
          role="tab"
          aria-selected={tab === "portfolio"}
          onClick={() => setTab("portfolio")}
        >
          My Portfolio
        </button>
      </nav>
      {tab === "portfolio" ? (
        me.wallet ? (
          <PortfolioSection wallet={me.wallet} />
        ) : (
          <div className="empty">Your wallet is still being created.</div>
        )
      ) : !me.network ? (
        <div className="lock">
          <h2>Your token opens with your first connection</h2>
          <p className="note">
            Someone in the network invites you on Connections. Once you accept,
            your token and its Trusted Sale open.
          </p>
          <Link className="btn primary" href="/">
            Go to Connections
          </Link>
        </div>
      ) : !me.wallet ? (
        <div className="empty">Your wallet is still being created.</div>
      ) : !view || !config || !read ? (
        <div className="empty" role="status">
          {failed
            ? "Your token can't be read right now. Trying again."
            : "Loading…"}
        </div>
      ) : view.kind === "retired" ? (
        // One sentence, and nothing to press (screen.ts: RETIRED_TOKEN_TEXT).
        <div className="empty">{RETIRED_TOKEN_TEXT}</div>
      ) : (
        <MyTokenSection
          me={me}
          wallet={me.wallet}
          view={view}
          read={read}
          config={config}
          failed={failed}
          refresh={refresh}
          now={now}
        />
      )}
    </>
  );
}

/**
 * Where the token stands, in two words: its trusted sale until it is live
 * (a closed sale that is launching included), then a live token, pulled or
 * not: the red circle around the picture says that (decided 2026-11-14).
 */
function TokenPill({ view }: { view: MyTokenView }) {
  if (view.kind === "live")
    return <span className="pill live">Live Token</span>;
  if (view.kind === "launching" || view.kind === "sale")
    return <span className="pill presale">Trusted Sale</span>;
  return null;
}

function MyTokenSection({
  me,
  wallet,
  view,
  read,
  config,
  failed,
  refresh,
  now,
}: {
  me: MePayload;
  wallet: string;
  view: MyTokenView;
  read: NonNullable<ReturnType<typeof useMyToken>["read"]>;
  config: NonNullable<ReturnType<typeof useMyToken>["config"]>;
  failed: boolean;
  refresh: () => Promise<void>;
  now: number;
}) {
  const popup = useTransactionPopup();
  // What a pull needs, loaded while the page is open, so that pressing Pull
  // loads nothing from Bench: the passkey's code, the wallet's, with its
  // settings and its session. Tried again every 5 seconds (never while the
  // site is quiet) until it works; until then no pull is offered.
  const [prepared, setPrepared] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const attempt = async () => {
      if (stopped) return;
      if (!isQuiet())
        try {
          await import("@/app/lib/pull-keys/webauthn");
          const turnkey = await import("@/app/lib/turnkey/client");
          await turnkey.signingSession();
          if (!stopped) setPrepared(true);
          return;
        } catch {
          // Tried again below.
        }
      if (!stopped) timer = window.setTimeout(attempt, 5_000);
    };
    void attempt();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
  // A pull under way keeps the site quiet until it has ended, even where
  // this page goes away meanwhile; a confirmation left open doesn't.
  const pullingRef = useRef(false);
  const [pulling, setPulling] = useState(false);
  useEffect(
    () => () => {
      if (!pullingRef.current) setQuiet(false);
    },
    []
  );
  const toast = useToast();
  const { market, mutate: refreshMarket } = useMarketToken(
    view.kind === "none" ? null : me.tokenNumber
  );
  const solUsd = market?.solUsd?.usd ?? null;
  const lamports = (value: bigint) => lamportsLabel(value, solUsd);
  // Bench's figures count only where they are of the token the browser read.
  const viewMint = view.kind === "none" ? null : view.mint;
  const marketToken =
    market?.token && market.token.mint === viewMint ? market.token : null;
  const marketSale =
    market?.sale && market.sale.mint === viewMint ? market.sale : null;
  const live = view.kind === "live" ? view : null;
  const { claimable, refresh: refreshClaimable } = useClaimable(
    config,
    wallet,
    live ? { mint: live.mint, pool: live.pool, dlmm: live.dlmm } : null
  );
  const [asking, setAsking] = useState<
    "close" | "publish" | "pull" | "closing_soon" | null
  >(null);
  const [publishing, setPublishing] = useState(false);
  const [announcing, setAnnouncing] = useState(false);
  const busy = popup.busy || publishing || announcing;
  const saleRuns = view.kind === "sale" && view.phase !== "closed";
  const closingSoon = useClosingSoon(saleRuns, wallet);

  const close = closeBoxOf({
    view,
    launchesOpen: read.launchesOpen,
    hasPasskey: read.hasPasskey,
    allClosesPaused: closingSoon.allClosesPaused,
    nowSeconds: Math.floor(now / 1000),
  });
  const claim = claimBoxOf(view, claimable, lamports);
  const pull = pullBoxOf({
    view,
    readiness: read.readiness,
    loadedAt: read.loadedAt,
    nowMs: now,
    trustedLamports: marketToken
      ? BigInt(marketToken.trustedWith.lamports)
      : null,
    marketPulls: marketToken ? marketToken.pulls : null,
    prepared,
  });
  const publish = publishBoxOf(me.published, live?.pulls ?? 0);
  const soon = closingSoonBoxOf({
    view,
    launchesOpen: read.launchesOpen,
    until: closingSoon.until,
    allClosesPaused: closingSoon.allClosesPaused,
    nowSeconds: Math.floor(now / 1000),
  });
  /** A moment of the signal's, as the close box writes one: in the reader's own time zone. */
  const soonTime = (seconds: number) => closableTime(BigInt(seconds));

  if (view.kind === "none")
    return (
      <div className="lock">
        <h2>Your token is being opened</h2>
        <p className="note">
          It opens with your first connection, which can take a few minutes. Its
          Trusted Sale starts then.
        </p>
      </div>
    );

  /** What a close came to, said once it is known. */
  function closed(outcome: CloseSaleOutcome) {
    toast(
      outcome.launch === "launched"
        ? "Your Trusted Sale is closed and your token is live."
        : "Your Trusted Sale is closed. Your token is launching."
    );
  }

  function runClose() {
    setAsking(null);
    popup
      .run({
        label: "Close your Trusted Sale",
        run: (reached) =>
          runMyTokenAction(
            "close",
            async (onStage) => {
              // Bench's payer as this browser read it from the chain: the
              // only key the close Bench prepares may be paid by.
              const benchPayer = read.benchPayer;
              if (!benchPayer)
                throw new CloseSaleRequestError(
                  "settings_unread",
                  "Bench's settings can't be read from the chain, so a close can't be checked",
                  0
                );
              closed(
                await closeTrustedSale(
                  { wallet: address(wallet), benchPayer },
                  { onStage }
                )
              );
            },
            reached
          ),
        explain: myTokenErrorMessage,
        mayRetry: myTokenMayBeRetried,
      })
      .then(
        () => {},
        () => {}
      )
      .finally(() => void refresh());
  }

  function runClaim() {
    if (!live) return;
    popup
      .run({
        label: "Claim fees",
        run: (reached) =>
          runMyTokenAction(
            "claim",
            async (onStage) => {
              const outcome = await claimFees(
                {
                  wallet: address(wallet),
                  mint: address(live.mint),
                  pool: address(live.pool),
                  dlmm: live.dlmm,
                },
                { onStage }
              );
              toast(
                `Claimed ${lamports(outcome.payout.owner)} to your wallet.`
              );
            },
            reached
          ),
        explain: myTokenErrorMessage,
        mayRetry: myTokenMayBeRetried,
      })
      .then(
        () => {},
        () => {}
      )
      .finally(() => {
        void refreshClaimable();
        // A claim pays into the wallet: the balance is read again.
        void refreshHoldings();
      });
  }

  function runPull() {
    setAsking(null);
    // Only from what is still fresh: otherwise nothing starts, and the page
    // reads again.
    if (
      read.readiness.status !== "ready" ||
      !pullMayStart({ loadedAt: read.loadedAt, nowMs: Date.now() })
    ) {
      setQuiet(false);
      void refresh();
      if (read.readiness.status === "ready")
        toast(
          "What the pull is built from is being read again. Press Pull once more."
        );
      return;
    }
    const input = read.readiness.input;
    const deadline = pullDeadline(read.loadedAt);
    pullingRef.current = true;
    setPulling(true);
    popup
      .run({
        label: "Pull liquidity",
        run: (reached) =>
          runMyTokenAction(
            "pull",
            async (onStage) => {
              const outcome = await pullLiquidity(input, { onStage, deadline });
              if (outcome.status !== "landed")
                throw new PullEndedError(outcome);
            },
            reached
          ),
        explain: myTokenErrorMessage,
        // Never from the pop-up: a pull starts anew from the page.
        mayRetry: () => false,
      })
      .then(
        () => toast("Liquidity pulled. Your profile is now public."),
        () => {}
      )
      .finally(() => {
        // The site reads again only once the pull has ended: the chain's pull
        // count, then the market's "trusted with", which a pull empties.
        pullingRef.current = false;
        setPulling(false);
        setQuiet(false);
        void refresh();
        void refreshMarket();
        void refreshHoldings();
      });
  }

  /** The press, once confirmed: nothing on-chain, so no pop-up of the transactions'. */
  async function runAnnounce() {
    setAsking(null);
    setAnnouncing(true);
    try {
      const done = await announceClosingSoon();
      closingSoon.set(done.until);
      toast(announcedText(done.mailed));
    } catch (cause) {
      const refused = cause instanceof ClosingSoonRequestError ? cause : null;
      if (refused?.code === "already_active" && refused.until !== null) {
        // Another tab or press got there first: its signal shows.
        closingSoon.set(refused.until);
        toast(alreadyAnnouncedText(refused.until, soonTime));
      } else {
        if (refused?.code === "sale_not_open") void refresh();
        toast(
          refused && refused.code !== "request_failed"
            ? refused.message
            : "Your connections couldn't be told right now. Try again in a moment."
        );
      }
    } finally {
      setAnnouncing(false);
    }
  }

  async function runPublish() {
    setAsking(null);
    setPublishing(true);
    try {
      const response = await fetch("/api/profile/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        cache: "no-store",
      });
      if (!response.ok) throw new Error(String(response.status));
      toast(
        "Your profile is published. Everyone sees who is behind your token."
      );
      // The session says it from now on.
      window.location.reload();
    } catch {
      toast("Your profile couldn't be published. Try again in a moment.");
    } finally {
      setPublishing(false);
    }
  }

  const trustedWith =
    marketToken && view.kind === "live" ? money(marketToken.trustedWith) : "—";
  const marketCap = marketToken ? money(marketToken.marketCap) : "—";

  return (
    <>
      {/* While a pull runs, the page can't be used: nothing is clicked or
          hovered that would ask anyone anything before the pull has ended. */}
      {pulling && <div className="pull-veil" aria-hidden="true" />}
      {failed && (
        <div className="callout" role="status">
          Your token can&apos;t be read right now. What is shown is what was
          read last.
        </div>
      )}
      {view.kind === "sale" || view.kind === "launching" ? (
        <div className="mt-box">
          <div className="mt-head">
            <span className="num">TT {me.tokenNumber}</span>
            <span className="mt-label">Token Address</span>
            <CopyAddress address={view.mint} label="Token address" full />
          </div>
          <div className="stats">
            <div className="stat">
              <small>Committed in your Trusted Sale</small>
              <b className="num">
                {view.kind === "sale" ? lamports(view.sale.presaleTotal) : "—"}
              </b>
            </div>
            <div className="stat">
              <small>Depositors</small>
              <b className="num">
                {view.kind === "sale" ? view.sale.depositors : "—"}
              </b>
            </div>
            <div className="stat">
              {/* At most: every order fills only if no trust level stops it. */}
              <small>Max opening market cap</small>
              <b className="num">
                {marketSale?.projected
                  ? money(marketSale.projected.marketCap)
                  : "—"}
              </b>
            </div>
            <div className="stat">
              <small>Max sold in Trusted Sale</small>
              <b className="num">
                {marketSale?.projected
                  ? `${supplyShareLabel(marketSale.projected.tokens)} of supply`
                  : "—"}
              </b>
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-box">
          <div className="mt-head">
            <span className="num">TT {me.tokenNumber}</span>
            <span className="mt-label">Token Address</span>
            <CopyAddress address={view.mint} label="Token address" full />
          </div>
          <div className="stats">
            <div className="stat">
              <small>Claimable fees</small>
              <b className="num">
                {claimable ? lamports(claimable.owner) : "—"}
              </b>
            </div>
            <div className="stat">
              <small>Market cap</small>
              <b className="num">{marketCap}</b>
            </div>
            <div className="stat">
              <small>You&apos;re trusted with</small>
              <b className="num">{trustedWith}</b>
            </div>
            <div className="stat">
              <small>Holders</small>
              <b className="num">
                {marketToken ? (market?.holders ?? "—") : "—"}
              </b>
            </div>
          </div>
        </div>
      )}
      <div className="ctl-grid" role="group" aria-label="Controls">
        {close && (
          <div className="ctl">
            <b>Close Trusted Sale</b>
            <p>
              {close.kind === "offer"
                ? // The user's words, 2026-12-02.
                  "Launches your token. After the close, it is openly tradable for everyone."
                : close.kind === "closed"
                  ? "Your Trusted Sale is closed. Your token is launching."
                  : close.kind === "reopened"
                    ? `Your sale opened again because the launch didn't come within 7 days. Depositors get a day to take their SOL back: you can close it again from ${closableTime(close.from)}.`
                    : close.kind === "launches_closed"
                      ? "Bench hasn't opened launches yet."
                      : close.kind === "paused"
                        ? ALL_CLOSES_PAUSED_TEXT
                        : close.kind === "empty"
                          ? "Nothing is committed yet: a sale closes once something is in it."
                          : // The user's words, 2026-12-02.
                            "Launching your token requires you to fully set up your passkey first."}
            </p>
            {close.kind === "no_passkey" ? (
              <Link className="btn primary" href="/settings#pulls">
                Activate passkey
              </Link>
            ) : (
              <button
                type="button"
                className="btn primary"
                disabled={busy || close.kind !== "offer"}
                onClick={() => setAsking("close")}
              >
                Close Trusted Sale
              </button>
            )}
          </div>
        )}
        {claim && (
          <div className="ctl">
            <b>Claim fees</b>
            <p>{claimBoxText(claim, lamports)}</p>
            <button
              type="button"
              className="btn primary"
              disabled={busy || claim.kind !== "offer"}
              onClick={runClaim}
            >
              {claim.kind === "offer"
                ? `Claim ${lamports(claim.payout)}`
                : "Claim fees"}
            </button>
          </div>
        )}
        <div className="ctl">
          <b>Publish profile</b>
          <p>
            {publish.kind === "published"
              ? "Everyone sees who is behind your token: your name, your picture and your X account."
              : publish.kind === "public_by_pull"
                ? "Your profile is public since your pull: everyone sees who is behind your token."
                : // The user's words, 2026-12-02 ("Let's" in their note).
                  "Lets everyone see your name, picture and X account, instead of only your TT number. This can't be undone."}
          </p>
          <button
            type="button"
            className={`btn ${publish.kind === "offer" ? "primary" : "done"}`}
            disabled={busy || publish.kind !== "offer"}
            onClick={() => setAsking("publish")}
          >
            {publish.kind === "offer" ? "Publish profile" : "Public"}
          </button>
        </div>
        {soon && (
          <div className="ctl">
            <b>{CLOSING_SOON_TITLE}</b>
            <p>{closingSoonBoxText(soon, soonTime)}</p>
            {soon.kind !== "launches_closed" &&
              soon.kind !== "closes_paused" && (
                <button
                  type="button"
                  className={`btn ${soon.kind === "active" ? "done" : "primary"}`}
                  disabled={busy || soon.kind !== "offer"}
                  onClick={() => setAsking("closing_soon")}
                >
                  {soon.kind === "active"
                    ? CLOSING_SOON_DONE
                    : CLOSING_SOON_BUTTON}
                </button>
              )}
          </div>
        )}
        {pull && (
          <div className="ctl">
            <b>Pull liquidity</b>
            <p>
              {pullBoxText(pull, {
                trustedWith,
                least: (value) => lamportsRounded(value, solUsd, "up"),
              })}
            </p>
            {pull.kind === "no_passkey" ? (
              <Link className="btn danger" href="/settings#pulls">
                Activate passkey
              </Link>
            ) : (
              <button
                type="button"
                className="btn danger"
                disabled={busy || pull.kind !== "offer"}
                onClick={() => {
                  // From here until the pull has ended, the site reads nothing.
                  setQuiet(true);
                  setAsking("pull");
                }}
              >
                Pull liquidity
              </button>
            )}
          </div>
        )}
      </div>
      {view.kind === "live" ? (
        <HoldersList wallet={wallet} />
      ) : (
        <ParticipantsList number={me.tokenNumber} />
      )}

      <Modal
        open={asking === "close"}
        onClose={() => setAsking(null)}
        title="Close your Trusted Sale?"
      >
        {/* A second step only: the heading and the buttons, no text (the user, 2026-12-02). */}
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(null)}
          >
            Cancel
          </button>
          <button type="button" className="btn primary rd" onClick={runClose}>
            Close and launch
          </button>
        </div>
      </Modal>
      <Modal
        open={asking === "publish"}
        onClose={() => setAsking(null)}
        title="Publish your profile?"
      >
        <p>
          Everyone will see that TT {me.tokenNumber} is yours: your name, your
          picture and your X account, on Trade and on your token&apos;s page.
          Publishing is for good: it can&apos;t be undone.
        </p>
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(null)}
          >
            Cancel
          </button>
          {/* One pop-up, not two (the user, 2026-12-03: "the publish
              profile has two pop ups now, only the first one needs to
              stay"): it says publishing can't be undone. */}
          <button
            type="button"
            className="btn primary rd"
            disabled={publishing}
            onClick={() => void runPublish()}
          >
            Publish
          </button>
        </div>
      </Modal>
      <Modal
        open={asking === "closing_soon"}
        onClose={() => setAsking(null)}
        title={CLOSING_SOON_CONFIRM_TITLE}
      >
        <p>{CLOSING_SOON_CONFIRM_TEXT}</p>
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(null)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            disabled={announcing}
            onClick={() => void runAnnounce()}
          >
            {CLOSING_SOON_BUTTON}
          </button>
        </div>
      </Modal>
      <Modal
        open={asking === "pull"}
        onClose={() => {
          setQuiet(false);
          setAsking(null);
        }}
        title="Pull liquidity?"
      >
        <p>
          You take the SOL behind your token, about {trustedWith}. Holders keep
          their tokens, and your profile becomes public after the pull. The
          price falls back towards where it started, and holders can sell again
          as new buys come in.
        </p>
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => {
              setQuiet(false);
              setAsking(null);
            }}
          >
            Cancel
          </button>
          <button type="button" className="btn danger rd" onClick={runPull}>
            Pull with my passkey
          </button>
        </div>
      </Modal>
    </>
  );
}

/** My Token's tabs over the owner's holders (decided 2026-11-14). */
const HOLDER_GROUPS = [
  { key: "all", label: "All" },
  { key: "connections", label: "Connections" },
  { key: "market", label: "Market buyers" },
] as const;

function HolderRow({ row, people }: { row: MyHolder; people: People }) {
  const person = "tt" in row.party ? people.get(row.party.tt) : undefined;
  return (
    <div className="row">
      {person ? (
        <Avatar handle={`@${handleOf(person)}`} url={person.avatarUrl} />
      ) : (
        <AnonAvatar />
      )}
      <div className="who">
        <b>
          {"tt" in row.party ? (
            tokenLabel(row.party.tt, person)
          ) : (
            <span className="mono">{`${row.party.wallet.slice(0, 4)}…${row.party.wallet.slice(-4)}`}</span>
          )}
        </b>
      </div>
      <div className="amt num">
        <b>{supplyShareLabel(row.amount)}</b>
        <small>of supply</small>
      </div>
    </div>
  );
}

function HoldersList({ wallet }: { wallet: string }) {
  const { holders, failed } = useMyHolders(true, wallet);
  const { people, mineLoaded } = usePeople();
  const [group, setGroup] = useState<keyof HolderGroups>("all");
  // Who is a connection comes from the owner's own list: until it has
  // come, the two groups wait, and nobody is called a stranger.
  const groups = holderGroups(
    holders?.holders ?? [],
    mineLoaded ? (tt) => people.get(tt)?.relation === "connection" : null
  );
  const known = (key: keyof HolderGroups) => key === "all" || mineLoaded;
  const keyOf = (row: MyHolder) =>
    "tt" in row.party ? `tt${row.party.tt}` : row.party.wallet;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="sec-head">
        <h2>Holders</h2>
        <div className="seg" role="group" aria-label="Holder type">
          {HOLDER_GROUPS.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              aria-pressed={group === key}
              onClick={() => setGroup(key)}
            >
              {label} ({known(key) ? groups[key].length : "…"})
            </button>
          ))}
        </div>
      </div>
      {holders ? (
        // The three lists stand in one place and only the chosen one is
        // shown: the room is the longest list's, so switching tabs doesn't
        // move the page (bench.css: .hl-stack).
        <div className="hl-stack">
          {HOLDER_GROUPS.map(({ key }) => (
            <div key={key} className="list" data-shown={group === key}>
              {groups[key].map((row) => (
                <HolderRow key={keyOf(row)} row={row} people={people} />
              ))}
              {groups[key].length === 0 && (
                <div className="empty" role={known(key) ? undefined : "status"}>
                  {known(key) ? "No holders in this group." : "Loading…"}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="list">
          <div className="empty" role="status">
            {failed ? "Your holders can't be read right now." : "Loading…"}
          </div>
        </div>
      )}
      {holders && holders.total > holders.holders.length && (
        <p className="note">
          The largest {holders.holders.length} of {holders.total} are shown.
        </p>
      )}
    </div>
  );
}

function ParticipantsList({ number }: { number: number }) {
  const { data, error } = useSWR(
    ["market", "participants", number] as const,
    ([, , asked]) => fetchSaleParticipants(asked),
    { refreshInterval: MY_TOKEN_POLL_MS, revalidateOnFocus: true }
  );
  const { people } = usePeople();
  // The depositors on this page are seen: the header's number for them
  // clears (app/lib/badges/seen.ts).
  useDepositorsSeen(number, data?.total ?? null);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="sec-head">
        <h2>Participants</h2>
      </div>
      <div className="list">
        {data?.participants.map((row) => {
          const person =
            "tt" in row.party ? people.get(row.party.tt) : undefined;
          return (
            <div
              className="row"
              key={"tt" in row.party ? `tt${row.party.tt}` : row.party.wallet}
            >
              {person ? (
                <Avatar
                  handle={`@${handleOf(person)}`}
                  url={person.avatarUrl}
                />
              ) : (
                <AnonAvatar />
              )}
              <div className="who">
                <b>
                  {"tt" in row.party ? (
                    tokenLabel(row.party.tt, person)
                  ) : (
                    <span className="mono">{`${row.party.wallet.slice(0, 4)}…${row.party.wallet.slice(-4)}`}</span>
                  )}
                </b>
              </div>
              <div className="amt num">
                <b>{money(row.amount)}</b>
              </div>
            </div>
          );
        })}
        {data && data.participants.length === 0 && (
          <div className="empty">
            Nobody has deposited yet. Your connections can deposit on your
            token&apos;s page.
          </div>
        )}
        {!data && (
          <div className="empty" role="status">
            {error ? "The participants can't be read right now." : "Loading…"}
          </div>
        )}
      </div>
    </div>
  );
}

/** When a reopened sale can be closed again: the day and the time, in the reader's own time zone. */
function closableTime(seconds: bigint): string {
  return new Date(Number(seconds) * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
