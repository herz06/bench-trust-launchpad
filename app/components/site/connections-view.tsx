"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  acceptInvite,
  ConnectionsRequestError,
  findXAccount,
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
import {
  createSuggestionsKeeper,
  exactKey,
  searchKey,
  stillFits,
  withExactFirst,
} from "@/app/lib/connections/suggestions";
import type {
  ConnectionsOverviewPayload,
  XSuggestion,
} from "@/app/lib/connections/types";
import { useInvitesSeen } from "@/app/lib/hooks/use-badges";
import { useConnections } from "@/app/lib/hooks/use-connections";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import type { MarketToken } from "@/app/lib/market/types";
import { youHoldByNumber } from "@/app/lib/connections/holds";
import { closingSoonShown } from "@/app/lib/closing-soon/screen";
import { usePortfolio } from "@/app/lib/hooks/use-portfolio";
import { agoLabel, balanceLabel } from "@/app/lib/money";
import type { MePayload } from "@/app/lib/session/types";
import { Avatar, useToast, XLink } from "./bench-ui";
import {
  ConnectConfirmDialog,
  type ConnectConfirmTarget,
} from "./connect-confirm-dialog";
import { Mark } from "./shared";
import { TokenAvatar } from "./token-avatar";

/** How long after the last keystroke the suggestions are asked for (350 ms until 2026-12-09). */
const SEARCH_DEBOUNCE_MS = 250;

/** This page's searches' answers (suggestions.ts): typing back to an earlier text shows its answer at once. */
const keptSuggestions = createSuggestionsKeeper();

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

/**
 * An invite received: who sent it, as a sent invite shows whom it went to,
 * and nothing of their token (decided 2026-11-27: not its number, where it
 * stands, what it is trusted with or whether it was pulled). That shows
 * once the two are connected.
 */
function ReceivedRow({
  invite,
  now,
  disabled,
  onAccept,
}: {
  invite: Received;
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
          <span className="cl-handle">{from.name ?? `@${from.xHandle}`}</span>
        </div>
        <div className="cl-sub">
          <HandleLink handle={from.xHandle} />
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
 * under it; when they connected; what the viewer holds of their token; and
 * the way to their token. What they hold of the viewer's ("They hold")
 * left the row on 2026-11-30 (UI round 10).
 */
function ConnectedRow({
  connection,
  stage,
  pulls,
  now,
  youHold,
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

/**
 * Someone who isn't in the network yet has no Connections page: they go on
 * to Trade (the user, 2026-11-30, UI round 10: "when somebody logs in who
 * doesnt have an invite, they should land on the trade page directly"). The
 * home page's server sends them there before anything is drawn
 * (app/(site)/page.tsx); this is for a page whose member came only once it
 * ran here.
 */
function ToTrade() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/trade");
  }, [router]);
  return null;
}

function InNetwork({ me, invite }: { me: MePayload; invite: string }) {
  const toast = useToast();
  // Asked for once the member has finished signing up: until then Bench
  // refuses, and the sign-up's pop-ups stand in front of this page.
  const { overview, error, loading, loadMore, refresh } = useConnections(
    me.terms && me.onboarded
  );
  // The invitations on this page are seen: the header's number for them
  // clears (app/lib/badges/seen.ts).
  useInvitesSeen(me.tokenNumber, overview?.received ?? null);
  const { market } = useMarketTokens();
  const live = useMemo<ReadonlyMap<number, MarketToken> | null>(
    () =>
      market
        ? new Map(market.tokens.map((token) => [token.number, token]))
        : null,
    [market]
  );
  // What the member holds of each connection's token, read by their own
  // browser (app/lib/connections/holds.ts).
  const { positions, solUsd } = usePortfolio(me.wallet);
  const youHold = useMemo(() => youHoldByNumber(positions), [positions]);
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
  // The last answer that came, and what it was asked for: shown while it
  // is the answer to what is typed, and in part while the next is asked.
  const [answered, setAnswered] = useState<{
    key: string;
    accounts: XSuggestion[];
  } | null>(null);
  // The account that holds what was typed as a handle, and what was typed:
  // first in the list as soon as it comes, before the search's answer.
  const [exact, setExact] = useState<{
    key: string;
    account: XSuggestion | null;
  } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [inviteTarget, setInviteTarget] = useState<ConnectConfirmTarget | null>(
    null
  );
  const [inviting, setInviting] = useState(false);
  const [accepting, setAccepting] = useState<Received | null>(null);
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [chosenTab, setChosenTab] = useState<ConnectionsTab | undefined>();
  if (overview && chosenTab === undefined)
    setChosenTab(defaultTab(overview.totals));

  const typed = query.trim().replace(/^@/, "");
  useEffect(() => {
    if (!typedByMember || typed.length < 2) return;
    const key = searchKey(typed);
    // What is typed as a handle: the account that holds it is asked for
    // beside the search, a lookup of one profile against a page of them.
    const handle = inviteHandleOf(typed);
    // Answers this page has already had are shown at once.
    const kept = keptSuggestions.get(key);
    const keptExact =
      handle === null ? null : keptSuggestions.get(exactKey(handle));
    let active = true;
    const timer = window.setTimeout(
      () => {
        if (handle !== null) {
          if (keptExact) setExact({ key, account: keptExact[0] ?? null });
          else
            findXAccount(handle).then(
              (account) => {
                keptSuggestions.keep(
                  exactKey(handle),
                  account ? [account] : []
                );
                if (active) setExact({ key, account });
              },
              // Nothing first then: the search's answer still comes.
              () => {}
            );
        }
        if (kept) {
          setAnswered({ key, accounts: kept });
          return;
        }
        searchXAccounts(typed).then(
          (found) => {
            // Kept even if the member has typed on: they may take it back.
            keptSuggestions.keep(key, found);
            if (active) setAnswered({ key, accounts: found });
          },
          // No suggestions: the handle can still be typed whole.
          () => {
            if (active) setAnswered({ key, accounts: [] });
          }
        );
      },
      kept && (handle === null || keptExact) ? 0 : SEARCH_DEBOUNCE_MS
    );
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
    const picked = [exact?.account, ...(answered?.accounts ?? [])].find(
      (account) => account?.handle === handle
    );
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
      setAnswered(null);
      setExact(null);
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
  // The list, while the member types: first the account that holds what
  // is typed as a handle, once its lookup has come; then the search's
  // answer, or until it comes the accounts of the last answer that still
  // fit, above a row that says the search is on its way (the user,
  // 2026-12-09: "It could also show the suggestion field as loading, rn
  // there is nothing", and "it should show accounts faster").
  const key = searchKey(typed);
  const asking = menuOpen && typedByMember && typed.length >= 2;
  const answer = answered?.key === key ? answered.accounts : null;
  const shownSuggestions = asking
    ? withExactFirst(
        exact?.key === key ? exact.account : null,
        answer ??
          answered?.accounts.filter((account) => stillFits(account, key)) ??
          []
      )
    : [];
  const searching = asking && answer === null;

  return (
    <div className="colo">
      <div className="colo-hero">
        <Mark className="colo-mark" />
        <h1>You are part of the network</h1>
        <p className="colo-lead">
          Enter X handles below to connect with others.
        </p>
        <form className="colo-invite" autoComplete="off" onSubmit={askToInvite}>
          <div
            className="colo-field"
            style={{ position: "relative" }}
            // The list closes when the focus leaves the field and its list,
            // not on a timer after the field's blur: a click held down longer
            // than the timer lost its pick, and the field kept what was typed.
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget))
                setMenuOpen(false);
            }}
          >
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
              ref={inputRef}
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
            />
            {(shownSuggestions.length > 0 || searching) && (
              <div
                className="colo-sugg"
                // Keeps the field focused, so the list stays open for the click.
                onMouseDown={(event) => event.preventDefault()}
              >
                {shownSuggestions.length > 0 && (
                  <div role="listbox" aria-label="X accounts">
                    {shownSuggestions.map((account) => (
                      <button
                        key={account.handle}
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={() => {
                          setQuery(account.handle);
                          // The pick is the handle: nothing more to search for
                          // until the member types again.
                          setTypedByMember(false);
                          setMenuOpen(false);
                          inputRef.current?.focus();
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
                {searching && (
                  <p className="colo-sugg-wait" role="status">
                    <span className="ldr" aria-hidden="true" />
                    Searching X accounts…
                  </p>
                )}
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
        {/* "How it works" stood here until 2026-12-06: it opens from the header now (how-it-works-button.tsx), and the band keeps the room it took (bench.css: .colo-hero). */}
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
    </div>
  );
}

/**
 * The Connections page of a signed-in member (docs/README__Bench.md,
 * Connections): invite by X handle, the invites received and sent, and the
 * connections. Someone who isn't in the network yet goes on to Trade. Whether they may is checked by the server on every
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
  return me.network ? <InNetwork me={me} invite={invite} /> : <ToTrade />;
}
