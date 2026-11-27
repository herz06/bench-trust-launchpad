"use client";

/*
 * Small clickable copies of Bench's pages for the Docs page, one under each
 * "How it works" section (UI round 6, 2026-11-23; the user: "add
 * interactive clicking dummies in the how it works pages, scaled down by a
 * lot. they dont need to do anything, just be a bit reactive"): the header
 * with signing in and Deposit, Connections, Trade, a token's page, the
 * Leaderboard and the profile.
 *
 * Each is its page's own markup and classes, laid out at a desktop width
 * and shrunk (bench.css: "Docs: How it works previews"). Tabs, filters and
 * fields work and buttons answer, but everything in them is made up and
 * nothing leaves them: plain React state, none of the site's data hooks, no
 * links, nothing stored, nothing that opens outside the frame. The viewer
 * is a made-up member, @mira (TT 52, still in its trusted sale), and the
 * figures agree from one preview to the next. Every whole address carries a
 * 0, which no Solana address has, so none of them can be sent to.
 */

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { KnownPerson, Relation } from "@/app/lib/identity/types";
import { AnonAvatar, Avatar, BackIcon, Spark, XLogoIcon } from "../bench-ui";
import { LogoImage, Mark } from "../shared";
import { TokenAvatar } from "../token-avatar";

/* ---------- Shared ---------- */

/** One SOL in dollars, in every preview. */
const SOL_USD = 200;
/** Every token's supply, in tokens (app/lib/launch-template.ts: TOTAL_SUPPLY). */
const SUPPLY = 21_000_000;

/** Dollars to the cent, as the header, the trade box and the Leaderboard write them: "$1,240.00". */
function dollars(value: number): string {
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Dollars as the Trade page's figures write them (app/lib/money.ts: formatUsd): "$41.2K", "$8,706". */
function usd(value: number): string {
  if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e4) return `$${(value / 1e3).toFixed(1)}K`;
  if (value >= 100) return `$${Math.round(value).toLocaleString("en-US")}`;
  return `$${value.toFixed(2)}`;
}

/** A change in percent (formatPct): "+4.2%", "−3.1%" with a real minus, "0.0%". */
function pct(value: number): string {
  const tenths = Math.round(value * 10);
  if (tenths === 0) return "0.0%";
  return `${tenths > 0 ? "+" : "−"}${(Math.abs(tenths) / 10).toFixed(1)}%`;
}

/** Dollars as SOL, to three decimals, cut (formatSol): "0.25 SOL". */
function sol(value: number): string {
  return `${Math.floor((value * 1000) / SOL_USD + 1e-6) / 1000} SOL`;
}

/** Whole tokens, as the tables write them: "25,103". */
function tokensLabel(tokens: number): string {
  return Math.floor(tokens).toLocaleString("en-US");
}

/** Tokens to the hundredth, cut, as the trade box's estimate writes them: "25,103.21". */
function tokensFine(tokens: number): string {
  return (Math.floor(tokens * 100) / 100).toLocaleString("en-US", {
    maximumFractionDigits: 2,
  });
}

/** A share of the supply, cut to the hundredth of a percent (supplyShareLabel): "6.74%". */
function shareLabel(tokens: number): string {
  const hundredths = Math.floor((tokens * 10_000) / SUPPLY);
  if (hundredths === 0) return tokens > 0 ? "<0.01%" : "0%";
  return `${(hundredths / 100).toFixed(2)}%`;
}

/** A made-up member as the pages' lists of people hold one: no name and no picture, so the initials stand in. */
function person(
  tokenNumber: number,
  handle: string,
  relation: Relation
): KnownPerson {
  return {
    tokenNumber,
    xHandle: handle,
    benchHandle: handle,
    name: null,
    avatarUrl: null,
    relation,
  };
}

/** The viewer, and the people they may see. */
const MIRA = person(52, "mira", "self");
const LENA = person(12, "lena", "connection");
const THEO = person(18, "theo", "pulled");
const JUNO = person(33, "juno", "connection");
const OMAR = person(7, "omar", "published");
const NOOR = person(31, "noor", "published");
const INES = person(9, "ines", "published");
/**
 * Kai invited the viewer. His invite shows only who he is (8.2): the viewer
 * sees whose token TT 41 is only once they are connected, so everywhere else
 * TT 41 is anonymous (decided 2026-11-27).
 */
const KAI = person(41, "kai", "connection");

/** The viewer's wallet and token (made up, with 0s in them), balance and portfolio in dollars. */
const MY_WALLET = "4hX0nT8wQm2Rb0sLp7Vd0cJk9Ye3Fa0gHu6Nz1Tr0Wqx";
const MY_TOKEN_MINT = "Mt0kP3rV8bQ0xN5wL2cH0jY7sD4fG0aZ9eK1uR6t0Bn";
const MY_BALANCE = 1240;
const MY_PORTFOLIO = 3180;

/** "TT 12 (@lena)" where the viewer may see who is behind it, "TT 23" otherwise (people/join.ts: tokenLabel). */
function tokenName(number: number, owner?: KnownPerson | null): string {
  return owner ? `TT ${number} (@${owner.xHandle})` : `TT ${number}`;
}

/**
 * A preview: a figure as wide as the text column, with a stage in it that
 * lays the page out at a desktop width and is shrunk (bench.css:
 * .dp-stage), and a caption that says what to try. `view` is the page's
 * own class, which its rules are scoped by.
 */
function Frame({
  label,
  caption,
  view,
  children,
}: {
  label: string;
  caption: string;
  view: string;
  children: ReactNode;
}) {
  return (
    <figure className="dp" aria-label={label}>
      <div className="dp-frame">
        <div className={`dp-stage ${view}`}>{children}</div>
      </div>
      <figcaption className="dp-cap">{caption}</figcaption>
    </figure>
  );
}

/** The X beside a name: on the site a link to their X account, here only the mark. */
function XMark() {
  return (
    <span className="xlink" aria-hidden="true">
      <XLogoIcon size={12} />
    </span>
  );
}

/** One figure of a row of four (.stats). */
function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="stat">
      <small>{label}</small>
      <b className="num">{value}</b>
    </div>
  );
}

/* ---------- 8.1 Signing up and deposits: the header ---------- */

const HEADER_TABS = [
  ["connect", "Connections"],
  ["trade", "Trade"],
  ["leaderboard", "Leaderboard"],
] as const;
type HeaderTab = (typeof HEADER_TABS)[number][0];

/** The light/dark switch's icons (theme-switch.tsx): a moon in light mode, a sun in dark mode. */
function ThemeIcons() {
  return (
    <>
      <svg
        className="theme-ic theme-ic-moon"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
      </svg>
      <svg
        className="theme-ic theme-ic-sun"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2m-7.07-17.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
      </svg>
    </>
  );
}

/** The account menu's arrow at the end of a row. */
function MenuArrow() {
  return (
    <svg className="pmenu-end" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 3.5 10.5 8 6 12.5" />
    </svg>
  );
}

/**
 * The account menu (profile-menu.tsx), opened in the preview: its rows close
 * it, and "Sign out" goes back to the signed-out header.
 */
function AccountMenu({
  onClose,
  onSignOut,
}: {
  onClose: () => void;
  onSignOut: () => void;
}) {
  return (
    <div
      className="dp-menu"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <button type="button" className="pmenu-row" onClick={onClose}>
        <svg className="pmenu-start" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="5.5" r="2.75" />
          <path d="M2.75 13.5c.6-2.4 2.7-4 5.25-4s4.65 1.6 5.25 4" />
        </svg>
        <b>Profile</b>
        <MenuArrow />
      </button>
      <button type="button" className="pmenu-row" onClick={onClose}>
        <svg className="pmenu-start" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="4" width="12" height="9.5" rx="2" />
          <path d="M4.5 4V3.5A1.5 1.5 0 0 1 6 2h5.5M10.5 8.75h1" />
        </svg>
        <b>Wallet</b>
        <span className="mono pmenu-addr">
          {`${MY_WALLET.slice(0, 6)}…${MY_WALLET.slice(-6)}`}
        </span>
        <svg className="pmenu-end" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M3 10.5V4a1.5 1.5 0 0 1 1.5-1.5H11" />
        </svg>
      </button>
      <button type="button" className="pmenu-row" onClick={onClose}>
        <svg className="pmenu-start" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 10.5v-8M4.5 6 8 2.5 11.5 6M2.5 13.5h11" />
        </svg>
        <span>Withdraw</span>
      </button>
      <button type="button" className="pmenu-row" onClick={onClose}>
        <svg className="pmenu-start" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6.81 3.25L6.93 1.59A6.5 6.5 0 0 1 9.07 1.59L9.19 3.25A4.9 4.9 0 0 1 10.52 3.8L11.77 2.71A6.5 6.5 0 0 1 13.29 4.23L12.2 5.48A4.9 4.9 0 0 1 12.75 6.81L14.41 6.93A6.5 6.5 0 0 1 14.41 9.07L12.75 9.19A4.9 4.9 0 0 1 12.2 10.52L13.29 11.77A6.5 6.5 0 0 1 11.77 13.29L10.52 12.2A4.9 4.9 0 0 1 9.19 12.75L9.07 14.41A6.5 6.5 0 0 1 6.93 14.41L6.81 12.75A4.9 4.9 0 0 1 5.48 12.2L4.23 13.29A6.5 6.5 0 0 1 2.71 11.77L3.8 10.52A4.9 4.9 0 0 1 3.25 9.19L1.59 9.07A6.5 6.5 0 0 1 1.59 6.93L3.25 6.81A4.9 4.9 0 0 1 3.8 5.48L2.71 4.23A6.5 6.5 0 0 1 4.23 2.71L5.48 3.8A4.9 4.9 0 0 1 6.81 3.25Z" />
          <circle cx="8" cy="8" r="2" />
        </svg>
        <b>Settings</b>
        <MenuArrow />
      </button>
      <button type="button" className="pmenu-row" onClick={onClose}>
        <svg className="pmenu-start" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 1.75h5.25L12 4.5v9.75H4Z" />
          <path d="M9.25 1.75V4.5H12M6.25 8.25h3.5M6.25 10.75h3.5" />
        </svg>
        <b>Docs</b>
        <svg className="pmenu-end" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6.5 3.5h6v6M12.5 3.5 4.5 11.5" />
        </svg>
      </button>
      <button type="button" className="pmenu-row" onClick={onSignOut}>
        <span>Sign out</span>
      </button>
    </div>
  );
}

/**
 * The deposit dialog (deposit-dialog.tsx) as a card in the preview: the
 * wallet's address, a grey square where the QR code stands, and what may be
 * sent to it. Focus moves into it, as into a dialog; Escape, the X and a
 * press beside it close it.
 */
function DepositCard({ onClose }: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      className="dp-card"
      role="dialog"
      aria-label="Deposit SOL"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div className="dp-card-t">Deposit SOL</div>
      <div className="dp-card-d">
        Send SOL on Solana to this wallet address.
      </div>
      <div className="dp-qr" aria-hidden="true" />
      <div className="dp-addr mono">{MY_WALLET}</div>
      <div className="dp-card-n">Only send SOL on Solana</div>
      <button
        ref={closeRef}
        type="button"
        className="dp-x"
        aria-label="Close"
        onClick={onClose}
      >
        <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
          <path
            d="m5 5 10 10M15 5 5 15"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
        </svg>
      </button>
    </div>
  );
}

/**
 * 8.1 Signing up and deposits: the header (app-shell.tsx), signed out until
 * "Sign in with X" is pressed, then with the light/dark switch, Deposit,
 * the balance, the portfolio and the account menu; the Connections band
 * under it. Deposit opens the address in a card; the switch only turns its
 * own icon, as the page's theme stays the reader's.
 */
export function SignUpPreview() {
  const [signedIn, setSignedIn] = useState(false);
  const [tab, setTab] = useState<HeaderTab>("connect");
  const [switched, setSwitched] = useState(false);
  const [depositOpen, setDepositOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const depositRef = useRef<HTMLButtonElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);

  function closeDeposit() {
    setDepositOpen(false);
    depositRef.current?.focus({ preventScroll: true });
  }
  function closeMenu() {
    setMenuOpen(false);
    pillRef.current?.focus({ preventScroll: true });
  }

  return (
    <Frame
      label="Preview of the header: signing in and depositing"
      caption="Preview: sign in with X and your passkey, then press Deposit"
      view="v-connect dp-signup"
    >
      <div className="dp-top">
        <span className="dp-logo">
          <LogoImage />
        </span>
        <div className="dp-tabs">
          {HEADER_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="dp-tab"
              aria-current={tab === key ? "page" : undefined}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="dp-right">
          <button
            type="button"
            className={`btn dp-round${switched ? " dp-flip" : ""}`}
            aria-label="Dark mode"
            aria-pressed={switched}
            title="Dark mode"
            onClick={() => setSwitched(!switched)}
          >
            <ThemeIcons />
          </button>
          {signedIn ? (
            <>
              <button
                ref={depositRef}
                type="button"
                className="btn sm dp-dep"
                aria-label="Deposit"
                aria-expanded={depositOpen}
                onClick={() => {
                  setMenuOpen(false);
                  setDepositOpen(true);
                }}
              >
                <span>Deposit</span>
                <svg
                  viewBox="0 0 24 24"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
              <span className="dp-bal">
                <small>Balance</small>
                <b className="num">{dollars(MY_BALANCE)}</b>
              </span>
              <span className="dp-bal">
                <small>Portfolio</small>
                <b className="num">{dollars(MY_PORTFOLIO)}</b>
              </span>
              <button
                ref={pillRef}
                type="button"
                className="dp-pill"
                aria-label="Open account menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(!menuOpen)}
              >
                <Avatar handle="@mira" url={null} size="sm" />
                <span className="mono">@mira</span>
              </button>
              {menuOpen && (
                <>
                  <div
                    className="dp-veil-clear"
                    onClick={() => setMenuOpen(false)}
                  />
                  <AccountMenu
                    onClose={closeMenu}
                    onSignOut={() => {
                      setMenuOpen(false);
                      setSignedIn(false);
                    }}
                  />
                </>
              )}
              {depositOpen && (
                <>
                  <div className="dp-veil" onClick={closeDeposit} />
                  <DepositCard onClose={closeDeposit} />
                </>
              )}
            </>
          ) : (
            <button
              type="button"
              className="btn primary"
              onClick={() => setSignedIn(true)}
            >
              <XLogoIcon />
              <span>Sign in with X</span>
            </button>
          )}
        </div>
      </div>
      <div className="colo-hero">
        <Mark className="colo-mark" />
        {signedIn ? (
          <>
            <div className="dp-h dp-hero">You are part of the network</div>
            <div className="colo-lead">
              Invite people you trust with your money.
            </div>
          </>
        ) : (
          <>
            <div className="dp-h dp-hero">
              An invite-only network backed by trust
            </div>
            <div className="colo-lead">
              Sign in with X and your passkey to see your connections and
              invite people. People find you by your X handle.
            </div>
            <div className="si-hero">
              <button
                type="button"
                className="btn primary xl"
                onClick={() => setSignedIn(true)}
              >
                <XLogoIcon />
                Sign in with X
              </button>
            </div>
          </>
        )}
      </div>
    </Frame>
  );
}

/* ---------- 8.2 Connecting with others ---------- */

type Stage = "live" | "sale";
type Invitation = {
  who: KnownPerson;
  /** Where their token stands: the invite doesn't show it, the connection it becomes does. */
  stage: Stage;
  at: string;
};
type Connection = {
  who: KnownPerson;
  stage: Stage;
  /** How often they have pulled their token's liquidity: the red circle. */
  pulls: number;
  at: string;
  /** In dollars: what the viewer holds of their token, and they of the viewer's. */
  youHold: number;
  theyHold: number;
};

const INVITATIONS: Invitation[] = [
  { who: INES, stage: "live", at: "2h ago" },
  { who: KAI, stage: "sale", at: "1d ago" },
];
const CONNECTIONS: Connection[] = [
  {
    who: LENA,
    stage: "live",
    pulls: 0,
    at: "3d ago",
    youHold: 2780,
    theyHold: 150,
  },
  {
    who: THEO,
    stage: "live",
    pulls: 1,
    at: "5d ago",
    youHold: 0,
    theyHold: 0,
  },
  {
    who: JUNO,
    stage: "sale",
    pulls: 0,
    at: "9d ago",
    youHold: 400,
    theyHold: 0,
  },
];

/** The tabs and their empty lists, as connections/screen.ts names them. */
const CONNECTION_TABS = [
  ["received", "Invites received"],
  ["sent", "Invites sent"],
  ["connected", "Connections"],
] as const;
type ConnectionsTab = (typeof CONNECTION_TABS)[number][0];
const CONNECTIONS_EMPTY: Record<ConnectionsTab, string> = {
  received:
    "No open invitations. When someone wants to connect with you, it shows up here.",
  sent: "No open invites. Invite someone above and it shows up here until they accept.",
  connected: "No connections yet. Accept an invitation or invite someone.",
};
/** A row's height with its line: every list keeps the room of the longest one so far. */
const CONNECTION_ROW = 81;
/** The invites sent that the list keeps, the newest first. */
const MOST_SENT = 4;

/** What was typed as X writes a handle ("@Lena " → "lena"); "" for what can't be one. */
function handleOf(typed: string): string {
  const handle = typed.trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : "";
}

function StagePill({ stage }: { stage: Stage }) {
  return stage === "live" ? (
    <span className="pill live">Live</span>
  ) : (
    <span className="pill presale">Trusted Sale</span>
  );
}

/** An amount on a connection's row: "$0" where there is none. */
function Hold({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <small>{label}</small>
      <b className={`num${value === 0 ? " zero" : ""}`}>
        {value === 0 ? "$0" : dollars(value)}
      </b>
    </div>
  );
}

/**
 * 8.2 Connecting with others: the Connections page (connections-view.tsx).
 * The invite field takes a handle and offers it back as a made-up X account;
 * Continue adds it to the invites sent; Accept moves an invitation to the
 * connections; the three tabs switch the lists.
 */
export function ConnectionsPreview() {
  const [query, setQuery] = useState("");
  const [suggesting, setSuggesting] = useState(false);
  const [tab, setTab] = useState<ConnectionsTab>("received");
  const [received, setReceived] = useState(INVITATIONS);
  const [sent, setSent] = useState([{ handle: "nia", at: "3d ago" }]);
  const [connected, setConnected] = useState(CONNECTIONS);
  const inputRef = useRef<HTMLInputElement>(null);
  const typed = handleOf(query);
  const counts = {
    received: received.length,
    sent: sent.length,
    connected: connected.length,
  };
  // As on the page, a list's room never shrinks: a shorter tab leaves room
  // below it instead of moving what comes after the preview.
  const room = Math.max(received.length, sent.length, connected.length);

  function invite(event: FormEvent) {
    event.preventDefault();
    if (!typed) {
      inputRef.current?.focus();
      return;
    }
    if (!sent.some((item) => item.handle === typed))
      setSent([{ handle: typed, at: "just now" }, ...sent].slice(0, MOST_SENT));
    setQuery("");
    setSuggesting(false);
    setTab("sent");
  }

  function accept(invitation: Invitation) {
    setReceived(received.filter((item) => item !== invitation));
    setConnected([
      {
        who: invitation.who,
        stage: invitation.stage,
        pulls: 0,
        at: "just now",
        youHold: 0,
        theyHold: 0,
      },
      ...connected,
    ]);
    setTab("connected");
  }

  return (
    <Frame
      label="Preview of the Connections page"
      caption="Preview: type a handle, accept an invite, switch the tabs"
      view="v-connect"
    >
      <div className="colo">
        <div className="colo-hero">
          <Mark className="colo-mark" />
          <div className="dp-h dp-hero">You are part of the network</div>
          <div className="colo-lead">
            Invite people you trust with your money.
          </div>
          <form className="colo-invite" autoComplete="off" onSubmit={invite}>
            <div
              className="colo-field"
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget))
                  setSuggesting(false);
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
                  setSuggesting(true);
                }}
              />
              {suggesting && typed && (
                <div className="colo-sugg" role="listbox" aria-label="X accounts">
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    // Keeps the field focused, so the list stays open for the click.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setQuery(typed);
                      setSuggesting(false);
                    }}
                  >
                    <Avatar handle={typed} url={null} size="sm" />
                    <span>
                      <b>@{typed}</b>
                      <small>
                        {typed.charAt(0).toUpperCase() + typed.slice(1)} · 1.2K
                        followers on X
                      </small>
                    </span>
                  </button>
                </div>
              )}
            </div>
            <button className="btn primary colo-go" type="submit">
              <span>Continue</span>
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
        </div>

        <div className="cx">
          <div className="cx-head tight">
            <div className="dp-h dp-h2">Your connections</div>
            <span>
              {connected.length} active, {sent.length} invite
              {sent.length === 1 ? "" : "s"}
            </span>
          </div>
          <div className="subnav" role="tablist" aria-label="Connection groups">
            {CONNECTION_TABS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
              >
                {label}
                {counts[key] > 0 && <span className="count">{counts[key]}</span>}
              </button>
            ))}
          </div>
          <div className="cx-list" style={{ minHeight: room * CONNECTION_ROW }}>
            {counts[tab] === 0 ? (
              <div className="empty">{CONNECTIONS_EMPTY[tab]}</div>
            ) : tab === "received" ? (
              received.map((invitation) => (
                <div className="cl-row" key={invitation.who.tokenNumber}>
                  <Avatar handle={invitation.who.xHandle} url={null} size="cl" />
                  {/* Who sent it, and nothing of their token (connections-view.tsx). */}
                  <div className="cl-id">
                    <div className="cl-top">
                      <span className="cl-handle">
                        {invitation.who.name ?? `@${invitation.who.xHandle}`}
                      </span>
                    </div>
                    <div className="cl-sub">
                      <span className="cl-handle">@{invitation.who.xHandle}</span>
                    </div>
                  </div>
                  <div className="cl-status">
                    <span>Wants to connect</span>
                    <small>{invitation.at}</small>
                  </div>
                  <div className="cl-acts">
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => accept(invitation)}
                    >
                      Accept
                    </button>
                  </div>
                </div>
              ))
            ) : tab === "sent" ? (
              sent.map((item) => (
                <div className="cl-row" key={item.handle}>
                  <Avatar handle={item.handle} url={null} size="cl" />
                  <div className="cl-id">
                    <div className="cl-top">
                      <span className="cl-handle">@{item.handle}</span>
                    </div>
                    <div className="cl-sub">
                      <span className="cl-handle">@{item.handle}</span>
                    </div>
                  </div>
                  <div className="cl-status">
                    <span>Waiting for them to accept</span>
                    <small>Sent {item.at}</small>
                  </div>
                  <div className="cl-acts" />
                </div>
              ))
            ) : (
              connected.map((connection) => (
                <div
                  className="cl-row cl-conn"
                  key={connection.who.tokenNumber}
                >
                  <TokenAvatar
                    owner={connection.who}
                    pulls={connection.pulls}
                    size="cl"
                  />
                  <div className="cl-id">
                    <div className="cl-top">
                      <span className="cl-name">@{connection.who.xHandle}</span>
                      <StagePill stage={connection.stage} />
                      <span className="cl-tt num">
                        TT {connection.who.tokenNumber}
                      </span>
                    </div>
                    <div className="cl-sub">
                      <span>@{connection.who.xHandle}</span>
                      <XMark />
                    </div>
                  </div>
                  <div className="cl-status cl-when">
                    <span>Connected</span>
                    <small>{connection.at}</small>
                  </div>
                  <div className="cl-hold">
                    <Hold label="You hold" value={connection.youHold} />
                    <Hold label="They hold" value={connection.theyHold} />
                  </div>
                  <div className="cl-acts">
                    <button type="button" className="btn cl-go">
                      {connection.stage === "live" ? "Trade" : "Deposit"}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </Frame>
  );
}

/* ---------- 8.3 Trade ---------- */

const TRADE_FILTERS = [
  ["trending", "Trending"],
  ["mcap", "Top market cap"],
  ["new", "New"],
  ["public", "Public profiles"],
  ["anon", "Anonymous"],
] as const;
type TradeFilter = (typeof TRADE_FILTERS)[number][0];

type TradeToken = {
  number: number;
  /** Who is behind it, where the viewer may see them. */
  owner: KnownPerson | null;
  /** The mint's ends, as the row shows them. */
  mint: string;
  /** How long it has been live, as the row says it, and in hours, for New. */
  age: string;
  hours: number;
  price: string;
  /** In percent, over 24 hours. */
  change: number;
  /** In dollars. */
  marketCap: number;
  trusted: number;
  volume: number;
  /** The last 7 days' prices, oldest first. */
  spark: number[];
  /** The owner's connections, and the viewer's own among them. */
  connections: number;
  mutual: KnownPerson[];
  pulls: number;
};

/** TT 12's last 7 days: on the Trade page, its own page and My Portfolio. */
const TT12_SPARK = [31, 33, 32, 36, 35, 38, 40, 41.2];

/**
 * The live tokens: a market cap of M SOL at $200 a SOL, the price M over the
 * supply, and what it is trusted with the SOL behind it, √(100 M) − 100
 * from a start at 100 SOL (docs/creator-withdrawal-model.md).
 */
const TOKENS: TradeToken[] = [
  {
    number: 12,
    owner: LENA,
    mint: "9xQe…T4kZ",
    age: "3d",
    hours: 72,
    price: "$0.00196",
    change: 4.2,
    marketCap: 41_200,
    trusted: 8706,
    volume: 9840,
    spark: TT12_SPARK,
    connections: 14,
    mutual: [THEO, JUNO],
    pulls: 0,
  },
  {
    number: 7,
    owner: OMAR,
    mint: "Fp3L…a8Vd",
    age: "9d",
    hours: 216,
    price: "$0.00611",
    change: 12.6,
    marketCap: 128_400,
    trusted: 30_676,
    volume: 31_200,
    spark: [96, 101, 99, 108, 112, 118, 121, 128.4],
    connections: 41,
    mutual: [LENA, THEO, JUNO],
    pulls: 0,
  },
  {
    number: 23,
    owner: null,
    mint: "Ds4W…n2Hc",
    age: "1d",
    hours: 24,
    price: "$0.00143",
    change: -3.1,
    marketCap: 30_000,
    trusted: 4494,
    volume: 2940,
    spark: [34, 33, 35, 32, 31, 31.5, 30.8, 30],
    connections: 6,
    mutual: [],
    pulls: 0,
  },
  {
    number: 31,
    owner: NOOR,
    mint: "Kc7R…y5Bm",
    age: "5d",
    hours: 120,
    price: "$0.00314",
    change: 1.8,
    marketCap: 66_000,
    trusted: 16_332,
    volume: 12_100,
    spark: [52, 55, 58, 57, 61, 63, 64.8, 66],
    connections: 22,
    mutual: [LENA],
    pulls: 0,
  },
  {
    number: 18,
    owner: THEO,
    mint: "Ht2M…s6Jf",
    age: "12d",
    hours: 288,
    price: "$0.000990",
    change: -8.4,
    marketCap: 20_800,
    trusted: 396,
    volume: 640,
    spark: [44, 46, 45, 47, 21, 21.5, 21.2, 20.8],
    connections: 3,
    mutual: [JUNO],
    pulls: 1,
  },
  {
    number: 44,
    owner: null,
    mint: "Ve8T…c1Qp",
    age: "2h",
    hours: 2,
    price: "$0.00119",
    change: 22.5,
    marketCap: 25_000,
    trusted: 2361,
    volume: 4310,
    spark: [20.4, 21.1, 23.2, 25],
    connections: 2,
    mutual: [],
    pulls: 0,
  },
  {
    number: 9,
    owner: INES,
    mint: "Lw5G…k7Ry",
    age: "7d",
    hours: 168,
    price: "$0.00248",
    change: 0,
    marketCap: 52_000,
    trusted: 12_250,
    volume: 7050,
    spark: [48, 50, 49, 51, 52, 51, 52.4, 52],
    connections: 9,
    mutual: [LENA],
    pulls: 0,
  },
];

/** The rows a filter and a search leave, in the filter's order (app/lib/market/trade-rows.ts). */
function tradeRows(filter: TradeFilter, search: string): TradeToken[] {
  const query = search.trim().toLowerCase();
  const number = /^(?:tt\s*)?([0-9]+)$/.exec(query);
  const text = query.replace(/^@/, "");
  return TOKENS.filter((token) =>
    filter === "public"
      ? token.owner?.relation === "published" ||
        token.owner?.relation === "pulled"
      : filter === "anon"
        ? token.owner === null
        : true
  )
    .filter((token) =>
      query === ""
        ? true
        : number
          ? token.number === Number(number[1])
          : token.owner !== null && token.owner.xHandle.includes(text)
    )
    .sort((a, b) =>
      filter === "new"
        ? a.hours - b.hours
        : filter === "trending"
          ? b.volume - a.volume
          : b.marketCap - a.marketCap
    );
}

/** The viewer's connections by picture, the others as plain dots, up to five, and the count (trade-view.tsx). */
function Backers({ token }: { token: TradeToken }) {
  const named = token.mutual.slice(0, 5);
  const dots = Math.max(0, Math.min(5, token.connections) - named.length);
  return (
    <div className="backers">
      <span className="bstack">
        {named.map((who) => (
          <span
            key={who.tokenNumber}
            className="bstack-i"
            title={tokenName(who.tokenNumber, who)}
          >
            <Avatar handle={`@${who.xHandle}`} url={null} size="xs" />
          </span>
        ))}
        {Array.from({ length: dots }, (_, index) => (
          <span key={`dot-${index}`} className="bstack-i">
            <span className="av xs anon" />
          </span>
        ))}
      </span>
      <span>
        <b className="num">{token.connections}</b> connection
        {token.connections === 1 ? "" : "s"}
      </span>
    </div>
  );
}

function TradeTable({ rows }: { rows: readonly TradeToken[] }) {
  return (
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
          {rows.map((token) => (
            <tr key={token.number}>
              <td>
                <div className="tok">
                  <TokenAvatar
                    owner={token.owner}
                    pulls={token.pulls}
                    size="sm"
                  />
                  <div>
                    <b>{tokenName(token.number, token.owner)}</b>
                    {token.owner && <XMark />}
                    {token.number === 12 && (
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
                      <span className="mono">{token.mint}</span> · {token.age}
                    </small>
                  </div>
                </div>
              </td>
              <td className="backed">
                <Backers token={token} />
              </td>
              <td>
                <Spark series={token.spark} />
              </td>
              <td>{token.price}</td>
              <td className={token.change >= 0 ? "up" : "down"}>
                {pct(token.change)}
              </td>
              <td>{usd(token.marketCap)}</td>
              <td>{usd(token.trusted)}</td>
              <td>{usd(token.volume)}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={8} className="lb-empty">
                No live tokens match this filter.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 8.3 Trade: the Trade page (trade-view.tsx). The filters reorder and cut
 * the rows, the search finds a TT number or a handle, rows light up under
 * the pointer.
 */
export function TradePreview() {
  const [filter, setFilter] = useState<TradeFilter>("trending");
  const [search, setSearch] = useState("");
  const rows = tradeRows(filter, search);
  const total = (pick: (token: TradeToken) => number) =>
    usd(TOKENS.reduce((sum, token) => sum + pick(token), 0));
  return (
    <Frame
      label="Preview of the Trade page"
      caption="Preview: try the filters and the search"
      view="v-trade"
    >
      <div className="dp-page">
        <div className="stats">
          <Stat label="Live tokens" value={TOKENS.length} />
          <Stat
            label="Combined market cap"
            value={total((token) => token.marketCap)}
          />
          <Stat
            label="Trusted in total"
            value={total((token) => token.trusted)}
          />
          <Stat label="24h volume" value={total((token) => token.volume)} />
        </div>
        <div className="toolbar">
          <div className="chips" role="group" aria-label="Filter tokens">
            {TRADE_FILTERS.map(([key, label]) => (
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
        {/* Every row, unseen, under the ones shown: a filter with fewer leaves room below them instead of moving what comes after the preview, as the page keeps its list's room. */}
        <div className="hl-stack">
          <div data-shown="false" aria-hidden="true">
            <TradeTable rows={TOKENS} />
          </div>
          <div>
            <TradeTable rows={rows} />
          </div>
        </div>
      </div>
    </Frame>
  );
}

/* ---------- 8.4 Token pages ---------- */

/** TT 12's price per token in dollars: its $41.2K market cap over the supply. */
const PRICE = 41_200 / SUPPLY;
/** The fee at TT 12's size (docs/fee-schedule.md: 1.5% under 674 SOL). */
const FEE = 0.015;
/** What @mira can pay for a buy (her balance, less what the wallet keeps), and what selling all her TT 12 brings. */
const MOST_TO_BUY = 1238;
const MOST_TO_SELL = 2738.3;
/** The TT 12 @mira holds: $2,780.00 at its price. */
const HELD_TOKENS = 1_416_990;
const AMOUNT_CHIPS = [50, 100, 500, 1000];
const SLIPPAGES = [0.5, 1, 2.5, 5, 10];

/**
 * The trade box (trade-box.tsx): Buy and Sell, an amount in dollars that
 * takes figures only, the amounts one press fills in and Max, what the
 * trade comes to, and the button that names it. Its press only says that
 * nothing is traded; above what the wallet can pay, or the tokens bring,
 * the button is off, as on the page.
 */
function TradeBoxPreview() {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const [slippage, setSlippage] = useState(2.5);
  const [choosing, setChoosing] = useState(false);
  const [said, setSaid] = useState("");
  const most = side === "buy" ? MOST_TO_BUY : MOST_TO_SELL;
  const field = all ? most.toFixed(2) : text;
  const typed = Number(field);
  const amount =
    field.trim() !== "" && Number.isFinite(typed) && typed > 0 ? typed : null;
  const fits = amount !== null && amount <= most;
  const tokens =
    amount === null
      ? 0
      : side === "buy"
        ? (amount * (1 - FEE)) / PRICE
        : amount / (1 - FEE) / PRICE;
  const moved = amount === null ? "" : `${dollars(amount)} (${sol(amount)})`;

  function type(next: string) {
    setAll(false);
    setText(next);
    setSaid("");
  }
  function chooseSide(next: "buy" | "sell") {
    setSide(next);
    setAll(false);
    setSaid("");
  }

  return (
    <div className="trade-box">
      <div className="seg" role="group" aria-label="Side">
        <button
          type="button"
          aria-pressed={side === "buy"}
          onClick={() => chooseSide("buy")}
        >
          Buy
        </button>
        <button
          type="button"
          aria-pressed={side === "sell"}
          onClick={() => chooseSide("sell")}
        >
          Sell
        </button>
      </div>
      <label className="in">
        <span className="note">$</span>
        <input
          type="text"
          inputMode="decimal"
          aria-label={
            side === "buy"
              ? "Amount to pay, in dollars"
              : "Amount to receive, in dollars"
          }
          placeholder="0"
          value={field}
          onChange={(event) => {
            // Figures only, as on the page.
            const next = event.target.value;
            if (/^[0-9.]*$/.test(next) && next.length <= 10) type(next);
          }}
        />
        <span className="note num">{amount === null ? "" : `~${sol(amount)}`}</span>
      </label>
      {fits && (
        <div className="note num tb-est" aria-live="polite">
          ≈ {tokensFine(tokens)} TT 12
        </div>
      )}
      <div className="chips">
        {AMOUNT_CHIPS.map((chip) => (
          <button
            key={chip}
            type="button"
            className="chip"
            onClick={() => type(String(chip))}
          >
            ${chip}
          </button>
        ))}
        <button
          type="button"
          className="chip"
          aria-pressed={all}
          onClick={() => {
            setAll(true);
            setSaid("");
          }}
        >
          Max
        </button>
      </div>
      {fits && (
        <>
          <dl className="tb-sum">
            <div>
              <dt>You receive</dt>
              <dd className="num">
                {side === "buy" ? `≈ ${tokensFine(tokens)} TT 12` : `≈ ${moved}`}
              </dd>
            </div>
            <div>
              <dt>Share of supply</dt>
              <dd className="num">{shareLabel(tokens)}</dd>
            </div>
            <div>
              <dt>Fee</dt>
              <dd className="num">1.5%</dd>
            </div>
            <div>
              <dt>Slippage</dt>
              <dd className="num">
                <button
                  type="button"
                  className="linkish"
                  aria-expanded={choosing}
                  onClick={() => setChoosing(!choosing)}
                >
                  {slippage}%
                </button>
              </dd>
            </div>
          </dl>
          {choosing && (
            <div className="chips" role="group" aria-label="Slippage">
              {SLIPPAGES.map((value) => (
                <button
                  key={value}
                  type="button"
                  className="chip"
                  aria-pressed={value === slippage}
                  onClick={() => {
                    setSlippage(value);
                    setChoosing(false);
                  }}
                >
                  {value}%
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <button
        type="button"
        className={`btn primary dp-go${side === "sell" ? " sell" : ""}`}
        disabled={amount !== null && !fits}
        onClick={() =>
          setSaid(
            amount === null
              ? "Enter an amount in dollars"
              : side === "buy"
                ? "This is only a preview: nothing is bought."
                : "This is only a preview: nothing is sold."
          )
        }
      >
        {side === "sell" ? "Sell " : "Buy "}
        TT 12
        {fits ? ` | ${moved}` : ""}
      </button>
      {said && (
        <div className="note" role="status">
          {said}
        </div>
      )}
      <div className="note num">You hold {tokensLabel(HELD_TOKENS)} tokens.</div>
    </div>
  );
}

/** TT 12's owner's connections by TT number: the viewer's own first, then by what each is trusted with (token-view.tsx). */
const CIRCLES = [
  { number: 18, who: THEO, trusted: 396, mutual: true },
  { number: 33, who: JUNO, trusted: 0, mutual: true },
  { number: 7, who: OMAR, trusted: 30_676, mutual: false },
  { number: 31, who: NOOR, trusted: 16_332, mutual: false },
  { number: 9, who: INES, trusted: 12_250, mutual: false },
  { number: 23, who: null, trusted: 4494, mutual: false },
  { number: 44, who: null, trusted: 2361, mutual: false },
  { number: 52, who: MIRA, trusted: 0, mutual: false },
  { number: 41, who: null, trusted: 0, mutual: false },
  { number: 27, who: null, trusted: 0, mutual: false },
  { number: 60, who: null, trusted: 0, mutual: false },
  { number: 61, who: null, trusted: 0, mutual: false },
  { number: 63, who: null, trusted: 0, mutual: false },
  { number: 70, who: null, trusted: 0, mutual: false },
];

/** The token page's connections box: a line of five, and "Show more" for all of them in the box. */
function TokenConnections() {
  const [allShown, setAllShown] = useState(false);
  const shown = allShown ? CIRCLES : CIRCLES.slice(0, 5);
  return (
    <div className="panel cn-box">
      <div className="sec-head">
        <div className="dp-h dp-h3">Connections</div>
        <span className="cn-head-end">
          <span className="note num">{CIRCLES.length}</span>
          <button
            type="button"
            className="btn sm cn-showmore"
            aria-expanded={allShown}
            onClick={() => setAllShown(!allShown)}
          >
            {allShown ? "Show less" : "Show more"}
          </button>
        </span>
      </div>
      <div className={`cn-avs${allShown ? " cn-grid" : ""}`}>
        {shown.map((circle) => {
          const tip = `${tokenName(circle.number, circle.who)} · ${
            circle.trusted > 0
              ? `trusted with ${usd(circle.trusted)}`
              : "not live yet"
          }${circle.mutual ? " · your connection" : ""}`;
          return (
            <button
              key={circle.number}
              type="button"
              className={`cn-tt${circle.mutual ? " mut" : ""}`}
              title={tip}
              aria-label={tip}
            >
              <small>TT</small>
              <b>{circle.number}</b>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** TT 12's newest trades, in dollars with the SOL beside them, and its largest holders. */
const TRADES = [
  { at: "4m ago", buy: true, amount: 50, trader: tokenName(31, NOOR) },
  { at: "18m ago", buy: false, amount: 212.4, wallet: "8Fk2…Qw7D" },
  { at: "1h ago", buy: true, amount: 120, trader: tokenName(52, MIRA) },
  { at: "3h ago", buy: true, amount: 34, trader: tokenName(23) },
  { at: "1d ago", buy: false, amount: 76.8, trader: tokenName(7, OMAR) },
];
const SIGNATURES = ["5hGq…x9Pa", "3JmT…b2Nc", "7Vn4…Kd8S", "9Rb1…Tz5K", "2Wc8…Lm4Q"];
const HOLDERS = [
  { holder: tokenName(52, MIRA), tokens: HELD_TOKENS },
  { wallet: "7Gh2…Lp4E", tokens: 861_000 },
  { holder: tokenName(7, OMAR), tokens: 499_800 },
  { holder: tokenName(31, NOOR), tokens: 254_100 },
  { wallet: "Bq9X…m3Td", tokens: 180_600 },
];

/** Under the chart: Trades and Top holders, one tab each, in one place so switching moves nothing. */
function TokenActivity() {
  const [tab, setTab] = useState<"trades" | "holders">("trades");
  return (
    <div className="tp-trades">
      <div className="subnav" role="tablist" aria-label="Trades and holders">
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
          onClick={() => setTab("holders")}
        >
          Top holders
        </button>
      </div>
      <div className="hl-stack">
        <div role="tabpanel" aria-label="Trades" data-shown={tab === "trades"}>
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
                {TRADES.map((trade, index) => (
                  <tr key={SIGNATURES[index]}>
                    <td>{trade.at}</td>
                    <td className={trade.buy ? "up" : "down"}>
                      {trade.buy ? "Buy" : "Sell"}
                    </td>
                    <td className="num">
                      {dollars(trade.amount)} ({sol(trade.amount)})
                    </td>
                    <td className="num">
                      {tokensLabel(
                        trade.buy
                          ? (trade.amount * (1 - FEE)) / PRICE
                          : trade.amount / (1 - FEE) / PRICE
                      )}
                    </td>
                    <td>
                      {trade.trader ? (
                        <span className="num">{trade.trader}</span>
                      ) : (
                        <span className="mono">{trade.wallet}</span>
                      )}
                    </td>
                    <td>
                      <span className="mono">{SIGNATURES[index]}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div
          role="tabpanel"
          aria-label="Top holders"
          data-shown={tab === "holders"}
        >
          <div className="tablewrap">
            <table className="trades top-holders">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Holder</th>
                  <th>Share</th>
                  <th>Tokens</th>
                </tr>
              </thead>
              <tbody>
                {HOLDERS.map((row, index) => (
                  <tr key={row.holder ?? row.wallet}>
                    <td className="num top-rank">{index + 1}</td>
                    <td>
                      {row.holder ? (
                        <span className="num">{row.holder}</span>
                      ) : (
                        <span className="mono">{row.wallet}</span>
                      )}
                    </td>
                    <td className="num">{shareLabel(row.tokens)}</td>
                    <td className="num">{tokensLabel(row.tokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 8.4 Token pages: a live token's page (token-view.tsx), TT 12 of @lena:
 * its head, figures, a block where the chart stands, the trade box and the
 * connections beside it, and its trades and top holders under it.
 */
export function TokenPagePreview() {
  return (
    <Frame
      label="Preview of a token's page"
      caption="Preview: type an amount, switch Buy and Sell, open the tabs"
      view="v-token"
    >
      <div className="dp-page">
        <div className="tp">
          <button type="button" className="back" aria-label="Back to Trade">
            <BackIcon />
            Trade
          </button>
          <div className="tp-head">
            <TokenAvatar owner={LENA} pulls={0} size="lg" />
            <div className="tp-id">
              <div className="dp-h dp-h1">
                {tokenName(12, LENA)}
                <XMark />
              </div>
              <div className="note">
                <span className="mono">9xQe…T4kZ</span> · live 3d{" "}
                <span className="pill live plain" style={{ fontSize: 11 }}>
                  You hold {dollars(2780)}
                </span>
              </div>
            </div>
            <div className="tp-price">
              <span className="price num">$0.00196</span>
              <span className="tp-chg num up">{pct(4.2)} 24h</span>
            </div>
          </div>
          <div className="tp-strip ts-strip">
            <div>
              <small>Market cap</small>
              <b className="num">{usd(41_200)}</b>
            </div>
            <div>
              <small>Trusted with</small>
              <b className="num">{usd(8706)}</b>
            </div>
            <div>
              <small>Holders</small>
              <b className="num">37</b>
            </div>
            <div>
              <small>Volume (24h)</small>
              <b className="num">{usd(9840)}</b>
            </div>
          </div>
          <div className="tp-grid tp-live">
            <div className="tp-chart">
              <div className="dp-chart">Price chart</div>
            </div>
            <div className="tp-side">
              <TradeBoxPreview />
              <TokenConnections />
            </div>
            <TokenActivity />
          </div>
        </div>
      </div>
    </Frame>
  );
}

/* ---------- 8.5 Leaderboard ---------- */

type BoardRow = {
  rank: number;
  /** Who it is, where the viewer may see them; their wallet's ends otherwise. */
  who: KnownPerson | null;
  wallet?: string;
  /** In dollars. */
  value: number;
  tt: number | null;
  trusted: number | null;
};

/** Every wallet by what it holds, the most first; @mira's place is 7th. */
const BOARD: BoardRow[] = [
  { rank: 1, who: OMAR, value: 18_420.5, tt: 7, trusted: 30_676 },
  { rank: 2, who: null, wallet: "7Gh2…Lp4E", value: 12_960, tt: null, trusted: null },
  { rank: 3, who: NOOR, value: 9310.75, tt: 31, trusted: 16_332 },
  { rank: 4, who: LENA, value: 6128.4, tt: 12, trusted: 8706 },
  { rank: 5, who: null, wallet: "Bq9X…m3Td", value: 4870.1, tt: 23, trusted: 4494 },
  { rank: 6, who: null, wallet: "Hk3P…v8Ra", value: 3602, tt: 44, trusted: 2361 },
  { rank: 7, who: MIRA, value: MY_PORTFOLIO, tt: 52, trusted: null },
  { rank: 8, who: INES, value: 2940, tt: 9, trusted: 12_250 },
  { rank: 9, who: null, wallet: "Cz5N…e1Wb", value: 2215.3, tt: null, trusted: null },
  { rank: 10, who: THEO, value: 1980, tt: 18, trusted: 396 },
  { rank: 11, who: null, wallet: "Mt8Q…j4Ls", value: 1402.6, tt: null, trusted: null },
  { rank: 12, who: JUNO, value: 1155, tt: 33, trusted: null },
  { rank: 13, who: null, wallet: "Rf2V…p9Gc", value: 890.25, tt: 60, trusted: null },
  { rank: 14, who: null, wallet: "Wd6K…h3Xn", value: 612, tt: null, trusted: null },
  { rank: 15, who: null, wallet: "Kd4T…w7Hs", value: 480, tt: 41, trusted: null },
];
const MY_RANK = 7;
/** The rows at first, and how many more each "Load more" adds. */
const BOARD_PAGE = 5;

/** Who a row is: their picture and handle where the viewer may see them, their wallet otherwise (leaderboard-view.tsx). */
function Who({ who, wallet }: { who: KnownPerson | null; wallet?: string }) {
  return (
    <div className="tok">
      {who ? (
        <Avatar handle={`@${who.xHandle}`} url={null} size="sm" />
      ) : (
        <AnonAvatar size="sm" />
      )}
      <div>
        {who ? (
          <>
            <b>@{who.xHandle}</b>
            <XMark />
          </>
        ) : (
          <span className="mono">{wallet}</span>
        )}
      </div>
    </div>
  );
}

/**
 * 8.5 Leaderboard (leaderboard-view.tsx): the viewer's own row on top, then
 * the ranking, five rows at a time; their row in the ranking is tinted once
 * "Load more" reaches it.
 */
export function LeaderboardPreview() {
  const [shown, setShown] = useState(BOARD_PAGE);
  return (
    <Frame
      label="Preview of the Leaderboard"
      caption="Preview: press Load more"
      view="v-leaderboard"
    >
      <div className="dp-page">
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
            <tbody className="lb-pinned">
              <tr className="lb-me">
                <td className="num lb-rank">
                  <small className="lb-you">You</small>
                  {MY_RANK}
                </td>
                <td>
                  <Who who={MIRA} />
                </td>
                <td className="num">
                  <b>{dollars(MY_PORTFOLIO)}</b>
                </td>
                <td className="num">TT {MIRA.tokenNumber}</td>
                <td className="num">—</td>
              </tr>
            </tbody>
            <tbody>
              {BOARD.slice(0, shown).map((row) => (
                <tr
                  key={row.rank}
                  className={row.rank === MY_RANK ? "lb-mine" : undefined}
                >
                  <td className="num lb-rank">{row.rank}</td>
                  <td>
                    <Who who={row.who} wallet={row.wallet} />
                  </td>
                  <td className="num">
                    <b>{dollars(row.value)}</b>
                  </td>
                  <td className="num">{row.tt === null ? "—" : `TT ${row.tt}`}</td>
                  <td className="num">
                    {row.trusted === null ? "—" : dollars(row.trusted)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {shown < BOARD.length && (
          <div className="lb-more">
            <button
              type="button"
              className="btn"
              onClick={() => setShown(shown + BOARD_PAGE)}
            >
              Load more ({BOARD_PAGE})
            </button>
          </div>
        )}
      </div>
    </Frame>
  );
}

/* ---------- 8.6 Profile, with My Token and My Portfolio ---------- */

/** One of the profile's two figures: dollars, with the SOL under them. */
function ProfileFigure({ label, value }: { label: string; value: number }) {
  return (
    <div className="ph-fig">
      <small>{label}</small>
      <b className="num">{dollars(value)}</b>
      <span className="note num">{sol(value)}</span>
    </div>
  );
}

/** @mira's trusted sale: $2,450 from 9 depositors, which opens TT 52 at about $25.2K. */
const COMMITTED = 2450;
const OPENING_CAP = 25_200;
const CLAIMABLE = 12.4;

/**
 * 8.6 Profile (profile-view.tsx, portfolio-section.tsx): the head, then My
 * Token and My Portfolio. My Token starts in the trusted sale: closing it
 * makes the token live, with fees to claim and liquidity that could be
 * pulled; Publish turns the profile public; Pull only says it is a preview.
 */
export function ProfilePreview() {
  const [tab, setTab] = useState<"token" | "portfolio">("token");
  const [live, setLive] = useState(false);
  const [claimed, setClaimed] = useState(false);
  const [published, setPublished] = useState(false);
  const [pullPressed, setPullPressed] = useState(false);
  return (
    <Frame
      label="Preview of the profile, with My Token and My Portfolio"
      caption="Preview: close the sale, then try the other buttons and My Portfolio"
      view="v-profile"
    >
      <div className="dp-page">
        <div className="ph">
          <Avatar handle="@mira" url={null} size="lg" />
          <div className="meta">
            <div className="ph-name">
              Mira
              <XMark />
            </div>
            <div className="line">
              <span className="ph-handle">@mira</span>
              {live ? (
                <span className="pill live">Live Token</span>
              ) : (
                <span className="pill presale">Trusted Sale</span>
              )}
              <span className="ph-pt">{published ? "Public" : "Private"}</span>
            </div>
          </div>
          <div className="ph-figs">
            <ProfileFigure label="Balance" value={MY_BALANCE} />
            <ProfileFigure label="Portfolio" value={MY_PORTFOLIO} />
          </div>
        </div>
        <div className="subnav" role="tablist" aria-label="Profile sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "token"}
            onClick={() => setTab("token")}
          >
            My Token (TT {MIRA.tokenNumber})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "portfolio"}
            onClick={() => setTab("portfolio")}
          >
            My Portfolio
          </button>
        </div>
        {/* Both tabs in one place, only the chosen one shown, so switching doesn't move what comes after the preview. */}
        <div className="hl-stack">
          <div
            className="dp-col"
            role="tabpanel"
            aria-label="My Token"
            data-shown={tab === "token"}
          >
            <div className="mt-box">
              <div className="mt-head">
                <span className="num">TT {MIRA.tokenNumber}</span>
                <span className="mt-label">Token Address</span>
                <span className="mono addr-full">{MY_TOKEN_MINT}</span>
              </div>
              <div className="stats">
                {live ? (
                  <>
                    <Stat
                      label="Claimable fees"
                      value={dollars(claimed ? 0 : CLAIMABLE)}
                    />
                    <Stat label="Market cap" value={usd(OPENING_CAP)} />
                    <Stat label="You're trusted with" value={usd(COMMITTED)} />
                    <Stat label="Holders" value={11} />
                  </>
                ) : (
                  <>
                    <Stat
                      label="Committed in your trusted sale"
                      value={dollars(COMMITTED)}
                    />
                    <Stat label="Depositors" value={9} />
                    <Stat
                      label="Opening market cap, at most"
                      value={usd(OPENING_CAP)}
                    />
                    <Stat
                      label="The sale would hold at most"
                      value="10.91% of supply"
                    />
                  </>
                )}
              </div>
            </div>
            <div className="ctl-grid" role="group" aria-label="Controls">
              {live ? (
                <div className="ctl">
                  <b>Claim fees</b>
                  <div className="dp-p">
                    {claimed
                      ? "No fees to claim right now."
                      : `${dollars(CLAIMABLE)} ready to claim. All of it goes to your wallet in one go.`}
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={claimed}
                    onClick={() => setClaimed(true)}
                  >
                    {claimed ? "Claim fees" : `Claim ${dollars(CLAIMABLE)}`}
                  </button>
                </div>
              ) : (
                <div className="ctl">
                  <b>Close trusted sale</b>
                  <div className="dp-p">
                    Launch your token: everything committed,{" "}
                    {dollars(COMMITTED)} now, buys tokens at the opening.
                    Nothing can be deposited or taken back after this. One
                    signature; your passkey isn&apos;t asked for again.
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setLive(true)}
                  >
                    Close trusted sale
                  </button>
                </div>
              )}
              <div className="ctl">
                <b>Publish profile</b>
                <div className="dp-p">
                  {published
                    ? "Everyone sees who is behind your token: your name, your picture and your X account."
                    : "Show your name, picture and X account with your token, to everyone, instead of only your TT number. This can't be undone."}
                </div>
                <button
                  type="button"
                  className={`btn ${published ? "done" : "primary"}`}
                  disabled={published}
                  onClick={() => setPublished(true)}
                >
                  {published ? "Public" : "Publish profile"}
                </button>
              </div>
              <div className="ctl">
                <b>Pull liquidity</b>
                <div className="dp-p">
                  {live
                    ? `Take all ${usd(COMMITTED)}. Holders keep their tokens, and your profile becomes public. Your passkey approves it again.`
                    : "There is no SOL behind your token right now, so there is nothing to pull."}
                </div>
                <button
                  type="button"
                  className="btn danger"
                  disabled={!live}
                  onClick={() => setPullPressed(true)}
                >
                  Pull liquidity
                </button>
                {pullPressed && (
                  <div className="note" role="status">
                    This is only a preview: nothing is pulled.
                  </div>
                )}
              </div>
            </div>
          </div>
          <div
            className="dp-col tight"
            role="tabpanel"
            aria-label="My Portfolio"
            data-shown={tab === "portfolio"}
          >
            <div className="stats">
              <Stat label="Positions" value={2} />
              <Stat label="Invested" value={dollars(2700)} />
              <Stat label="Current value" value={dollars(MY_PORTFOLIO)} />
              <div className="stat">
                <small>Profit / loss</small>
                <b className="num up">+{dollars(480)}</b>
                <em className="up">+17.7%</em>
              </div>
            </div>
            <div className="list pf">
              <div className="pf-head">
                <span className="pf-tok">Token</span>
                <span className="pspark">Last 7 Days</span>
                <span className="amt">Position</span>
                <span className="pf-act" />
              </div>
              <div className="row">
                <TokenAvatar owner={LENA} pulls={0} size="sm" />
                <div className="who">
                  <b>{tokenName(12, LENA)}</b>
                  <small>
                    <span className="pill live" style={{ fontSize: 11 }}>
                      Live
                    </span>{" "}
                    {tokensLabel(HELD_TOKENS)} tokens
                  </small>
                </div>
                <span className="pspark">
                  <Spark series={TT12_SPARK} width={90} height={26} />
                </span>
                <div className="amt num">
                  <b>{dollars(2780)}</b>
                  <small className="up">+{dollars(480)} +20.8%</small>
                </div>
                <span className="pf-act">
                  <button type="button" className="btn sm">
                    View
                  </button>
                </span>
              </div>
              <div className="row">
                <TokenAvatar owner={null} pulls={0} size="sm" />
                <div className="who">
                  <b>{tokenName(33)}</b>
                  <small>
                    <span className="pill presale" style={{ fontSize: 11 }}>
                      Trusted sale
                    </span>{" "}
                    your deposit
                  </small>
                </div>
                <span className="pspark">
                  <span className="note">—</span>
                </span>
                <div className="amt num">
                  <b>{dollars(400)}</b>
                </div>
                <span className="pf-act">
                  <button type="button" className="btn sm">
                    View
                  </button>
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Frame>
  );
}
