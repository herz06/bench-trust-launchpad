"use client";

import Link from "next/link";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import useSWR from "swr";
import {
  acceptInvite,
  ConnectionsRequestError,
  searchXAccounts,
  sendInvite,
} from "@/app/lib/connections/client";
import {
  acceptConfirm,
  CONNECTIONS_EMPTY,
  CONNECTIONS_MOST_ROWS,
  CONNECTIONS_TABS,
  defaultTab,
  inviteConfirm,
  inviteHandleOf,
  inviteRefusal,
  listIsCut,
  rowAction,
  rowsLeftToLoad,
  stageOf,
  type ConnectionsTab,
  type TokenStage,
} from "@/app/lib/connections/screen";
import type {
  ConnectionsOverviewPayload,
  ConnectionsPerson,
  XSuggestion,
} from "@/app/lib/connections/types";
import { useConnections } from "@/app/lib/hooks/use-connections";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import type { MarketToken } from "@/app/lib/market/types";
import { theyHoldByNumber, youHoldByNumber } from "@/app/lib/connections/holds";
import { closingSoonShown } from "@/app/lib/closing-soon/screen";
import { useMyHolders } from "@/app/lib/hooks/use-my-token";
import { usePortfolio } from "@/app/lib/hooks/use-portfolio";
import { fetchSaleParticipants } from "@/app/lib/market/client";
import { agoLabel, balanceLabel, money } from "@/app/lib/money";
import type { MePayload } from "@/app/lib/session/types";
import { Avatar, useToast, XLink } from "./bench-ui";
import {
  ConnectConfirmDialog,
  type ConnectConfirmTarget,
} from "./connect-confirm-dialog";
import { HowItWorksDialog } from "./how-it-works-dialog";
import { Mark } from "./shared";
import { TokenAvatar } from "./token-avatar";

/** How long after the last keystroke the suggestions are asked for. */
const SEARCH_DEBOUNCE_MS = 350;

type Received = ConnectionsOverviewPayload["received"][number];
type Sent = ConnectionsOverviewPayload["sent"][number];
type Connected = ConnectionsOverviewPayload["connected"][number];

function HandleLink({ handle }: { handle: string }) {
  return (
    <a
      className="cl-handle"
      href={`https://x.com/${encodeURIComponent(handle)}`}
      target="_blank"
      rel="noopener noreferrer"
    >
      @{handle}
    </a>
  );
}

/** What a row says about the other's token: its number, where it stands, and what it is trusted with once it is live. */
function TokenLine({
  person,
  stage,
}: {
  person: ConnectionsPerson;
  stage: TokenStage;
}) {
  return (
    <>
      {stage.kind === "live" ? (
        stage.pulled ? (
          <span className="pill">Liquidity pulled</span>
        ) : (
          <span className="pill live">Live</span>
        )
      ) : stage.kind === "sale" ? (
        <span className="pill presale">Trusted Sale</span>
      ) : null}
      <span>TT {person.tokenNumber}</span>
      {stage.kind === "live" && (
        <span>· {money(stage.trustedWith)} trusted with them</span>
      )}
    </>
  );
}

function ReceivedRow({
  invite,
  stage,
  now,
  disabled,
  onAccept,
}: {
  invite: Received;
  stage: TokenStage;
  now: number;
  disabled: boolean;
  onAccept: () => void;
}) {
  const { from } = invite;
  return (
    <div className="cl-row">
      <Avatar handle={from.xHandle} url={from.avatarUrl} size="cl" />
      <div className="cl-id">
        <div className="cl-top">
          <HandleLink handle={from.xHandle} />
        </div>
        <div className="cl-sub">
          <TokenLine person={from} stage={stage} />
        </div>
      </div>
      <div className="cl-status">
        <span>Wants to connect</span>
        <small>{agoLabel(invite.at, now)}</small>
      </div>
      <div className="cl-acts">
        <button
          type="button"
          className="btn primary"
          disabled={disabled}
          onClick={onAccept}
        >
          Accept
        </button>
      </div>
    </div>
  );
}

function SentRow({ invite, now }: { invite: Sent; now: number }) {
  const { to } = invite;
  return (
    <div className="cl-row">
      <Avatar handle={to.xHandle} url={to.avatarUrl} size="cl" />
      <div className="cl-id">
        <div className="cl-top">
          <span className="cl-handle">{to.name ?? `@${to.xHandle}`}</span>
        </div>
        <div className="cl-sub">
          <HandleLink handle={to.xHandle} />
        </div>
      </div>
      <div className="cl-status">
        <span>Waiting for them to accept</span>
        <small>Sent {agoLabel(invite.at, now)}</small>
      </div>
      <div className="cl-acts" />
    </div>
  );
}

/** An amount on a connection's row: "$0" where there is none, "…" while it isn't read. */
function HoldFigure({
  label,
  lamports,
  solUsd,
}: {
  label: string;
  lamports: bigint | null | undefined;
  solUsd: number | null;
}) {
  const zero = lamports === 0n || lamports === undefined;
  return (
    <div>
      <small>{label}</small>
      <b className={`num${zero ? " zero" : ""}`}>
        {lamports === null
          ? "…"
          : zero
            ? solUsd === null
              ? "0 SOL"
              : "$0"
            : balanceLabel(lamports, solUsd)}
      </b>
    </div>
  );
}

/**
 * A connection, as the user's design has it (2026-11-14): the picture
 * (the token's, with its red circle once pulled, or its green one while
 * they are closing their trusted sale soon), the Bench handle with where
 * the token stands (Live or Trusted Sale) and its number, the X handle
 * under it; when they connected; what the viewer holds of their token and
 * what they hold of the viewer's; and the way to their token.
 */
function ConnectedRow({
  connection,
  stage,
  pulls,
  now,
  youHold,
  theyHold,
  solUsd,
}: {
  connection: Connected;
  stage: TokenStage;
  /** How often their token's owner has pulled; 0 for a token that isn't live. */
  pulls: number;
  /** Unix seconds, by the server's clock. */
  now: number;
  /** In lamports; null while not read, undefined where nothing is held. */
  youHold: bigint | null | undefined;
  theyHold: bigint | null | undefined;
  solUsd: number | null;
}) {
  const { person } = connection;
  const action = rowAction(person.tokenNumber, stage);
  return (
    <div className="cl-row cl-conn">
      <TokenAvatar
        owner={{ ...person, relation: "connection" }}
        pulls={pulls}
        size="cl"
        closingSoon={closingSoonShown(connection.closingSoonUntil, stage, now)}
      />
      <div className="cl-id">
        <div className="cl-top">
          <span className="cl-name">
            @{person.benchHandle ?? person.xHandle}
          </span>
          {stage.kind === "live" ? (
            <span className="pill live">Live</span>
          ) : stage.kind === "sale" ? (
            <span className="pill presale">Trusted Sale</span>
          ) : null}
          <span className="cl-tt num">TT {person.tokenNumber}</span>
        </div>
        <div className="cl-sub">
          <span>@{person.xHandle}</span>
          <XLink handle={person.xHandle} />
        </div>
      </div>
      <div className="cl-status cl-when">
        <span>Connected</span>
        <small>{agoLabel(connection.at, now)}</small>
      </div>
      <div className="cl-hold">
        <HoldFigure label="You hold" lamports={youHold} solUsd={solUsd} />
        <HoldFigure label="They hold" lamports={theyHold} solUsd={solUsd} />
      </div>
      <div className="cl-acts">
        {action && (
          <Link
            className="btn cl-go"
            href={action.href}
            style={{ textDecoration: "none" }}
          >
            {action.label}
          </Link>
        )}
      </div>
    </div>
  );
}

/** What someone who isn't in the network yet sees in the page's place, and why. */
function NotInNetwork({ me }: { me: MePayload }) {
  return (
    <div className="colo">
      <div className="colo-hero">
        <Mark className="colo-mark" />
        <h1>The network is invite-only</h1>
        <p className="colo-lead">
          Someone who is already in the network has to invite you first: they
          invite your X handle, @{me.xHandle}. Their invitation opens this page
          for good, and you can then accept it and invite others.
        </p>
        <p className="colo-lead">
          Until then you can still trade every live token.
        </p>
        <Link
          className="btn primary"
          href="/trade"
          style={{ textDecoration: "none" }}
        >
          Go to Trade
        </Link>
      </div>
    </div>
  );
}

function InNetwork({ me, invite }: { me: MePayload; invite: string }) {
  const toast = useToast();
  // Asked for once the member has finished signing up: until then Bench
  // refuses, and the sign-up's pop-ups stand in front of this page.
  const { overview, error, loading, loadMore, refresh } = useConnections(
    me.terms && me.onboarded
  );
  const { market } = useMarketTokens();
  const live = useMemo<ReadonlyMap<number, MarketToken> | null>(
    () =>
      market
        ? new Map(market.tokens.map((token) => [token.number, token]))
        : null,
    [market]
  );
  // What the member holds of each connection's token, read by their own
  // browser, and what each connection holds of the member's: from the
  // member's list of holders once their token is live, from their sale's
  // deposits while it runs (app/lib/connections/holds.ts).
  const { positions, solUsd } = usePortfolio(me.wallet);
  const myToken = live?.get(me.tokenNumber) ?? null;
  const { holders: myHolders } = useMyHolders(myToken !== null, me.wallet);
  const { data: mySale } = useSWR(
    live && !myToken && me.network
      ? (["market", "participants", me.tokenNumber] as const)
      : null,
    ([, , number]) => fetchSaleParticipants(number),
    { refreshInterval: 30_000, revalidateOnFocus: true }
  );
  const youHold = useMemo(() => youHoldByNumber(positions), [positions]);
  const theyHold = useMemo(
    () =>
      live === null
        ? null
        : theyHoldByNumber({
            myToken,
            holders: myHolders?.holders ?? null,
            participants: mySale?.participants ?? null,
          }),
    [live, myToken, myHolders, mySale]
  );
  // The list's room never shrinks during a visit, so switching tabs doesn't
  // move the page (instead of a list as tall as the window, which left a
  // short one in blank room: decided 2026-11-14).
  const listRef = useRef<HTMLDivElement>(null);
  const [listRoom, setListRoom] = useState(0);
  useLayoutEffect(() => {
    const height = listRef.current?.offsetHeight ?? 0;
    if (height > listRoom) setListRoom(height);
  });

  // A link from a token's page names who to invite: the field starts with
  // them. Nothing is sent until the member presses Invite and confirms, and
  // nothing is searched for until the member types.
  const [query, setQuery] = useState(invite);
  const [typedByMember, setTypedByMember] = useState(false);
  const [suggestions, setSuggestions] = useState<XSuggestion[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [inviteTarget, setInviteTarget] = useState<ConnectConfirmTarget | null>(
    null
  );
  const [inviting, setInviting] = useState(false);
  const [accepting, setAccepting] = useState<Received | null>(null);
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [howOpen, setHowOpen] = useState(false);
  const [chosenTab, setChosenTab] = useState<ConnectionsTab | undefined>();
  if (overview && chosenTab === undefined)
    setChosenTab(defaultTab(overview.totals));

  const typed = query.trim().replace(/^@/, "");
  useEffect(() => {
    if (!typedByMember || typed.length < 2) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const found = await searchXAccounts(typed);
        if (active) setSuggestions(found);
      } catch {
        // No suggestions: the handle can still be typed whole.
        if (active) setSuggestions([]);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [typed, typedByMember]);

  /** Opens the pop-up. Nothing is sent until the member confirms there. */
  function askToInvite(event: FormEvent) {
    event.preventDefault();
    const refusal = inviteRefusal(query, me.xHandle);
    const handle = inviteHandleOf(query);
    if (refusal || handle === null) {
      toast(refusal ?? "Enter an X handle");
      return;
    }
    const picked = suggestions.find((account) => account.handle === handle);
    setInviteTarget({
      ...inviteConfirm(handle),
      handle,
      avatarUrl: picked?.avatarUrl ?? null,
    });
  }

  async function confirmInvite() {
    if (!inviteTarget || inviting) return;
    setInviting(true);
    try {
      const sent = await sendInvite(inviteTarget.handle);
      setQuery("");
      setSuggestions([]);
      setMenuOpen(false);
      setChosenTab("sent");
      await refresh();
      toast(`Invite sent to @${sent.handle}`);
    } catch (cause) {
      const refused = cause instanceof ConnectionsRequestError ? cause : null;
      toast(refused?.message ?? "The invite failed");
      if (refused?.code === "already_connected") setChosenTab("connected");
      else if (refused?.code === "already_invited") setChosenTab("sent");
      else if (refused?.code === "they_invited_you") setChosenTab("received");
    } finally {
      setInviteTarget(null);
      setInviting(false);
    }
  }

  async function confirmAccept() {
    if (!accepting || acceptBusy) return;
    const invite = accepting;
    setAcceptBusy(true);
    try {
      await acceptInvite(invite.requestId);
      setChosenTab("connected");
      await refresh();
      toast(
        `Connected with @${invite.from.xHandle}. Find them under Connections.`
      );
    } catch (cause) {
      toast(
        cause instanceof ConnectionsRequestError
          ? cause.message
          : "Could not accept"
      );
      // The invite may be gone: show the lists as they are now.
      await refresh();
    } finally {
      setAccepting(null);
      setAcceptBusy(false);
    }
  }

  const acceptTarget = useMemo<ConnectConfirmTarget | null>(
    () =>
      accepting && {
        ...acceptConfirm(accepting.from.xHandle, accepting.from.name),
        handle: accepting.from.xHandle,
        avatarUrl: accepting.from.avatarUrl,
      },
    [accepting]
  );

  const totals = overview?.totals ?? { received: 0, sent: 0, connected: 0 };
  const tab: ConnectionsTab = chosenTab ?? "received";
  const shown = overview ? overview[tab].length : 0;
  const remaining = rowsLeftToLoad(totals[tab], shown);
  const now = overview?.readAt ?? 0;
  const shownSuggestions = menuOpen && typed.length >= 2 ? suggestions : [];

  return (
    <div className="colo">
      <div className="colo-hero">
        <Mark className="colo-mark" />
        <h1>You are part of the network</h1>
        <p className="colo-lead">Invite people you trust with your money.</p>
        <form className="colo-invite" autoComplete="off" onSubmit={askToInvite}>
          <div className="colo-field" style={{ position: "relative" }}>
            <svg
              className="ico text-brand-text"
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="text"
              placeholder="X handle"
              aria-label="X handle"
              maxLength={50}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setTypedByMember(true);
                setMenuOpen(true);
              }}
              onBlur={() => window.setTimeout(() => setMenuOpen(false), 150)}
            />
            {shownSuggestions.length > 0 && (
              <div className="colo-sugg" role="listbox">
                {shownSuggestions.map((account) => (
                  <button
                    key={account.handle}
                    type="button"
                    role="option"
                    aria-selected={false}
                    onClick={() => {
                      setQuery(account.handle);
                      setMenuOpen(false);
                    }}
                  >
                    <Avatar
                      handle={account.handle}
                      url={account.avatarUrl}
                      size="sm"
                    />
                    <span>
                      <b>@{account.handle}</b>
                      <small>
                        {account.name}
                        {account.followers !== null
                          ? ` · ${Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(account.followers)} followers on X`
                          : ""}
                      </small>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            className="btn primary colo-go"
            type="submit"
            disabled={inviting}
          >
            <span>{inviting ? "Inviting…" : "Continue"}</span>
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          </button>
        </form>
        <button
          className="colo-how"
          type="button"
          onClick={() => setHowOpen(true)}
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5M12 8h.01" />
          </svg>
          How it works
        </button>
      </div>

      <div className="cx">
        <div className="cx-head tight">
          <h2>Your connections</h2>
          <span>
            {totals.connected} active, {totals.sent} invite
            {totals.sent === 1 ? "" : "s"}
          </span>
        </div>
        <nav className="subnav" role="tablist" aria-label="Connection groups">
          {CONNECTIONS_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={(event) => {
                setChosenTab(key);
                // If the tabs scrolled off the top, bring them back so the
                // new tab starts in view.
                const tablist = event.currentTarget.parentElement;
                if (tablist && tablist.getBoundingClientRect().top < 0)
                  tablist.scrollIntoView({
                    block: "start",
                    behavior: "smooth",
                  });
              }}
            >
              {label}
              {totals[key] > 0 && <span className="count">{totals[key]}</span>}
            </button>
          ))}
        </nav>
        <div
          className="cx-list"
          ref={listRef}
          style={{ minHeight: listRoom || undefined }}
        >
          {!overview ? (
            <div className="empty">
              {error ? "Could not load your connections." : "Loading…"}
            </div>
          ) : shown === 0 ? (
            <div className="empty">{CONNECTIONS_EMPTY[tab]}</div>
          ) : tab === "received" ? (
            overview.received.map((invite) => (
              <ReceivedRow
                key={invite.requestId}
                invite={invite}
                stage={stageOf(invite.from.tokenNumber, live, false)}
                now={now}
                disabled={acceptBusy}
                onAccept={() => setAccepting(invite)}
              />
            ))
          ) : tab === "sent" ? (
            overview.sent.map((invite) => (
              <SentRow key={invite.requestId} invite={invite} now={now} />
            ))
          ) : (
            overview.connected.map((connection) => (
              <ConnectedRow
                key={connection.person.tokenNumber}
                connection={connection}
                stage={stageOf(connection.person.tokenNumber, live, true)}
                pulls={live?.get(connection.person.tokenNumber)?.pulls ?? 0}
                now={now}
                youHold={
                  youHold === null
                    ? null
                    : youHold.get(connection.person.tokenNumber)
                }
                theyHold={
                  theyHold === null
                    ? null
                    : theyHold.get(connection.person.tokenNumber)
                }
                solUsd={solUsd}
              />
            ))
          )}
          {overview && remaining > 0 && (
            <div className="cx-more">
              <button
                type="button"
                className="btn"
                disabled={loading}
                onClick={() => loadMore(tab)}
              >
                {loading ? "Loading…" : `Load more (${remaining})`}
              </button>
            </div>
          )}
          {overview &&
            remaining === 0 &&
            shown > 0 &&
            listIsCut(totals[tab]) && (
              <div className="empty">
                The {CONNECTIONS_MOST_ROWS.toLocaleString("en-US")} newest of{" "}
                {totals[tab].toLocaleString("en-US")} are shown.
              </div>
            )}
        </div>
      </div>

      <ConnectConfirmDialog
        target={acceptTarget}
        myHandle={me.xHandle}
        myAvatar={me.avatarUrl}
        busy={acceptBusy}
        onCancel={() => setAccepting(null)}
        onConfirm={() => void confirmAccept()}
      />
      <ConnectConfirmDialog
        target={inviteTarget}
        myHandle={me.xHandle}
        myAvatar={me.avatarUrl}
        busy={inviting}
        onCancel={() => setInviteTarget(null)}
        onConfirm={() => void confirmInvite()}
      />
      <HowItWorksDialog open={howOpen} onOpenChange={setHowOpen} />
    </div>
  );
}

/**
 * The Connections page of a signed-in member (docs/README__Bench.md,
 * Connections): invite by X handle, the invites received and sent, and the
 * connections. Someone who isn't in the network yet reads why the page is
 * closed to them. Whether they may is checked by the server on every
 * request: this only decides what to show.
 */
export function ConnectionsView({
  me,
  invite = "",
}: {
  me: MePayload;
  /** An X handle the invite field starts with; "" for none. */
  invite?: string;
}) {
  return me.network ? (
    <InNetwork me={me} invite={invite} />
  ) : (
    <NotInNetwork me={me} />
  );
}
