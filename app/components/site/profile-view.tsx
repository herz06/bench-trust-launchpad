"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import useSWR from "swr";
import { address } from "@solana/kit";
import { claimFees } from "@/app/lib/claim-fees/client";
import {
  closeTrustedSale,
  CloseSaleRequestError,
  resumeCloseSale,
  type CloseSaleOutcome,
} from "@/app/lib/close-sale/client";
import { useMarketToken } from "@/app/lib/hooks/use-market";
import {
  useClaimable,
  useMyHolders,
  useMyToken,
  MY_TOKEN_POLL_MS,
} from "@/app/lib/hooks/use-my-token";
import { usePeople } from "@/app/lib/hooks/use-people";
import { fetchSaleParticipants } from "@/app/lib/market/client";
import { supplyShareLabel } from "@/app/lib/market/token-page";
import { lamportsLabel, money } from "@/app/lib/money";
import {
  myTokenErrorMessage,
  myTokenMayBeRetried,
  PullEndedError,
  runMyTokenAction,
} from "@/app/lib/my-token/errors";
import type { MyHolder } from "@/app/lib/my-token/holders";
import {
  claimBoxOf,
  closeBoxOf,
  myTokenOf,
  profileIsPublic,
  publishBoxOf,
  pullBoxOf,
  type MyTokenView,
} from "@/app/lib/my-token/screen";
import { handleOf, tokenLabel } from "@/app/lib/people/join";
import { pullLiquidity } from "@/app/lib/pull/client";
import { setQuiet } from "@/app/lib/quiet";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { useLogin } from "@/app/lib/session/use-login";
import { AppShell } from "./app-shell";
import {
  AnonAvatar,
  Avatar,
  CopyAddress,
  Modal,
  useToast,
  XLink,
} from "./bench-ui";
import { Building } from "./building";
import { useTransactionPopup } from "./transaction-popup-provider";

/**
 * The owner's profile and My Token (docs/docs-index.md, step 9, part 7):
 * the token's figures, closing the trusted sale, claiming fees, publishing
 * the profile and pulling the liquidity, and below them the token's holders
 * (or the sale's participants).
 *
 * Everything a pull is built from is read by the owner's own browser when
 * the page opens and every 20 seconds (app/lib/hooks/use-my-token.ts). While
 * a pull is being confirmed the site asks nobody anything: every SWR read
 * waits (app/lib/quiet.ts), the code a pull needs (the passkey's, the
 * wallet's and its settings) is loaded when the page opens, and the first
 * request the pull makes to Bench is its relay
 * (docs/creator-withdrawal-model.md, Pull without warning 2 and 3). What the controls offer is worked out in
 * app/lib/my-token/screen.ts, what a failure says in errors.ts.
 */
export function ProfileView() {
  const { me } = useSession();
  const { login, pending } = useLogin();
  return (
    <AppShell view="profile">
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
                trusted sale, claim its fees and see who holds it.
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

/** Whether the member's own profile is published (GET /api/me). */
const publishedOf = (me: MePayload) =>
  (me as MePayload & { published?: boolean }).published === true;

/** The clock in milliseconds, read again every five seconds. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function SignedInProfile({ me }: { me: MePayload }) {
  const [tab, setTab] = useState<"token" | "portfolio">("token");
  const { read, config, failed, refresh } = useMyToken(me.wallet);
  const now = useNow();
  const view = read ? myTokenOf(read.readiness, Math.floor(now / 1000)) : null;
  const pulls = view?.kind === "live" ? view.pulls : 0;
  const isPublic = profileIsPublic(publishedOf(me), pulls);

  return (
    <>
      <div className="ph">
        <Avatar handle={`@${me.xHandle}`} url={me.avatarUrl} size="lg" />
        <div className="meta">
          <h1 className="ph-name">
            {me.name ?? "Your profile"}
            <XLink handle={me.xHandle} />
          </h1>
          <div className="line">
            <span className="ph-pt">{isPublic ? "Public" : "Private"}</span>
            {view && <TokenPill view={view} />}
          </div>
        </div>
      </div>
      <nav className="subnav" role="tablist" aria-label="Profile sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "token"}
          onClick={() => setTab("token")}
        >
          My Token
        </button>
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
        <Building what="My Portfolio" />
      ) : !me.network ? (
        <div className="lock">
          <h2>Your token opens with your first connection</h2>
          <p className="note">
            Someone in the network invites you on Connections. Once you accept,
            your token and its trusted sale open.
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

function TokenPill({ view }: { view: MyTokenView }) {
  if (view.kind === "live" && view.pulls > 0)
    return (
      <span className="pill" style={{ color: "var(--down)" }}>
        Liquidity pulled
      </span>
    );
  if (view.kind === "live")
    return <span className="pill live">Live token</span>;
  if (view.kind === "launching")
    return <span className="pill presale">Launching</span>;
  if (view.kind === "sale")
    return (
      <span className="pill presale">
        {view.phase === "closed" ? "Launching" : "Trusted sale"}
      </span>
    );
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
  // What a pull needs, loaded now: pressing Pull loads nothing from Bench.
  // The passkey's code; the wallet's, with its settings and its session.
  useEffect(() => {
    void import("@/app/lib/pull-keys/webauthn").catch(() => {});
    void import("@/app/lib/turnkey/client")
      .then((turnkey) => turnkey.signingSession())
      .catch(() => {});
    // Leaving the page ends any quiet it began.
    return () => setQuiet(false);
  }, []);
  const toast = useToast();
  const { market } = useMarketToken(
    view.kind === "none" ? null : me.tokenNumber
  );
  const solUsd = market?.solUsd?.usd ?? null;
  const lamports = (value: bigint) => lamportsLabel(value, solUsd);
  const live = view.kind === "live" ? view : null;
  const { claimable, refresh: refreshClaimable } = useClaimable(
    config,
    wallet,
    live ? { mint: live.mint, pool: live.pool } : null
  );
  const [pendingClose, setPendingClose] = useState<string | null>(null);
  const [asking, setAsking] = useState<
    "close" | "publish" | "publish_again" | "pull" | null
  >(null);
  const [publishing, setPublishing] = useState(false);
  const busy = popup.busy || publishing;

  const close = closeBoxOf({
    view,
    launchesOpen: read.launchesOpen,
    hasPasskey: read.hasPasskey,
    pendingClose: pendingClose !== null,
  });
  const claim = claimBoxOf(view, claimable, lamports);
  const pull = pullBoxOf({
    view,
    readiness: read.readiness,
    loadedAt: read.loadedAt,
    nowMs: now,
    trustedLamports: market?.token
      ? BigInt(market.token.trustedWith.lamports)
      : null,
  });
  const publish = publishBoxOf(publishedOf(me), live?.pulls ?? 0);

  if (view.kind === "none")
    return (
      <div className="lock">
        <h2>Your token is being opened</h2>
        <p className="note">
          It opens with your first connection, which can take a few minutes. Its
          trusted sale starts then.
        </p>
      </div>
    );

  /** What a close came to, said once it is known. */
  function closed(outcome: CloseSaleOutcome) {
    if (outcome.status === "pending") {
      setPendingClose(outcome.transaction);
      toast("Your close is on its way. This page asks Bench about it again.");
      return;
    }
    setPendingClose(null);
    toast(
      outcome.launch === "launched"
        ? "Your trusted sale is closed and your token is live."
        : "Your trusted sale is closed. Your token is launching."
    );
  }

  function runClose() {
    setAsking(null);
    const resume = pendingClose;
    popup
      .run({
        label: resume ? "Ask about your close" : "Close your trusted sale",
        run: (reached) =>
          runMyTokenAction(
            "close",
            async (onStage) => {
              if (resume) {
                onStage("confirming");
                return closed(await resumeCloseSale(resume));
              }
              closed(
                await closeTrustedSale(
                  { wallet: address(wallet) },
                  { onStage, programAddress: config.programId }
                )
              );
            },
            reached
          ).catch((error: unknown) => {
            // A close that may be on its way is asked about again, never signed twice.
            const cause = (error as { cause?: unknown }).cause;
            if (cause instanceof CloseSaleRequestError && cause.signedClose)
              setPendingClose(cause.signedClose);
            throw error;
          }),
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
                },
                { onStage, programAddress: config.programId }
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
      .finally(() => void refreshClaimable());
  }

  function runPull() {
    setAsking(null);
    if (read.readiness.status !== "ready") return;
    const input = read.readiness.input;
    popup
      .run({
        label: "Pull liquidity",
        run: (reached) =>
          runMyTokenAction(
            "pull",
            async (onStage) => {
              const outcome = await pullLiquidity(input, { onStage });
              if (outcome.status !== "landed")
                throw new PullEndedError(outcome);
            },
            reached
          ),
        explain: myTokenErrorMessage,
        mayRetry: myTokenMayBeRetried,
      })
      .then(
        () => toast("Liquidity pulled. Your profile is now public."),
        () => {}
      )
      .finally(() => {
        // The site reads again only once the pull has ended.
        setQuiet(false);
        void refresh();
      });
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
    market?.token && view.kind === "live"
      ? money(market.token.trustedWith)
      : "—";
  const marketCap = market?.token ? money(market.token.marketCap) : "—";

  return (
    <>
      <div className="note">
        <span className="num">TT {me.tokenNumber}</span> · Token address{" "}
        <CopyAddress address={view.mint} label="Token address" />
      </div>
      {failed && (
        <div className="callout" role="status">
          Your token can&apos;t be read right now. What is shown is what was
          read last.
        </div>
      )}
      {view.kind === "sale" || view.kind === "launching" ? (
        <div className="stats">
          <div className="stat">
            <small>Committed in your trusted sale</small>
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
            <small>Projected opening market cap</small>
            <b className="num">
              {market?.sale?.projected
                ? money(market.sale.projected.marketCap)
                : "—"}
            </b>
          </div>
          <div className="stat">
            <small>The sale would hold</small>
            <b className="num">
              {market?.sale?.projected
                ? `${supplyShareLabel(market.sale.projected.tokens)} of supply`
                : "—"}
            </b>
          </div>
        </div>
      ) : (
        <div className="stats">
          <div className="stat">
            <small>Claimable fees</small>
            <b className="num">{claimable ? lamports(claimable.owner) : "—"}</b>
          </div>
          <div className="stat">
            <small>You&apos;re trusted with</small>
            <b className="num">{trustedWith}</b>
          </div>
          <div className="stat">
            <small>Market cap</small>
            <b className="num">{marketCap}</b>
          </div>
          <div className="stat">
            <small>Holders</small>
            <b className="num">{market?.holders ?? "—"}</b>
          </div>
        </div>
      )}
      {live && live.pulls > 0 && (
        <div className="callout bad">
          You pulled the liquidity out of your token. Your profile is public.
          Holders keep their tokens.
        </div>
      )}
      <div className="ctl-grid" role="group" aria-label="Controls">
        {close && (
          <div className="ctl">
            <b>Close trusted sale</b>
            <p>
              {close.kind === "offer"
                ? `Launch your token: everything committed, ${lamports(close.committed)} now, buys tokens at the opening. Nothing can be deposited or taken back after this. One signature, no passkey.`
                : close.kind === "pending"
                  ? "Your close is on its way. Bench keeps sending it until it lands."
                  : close.kind === "closed"
                    ? "Your trusted sale is closed. Your token is launching."
                    : close.kind === "launches_closed"
                      ? "Bench hasn't opened launches yet."
                      : close.kind === "empty"
                        ? "Nothing is committed yet: a sale closes once something is in it."
                        : "Closing needs a passkey to be set up first: it is what a pull asks for later."}
            </p>
            {close.kind === "no_passkey" ? (
              <Link className="btn primary" href="/settings">
                Set up a passkey
              </Link>
            ) : (
              <button
                type="button"
                className="btn primary"
                disabled={
                  busy || (close.kind !== "offer" && close.kind !== "pending")
                }
                onClick={() =>
                  close.kind === "pending" ? runClose() : setAsking("close")
                }
              >
                {close.kind === "pending" ? "Ask again" : "Close trusted sale"}
              </button>
            )}
          </div>
        )}
        {claim && (
          <div className="ctl">
            <b>Claim fees</b>
            <p>
              {claim.kind === "offer"
                ? `${lamports(claim.payout)} ready to claim. All of it goes to your wallet in one go.`
                : claim.kind === "loading"
                  ? "Reading what you can claim…"
                  : claim.why}
            </p>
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
                : "Show your name, picture and X account with your token, to everyone, instead of only your TT number. This can't be undone."}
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
        {pull && (
          <div className="ctl">
            <b>Pull liquidity</b>
            <p>
              {pull.kind === "offer"
                ? `Take all ${trustedWith}. Holders keep their tokens, and your profile becomes public. Your passkey approves it.`
                : pull.kind === "restart_owed"
                  ? "Your last pull's restart is still owed: there is nothing to pull until holders' selling has brought the price to its start."
                  : pull.kind === "no_passkey"
                    ? "A pull is approved with your passkey: set one up first."
                    : pull.kind === "nothing"
                      ? "There is no SOL behind your token right now, so there is nothing to pull."
                      : "Getting the pull ready…"}
            </p>
            {pull.kind === "no_passkey" ? (
              <Link className="btn danger" href="/settings">
                Set up a passkey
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
        title="Close your trusted sale?"
      >
        <p>
          Your token launches: everything committed buys tokens at the opening,
          at the same price for every depositor. Nothing can be deposited or
          taken back after this. Your wallet signs once; no passkey is asked
          for.
        </p>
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
          <button
            type="button"
            className="btn primary rd"
            onClick={() => setAsking("publish_again")}
          >
            Continue
          </button>
        </div>
      </Modal>
      <Modal
        open={asking === "publish_again"}
        onClose={() => setAsking(null)}
        title="Publish for good?"
      >
        <p>
          Once published, your profile stays public. There is no way back to
          private.
        </p>
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(null)}
          >
            Keep it private
          </button>
          <button
            type="button"
            className="btn primary rd"
            disabled={publishing}
            onClick={() => void runPublish()}
          >
            Publish for good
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
          You withdraw all {trustedWith} behind your token. Holders keep their
          tokens, and your profile becomes public after the pull. The price
          drops to the token&apos;s starting price, and holders can only sell
          into SOL from new buys.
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

/** "Through your trusted sale", "Bought on the market". */
const VIA: Record<NonNullable<MyHolder["via"]>, string> = {
  trusted_sale: "Through your trusted sale",
  market: "Bought on the market",
};

function HoldersList({ wallet }: { wallet: string }) {
  const { holders, failed } = useMyHolders(true, wallet);
  const { people } = usePeople();
  const [group, setGroup] = useState<"all" | "trusted_sale" | "market">("all");
  const rows = holders?.holders ?? [];
  const shown =
    group === "all" ? rows : rows.filter((row) => row.via === group);
  const count = (via: MyHolder["via"]) =>
    rows.filter((row) => row.via === via).length;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="sec-head">
        <div>
          <h2>Holders</h2>
          <span className="note">Only you see this list.</span>
        </div>
        <div className="seg" role="group" aria-label="Holder type">
          <button
            type="button"
            aria-pressed={group === "all"}
            onClick={() => setGroup("all")}
          >
            All ({holders?.total ?? 0})
          </button>
          <button
            type="button"
            aria-pressed={group === "trusted_sale"}
            onClick={() => setGroup("trusted_sale")}
          >
            Trusted sale ({count("trusted_sale")})
          </button>
          <button
            type="button"
            aria-pressed={group === "market"}
            onClick={() => setGroup("market")}
          >
            Market ({count("market")})
          </button>
        </div>
      </div>
      <div className="list">
        {shown.map((row) => {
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
                <small>{row.via ? VIA[row.via] : " "}</small>
              </div>
              <div className="amt num">
                <b>{supplyShareLabel(row.amount)}</b>
                <small>of supply</small>
              </div>
            </div>
          );
        })}
        {holders && shown.length === 0 && (
          <div className="empty">No holders in this group.</div>
        )}
        {!holders && (
          <div className="empty" role="status">
            {failed ? "Your holders can't be read right now." : "Loading…"}
          </div>
        )}
      </div>
      {holders && holders.total > rows.length && (
        <p className="note">
          The largest {rows.length} of {holders.total} are shown.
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
