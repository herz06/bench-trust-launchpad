"use client";

/*
 * Small clickable copies of Bench's pages for the Docs page, under the
 * "How it works" sections (UI round 6, 2026-11-23; the user: "add
 * interactive clicking dummies in the how it works pages, scaled down by a
 * lot. they dont need to do anything, just be a bit reactive"):
 * Connections, Trade, a token's page, the Leaderboard and the profile; and
 * since UI round 9 (2026-11-30) one row of the Trade page under Trust
 * Tokens. The header's preview under Sign Up & Deposits was taken out in
 * round 9 (the user: "remove the signing up and deposits image").
 *
 * Each is its page's own markup and classes, laid out at a desktop width
 * and shrunk (bench.css: "Docs: How it works previews"). Tabs, filters and
 * fields work and buttons answer, but everything in them is made up and
 * nothing leaves them: plain React state, none of the site's data hooks, no
 * links, nothing stored, nothing that opens outside the frame. The viewer
 * is a made-up member, @mira (TT 52, still in its trusted sale), and the
 * figures agree from one preview to the next. Every whole address carries a
 * 0, which no Solana address has, so none of them can be sent to.
 *
 * Since 2026-12-01 (the user: "make the market cap of all tokens in the
 * examples higher, in the millions or hundreds of thousands. the portfolio
 * value on the leaderboard also in hundreds of thousands. add images to all
 * pfps that would be visible to the owner"): every dollar figure is a
 * hundred times what it was, so the live tokens stand at $2.08M to $12.84M
 * and the shares and percentages are as before; what a token is trusted
 * with and its price follow from its market cap (`trustedAt`, `priceAt`);
 * the Leaderboard's ten portfolios lie between $100K and $1M; and everyone
 * the viewer may see has a picture, drawn for the page (public/media/pfp:
 * nobody's face).
 */

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { ownPicture } from "@/app/lib/avatar";
import { feeLabel, feeSteps } from "@/app/lib/docs/fee-model";
import type { KnownPerson, Relation } from "@/app/lib/identity/types";
import { AnonAvatar, Avatar, BackIcon, Spark, XLogoIcon } from "../bench-ui";
import { Mark } from "../shared";
import { TokenAvatar } from "../token-avatar";

/* ---------- Shared ---------- */

/** One SOL in dollars, in every preview. */
const SOL_USD = 200;
/** Every token's supply, in tokens (app/lib/launch-template.ts: TOTAL_SUPPLY). */
const SUPPLY = 21_000_000;

/**
 * What a token at this market cap is trusted with, in whole dollars: the SOL
 * behind it, √(100 M) − 100 at a market cap of M SOL, from a start at 100
 * SOL (docs/creator-withdrawal-model.md).
 */
function trustedAt(marketCap: number): number {
  return Math.round((Math.sqrt((100 * marketCap) / SOL_USD) - 100) * SOL_USD);
}

/** A token's price at this market cap, the cap over the supply, to three figures: "$0.196". */
function priceAt(marketCap: number): string {
  return `$${(marketCap / SUPPLY).toPrecision(3)}`;
}

/** Dollars to the cent, as the header, the trade box and the Leaderboard write them: "$1,240.00". */
function dollars(value: number): string {
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Dollars as the Trade page's figures write them (app/lib/money.ts: formatUsd): "$4.12M", "$267.1K", "$8,706". */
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

/** The made-up members who have a picture of their own (public/media/pfp), by handle. */
const PICTURED = new Set([
  "mira",
  "lena",
  "theo",
  "juno",
  "omar",
  "noor",
  "ines",
  "kai",
  "nia",
]);
/** How many pictures stand in for an X account the viewer types in: "guest-1" to "guest-3". */
const GUEST_PICTURES = 3;

/**
 * The picture of an X account as the viewer sees it: a made-up member's own,
 * and for a handle typed into the invite field one of the stand-ins, always
 * the same one for the same handle.
 */
function pictureOf(handle: string): string {
  if (PICTURED.has(handle)) return ownPicture(handle);
  const sum = [...handle].reduce((total, c) => total + c.charCodeAt(0), 0);
  return ownPicture(`guest-${(sum % GUEST_PICTURES) + 1}`);
}

/** A made-up member as the pages' lists of people hold one: no name, and a picture drawn for the page. */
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
    avatarUrl: pictureOf(handle),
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

/** The viewer's token (made up, with 0s in it), and in dollars their balance, what they hold of TT 12, their deposit in TT 33's sale, and the two as their portfolio. */
const MY_TOKEN_MINT = "Mt0kP3rV8bQ0xN5wL2cH0jY7sD4fG0aZ9eK1uR6t0Bn";
const MY_BALANCE = 124_000;
const MY_TT12 = 278_000;
const MY_DEPOSIT = 40_000;
const MY_PORTFOLIO = MY_TT12 + MY_DEPOSIT;
/** What the two cost them, and what TT 12 has gained since: 20.8% on its $230,000, 17.7% on all of it. */
const MY_INVESTED = 270_000;
const MY_GAIN = MY_PORTFOLIO - MY_INVESTED;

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
  /** In dollars: what the viewer holds of their token. */
  youHold: number;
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
    youHold: MY_TT12,
  },
  {
    who: THEO,
    stage: "live",
    pulls: 1,
    at: "5d ago",
    youHold: 0,
  },
  {
    who: JUNO,
    stage: "sale",
    pulls: 0,
    at: "9d ago",
    youHold: MY_DEPOSIT,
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
            Enter X handles below to connect with others.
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
                    <Avatar handle={typed} url={pictureOf(typed)} size="sm" />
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
                  <Avatar
                    handle={invitation.who.xHandle}
                    url={invitation.who.avatarUrl}
                    size="cl"
                  />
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
                  <Avatar
                    handle={item.handle}
                    url={pictureOf(item.handle)}
                    size="cl"
                  />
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
  /** In percent, over 24 hours. */
  change: number;
  /** In dollars. */
  marketCap: number;
  volume: number;
  /** The last 7 days' prices, oldest first. */
  spark: number[];
  /** The owner's connections, and the viewer's own among them. */
  connections: number;
  mutual: KnownPerson[];
  pulls: number;
};

/** TT 12's last 7 days, its market cap in thousands of dollars: on the Trade page, its own page and My Portfolio. */
const TT12_SPARK = [3100, 3300, 3200, 3600, 3500, 3800, 4000, 4120];

/**
 * The live tokens, each by its market cap: its price and what it is trusted
 * with follow from it (`priceAt`, `trustedAt`). TT 18's owner pulled its
 * liquidity four days ago, which took it back to its start, $20K; it has
 * been bought up again since.
 */
const TOKENS: TradeToken[] = [
  {
    number: 12,
    owner: LENA,
    mint: "9xQe…T4kZ",
    age: "3d",
    hours: 72,
    change: 4.2,
    marketCap: 4_120_000,
    volume: 984_000,
    spark: TT12_SPARK,
    connections: 14,
    // The viewer first: Lena is their connection (2026-12-02; trade-rows.ts).
    mutual: [MIRA, THEO, JUNO],
    pulls: 0,
  },
  {
    number: 7,
    owner: OMAR,
    mint: "Fp3L…a8Vd",
    age: "9d",
    hours: 216,
    change: 12.6,
    marketCap: 12_840_000,
    volume: 3_120_000,
    spark: [9600, 10_100, 9900, 10_800, 11_200, 11_800, 12_100, 12_840],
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
    change: -3.1,
    marketCap: 3_000_000,
    volume: 294_000,
    spark: [3400, 3300, 3500, 3200, 3100, 3150, 3080, 3000],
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
    change: 1.8,
    marketCap: 6_600_000,
    volume: 1_210_000,
    spark: [5200, 5500, 5800, 5700, 6100, 6300, 6480, 6600],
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
    change: -8.4,
    marketCap: 2_080_000,
    volume: 640_000,
    spark: [4400, 4600, 4700, 20.4, 610, 1480, 2271, 2080],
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
    change: 22.5,
    marketCap: 2_500_000,
    volume: 431_000,
    spark: [2040, 2110, 2320, 2500],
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
    change: 0,
    marketCap: 5_200_000,
    volume: 705_000,
    spark: [4800, 5000, 4900, 5100, 5200, 5100, 5240, 5200],
    connections: 9,
    mutual: [LENA],
    pulls: 0,
  },
];

/** A live token by its TT number. */
function liveToken(number: number): TradeToken {
  const token = TOKENS.find((candidate) => candidate.number === number);
  if (!token) throw new Error(`the previews have no live TT ${number}`);
  return token;
}

/** What a live token is trusted with, in dollars, by its TT number. */
function trustedOf(number: number): number {
  return trustedAt(liveToken(number).marketCap);
}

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

/** The viewer's connections by picture, and the viewer themselves first where they are one, the others as the question mark of a person who isn't shown, up to five, and the count (trade-view.tsx). */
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
            <Avatar handle={`@${who.xHandle}`} url={who.avatarUrl} size="xs" />
          </span>
        ))}
        {Array.from({ length: dots }, (_, index) => (
          <span key={`dot-${index}`} className="bstack-i">
            <AnonAvatar size="xs" />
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
              <td>{priceAt(token.marketCap)}</td>
              <td className={token.change >= 0 ? "up" : "down"}>
                {pct(token.change)}
              </td>
              <td>{usd(token.marketCap)}</td>
              <td>{usd(trustedAt(token.marketCap))}</td>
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
 * Under 6) Trust Tokens: one trust token as the Trade page lists it, TT 12
 * of @lena, with the table's head (UI round 9, 2026-11-30; the user: "add a
 * line of a trust token like they are in the trade page").
 */
export function TradeRowPreview() {
  return (
    <Frame
      label="A trust token as the Trade page lists it"
      caption="Preview: a trust token as the Trade page lists it"
      view="v-trade"
    >
      <div className="dp-page dp-row">
        <TradeTable rows={TOKENS.slice(0, 1)} />
      </div>
    </Frame>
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
            value={total((token) => trustedAt(token.marketCap))}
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

/** TT 12, whose page the preview shows, and its price per token in dollars: its $4.12M market cap over the supply. */
const TT12 = liveToken(12);
const PRICE = TT12.marketCap / SUPPLY;
/**
 * The fee at TT 12's size, in basis points: the step its market cap in SOL
 * has reached (docs/fee-schedule.md; app/lib/docs/fee-model.ts), 1.02% at
 * 20,600 SOL.
 */
const FEE_BPS =
  feeSteps()
    .filter((step) => step.fromMarketCapSol <= TT12.marketCap / SOL_USD)
    .at(-1)?.feeBps ?? 0;
const FEE = FEE_BPS / 10_000;
/** What @mira can pay for a buy: her balance, less what the wallet keeps. */
const MOST_TO_BUY = MY_BALANCE - 2;
/** The TT 12 @mira holds: $278,000.00 at its price. */
const HELD_TOKENS = Math.floor(MY_TT12 / PRICE);
const AMOUNT_CHIPS = [50, 100, 500, 1000];
/** The shares of her tokens one press fills in for a sale, in percent (trade-box.tsx: SELL_SHARES). */
const SELL_SHARES = [10, 25, 50, 75];
const SLIPPAGES = [0.5, 1, 2.5, 5, 10];

/**
 * The trade box (trade-box.tsx): Buy and Sell; a buy's amount in dollars
 * and a sale's in the token itself, figures only; the amounts one press
 * fills in (dollars for a buy, shares of her tokens for a sale) and Max;
 * what the trade comes to, and the button that names it. Its press only
 * says that nothing is traded; above what the wallet can pay, or the tokens
 * she holds, the button is off, as on the page.
 */
function TradeBoxPreview() {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const [slippage, setSlippage] = useState(2.5);
  const [choosing, setChoosing] = useState(false);
  const [said, setSaid] = useState("");
  const selling = side === "sell";
  const most = selling ? HELD_TOKENS : MOST_TO_BUY;
  const field = all ? (selling ? String(most) : most.toFixed(2)) : text;
  const typed = Number(field);
  const amount =
    field.trim() !== "" && Number.isFinite(typed) && typed > 0 ? typed : null;
  const fits = amount !== null && amount <= most;
  // The tokens that move, and the dollars: the fee comes off what a buy
  // pays, and off what a sale brings.
  const tokens =
    amount === null ? 0 : selling ? amount : (amount * (1 - FEE)) / PRICE;
  const money =
    amount === null ? 0 : selling ? amount * PRICE * (1 - FEE) : amount;
  const moved = amount === null ? "" : `${dollars(money)} (${sol(money)})`;

  function type(next: string) {
    setAll(false);
    setText(next);
    setSaid("");
  }
  function chooseSide(next: "buy" | "sell") {
    if (next === side) return;
    setSide(next);
    // Dollars typed for a buy are no tokens to sell, as on the page.
    setText("");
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
        {!selling && <span className="note">$</span>}
        <input
          type="text"
          inputMode="decimal"
          aria-label={
            selling ? "Tokens to sell, in TT 12" : "Amount to pay, in dollars"
          }
          placeholder="0"
          value={field}
          onChange={(event) => {
            // Figures only, as on the page.
            const next = event.target.value;
            if (/^[0-9.]*$/.test(next) && next.length <= 10) type(next);
          }}
        />
        <span className="note num">
          {selling ? "TT 12" : amount === null ? "" : `~${sol(amount)}`}
        </span>
      </label>
      {fits && (
        <div className="note num tb-est" aria-live="polite">
          {selling ? `≈ ${moved}` : `≈ ${tokensFine(tokens)} TT 12`}
        </div>
      )}
      <div className="chips">
        {selling
          ? SELL_SHARES.map((share) => {
              const part = String(Math.floor((HELD_TOKENS * share) / 100));
              return (
                <button
                  key={share}
                  type="button"
                  className="chip"
                  aria-pressed={!all && field === part}
                  onClick={() => type(part)}
                >
                  {share}%
                </button>
              );
            })
          : AMOUNT_CHIPS.map((chip) => (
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
              <dd className="num">{feeLabel(FEE_BPS)}</dd>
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
              ? selling
                ? "Enter the number of tokens to sell"
                : "Enter an amount in dollars"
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
      <div className="note num tb-hold">
        You hold {tokensLabel(HELD_TOKENS)} tokens.
      </div>
    </div>
  );
}

/** TT 12's owner's connections, by picture where the viewer may see them and by TT number otherwise: the viewer first, then their own connections, then by what each is trusted with (token-view.tsx). */
const CIRCLES = [
  { number: 52, who: MIRA, trusted: 0, mutual: false },
  { number: 18, who: THEO, trusted: trustedOf(18), mutual: true },
  { number: 33, who: JUNO, trusted: 0, mutual: true },
  { number: 7, who: OMAR, trusted: trustedOf(7), mutual: false },
  { number: 31, who: NOOR, trusted: trustedOf(31), mutual: false },
  { number: 9, who: INES, trusted: trustedOf(9), mutual: false },
  { number: 23, who: null, trusted: trustedOf(23), mutual: false },
  { number: 44, who: null, trusted: trustedOf(44), mutual: false },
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
          }`;
          return (
            <button
              key={circle.number}
              type="button"
              className={circle.who ? "cn-tt cn-pic" : "cn-tt"}
              title={tip}
              aria-label={tip}
            >
              {circle.who ? (
                <Avatar
                  handle={`@${circle.who.xHandle}`}
                  url={circle.who.avatarUrl}
                />
              ) : (
                <>
                  <small>TT</small>
                  <b>{circle.number}</b>
                </>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** TT 12's newest trades, in dollars with the SOL beside them, and its largest holders. */
const TRADES = [
  { at: "4m ago", buy: true, amount: 5000, trader: tokenName(31, NOOR) },
  { at: "18m ago", buy: false, amount: 21_240, wallet: "8Fk2…Qw7D" },
  { at: "1h ago", buy: true, amount: 12_000, trader: tokenName(52, MIRA) },
  { at: "3h ago", buy: true, amount: 3400, trader: tokenName(23) },
  { at: "1d ago", buy: false, amount: 7680, trader: tokenName(7, OMAR) },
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
 * TT 12's price, hour by hour, since it went live 3 days ago: made up, and
 * the same on every render (no randomness, so the server's page and the
 * browser's agree). It opens at $0.143, runs up, gives some back, and
 * ends at the page's $0.196, 4.2% above where it was 24 hours earlier.
 */
const CHART_HOURS = 72;
const CHART_OPEN = 0.143;
/** The price axis' step, in dollars: a line every cent. */
const CHART_TICK = 0.01;
const CHART_KEYS: ReadonlyArray<readonly [number, number]> = [
  [0, CHART_OPEN],
  [9, 0.171],
  [20, 0.201],
  [31, 0.179],
  [40, 0.186],
  [47, PRICE / 1.042],
  [58, 0.184],
  [66, 0.199],
  [71, PRICE],
];
type Candle = {
  open: number;
  high: number;
  low: number;
  close: number;
  /** In dollars. */
  volume: number;
};
const CANDLES: readonly Candle[] = (() => {
  /** A fixed wobble in −1…1 for hour `i` and stream `k`: whole-number hashing, the same in every engine. */
  const wobble = (i: number, k: number) => {
    let h = Math.imul(i + 1, 374_761_393) ^ Math.imul(k + 1, 668_265_263);
    h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
    h ^= h >>> 16;
    return ((h >>> 0) / 4_294_967_295) * 2 - 1;
  };
  const at = (i: number) => {
    const next = CHART_KEYS.findIndex(([hour]) => hour >= i);
    const [h1, p1] = CHART_KEYS[next];
    if (h1 === i) return p1;
    const [h0, p0] = CHART_KEYS[next - 1];
    return p0 + ((p1 - p0) * (i - h0)) / (h1 - h0);
  };
  const keyHours = new Set(CHART_KEYS.map(([hour]) => hour));
  const candles: Candle[] = [];
  let open = CHART_OPEN;
  for (let i = 0; i < CHART_HOURS; i += 1) {
    const close = keyHours.has(i) ? at(i) : at(i) * (1 + wobble(i, 1) * 0.022);
    const body = Math.abs(close - open);
    const high =
      Math.max(open, close) +
      (body + close * 0.004) * (0.4 + Math.abs(wobble(i, 2)));
    const low =
      Math.min(open, close) -
      (body + close * 0.004) * (0.3 + Math.abs(wobble(i, 3)));
    const volume =
      (i < 12 ? 140_000 : 42_000) * (0.55 + Math.abs(wobble(i, 4)));
    candles.push({ open, high, low, close, volume });
    open = close;
  }
  return candles;
})();

/** Dollars per token as the chart's axis writes them: "$0.196". */
function chartPrice(value: number): string {
  return `$${value.toFixed(3)}`;
}

/**
 * The token page's chart (UI round 9; the user: "draw a tentative price
 * chart in the token page design"): where the page shows Birdeye's chart,
 * a drawing of one, in candles of an hour with their volume, the price
 * axis on the right and the last price marked. Under the pointer a candle
 * shows its open, high, low and close above the chart.
 */
function PriceChart() {
  const [hovered, setHovered] = useState<number | null>(null);
  const width = 917;
  const height = 399;
  const top = 46;
  const right = 82;
  const bottom = 30;
  const plotWidth = width - right;
  const priceBottom = height - bottom - 64;
  const lowest = Math.min(...CANDLES.map((c) => c.low));
  const highest = Math.max(...CANDLES.map((c) => c.high));
  const floor = Math.floor(lowest / CHART_TICK) * CHART_TICK;
  const ceiling = Math.ceil(highest / CHART_TICK) * CHART_TICK;
  const y = (price: number) =>
    priceBottom - ((price - floor) / (ceiling - floor)) * (priceBottom - top);
  const step = plotWidth / CHART_HOURS;
  const x = (i: number) => i * step + step / 2;
  const mostVolume = Math.max(...CANDLES.map((c) => c.volume));
  const ticks: number[] = [];
  for (let p = floor; p <= ceiling + 1e-9; p += CHART_TICK) ticks.push(p);
  const shown = CANDLES[hovered ?? CANDLES.length - 1];
  const last = CANDLES[CANDLES.length - 1];
  return (
    <svg
      className="dp-pc"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`TT 12's price over 3 days, made up for the preview: from ${chartPrice(CHART_OPEN)} to ${chartPrice(last.close)}`}
      onPointerMove={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        const at = ((event.clientX - box.left) / box.width) * width;
        setHovered(
          at < plotWidth
            ? Math.max(0, Math.min(CHART_HOURS - 1, Math.floor(at / step)))
            : null
        );
      }}
      onPointerLeave={() => setHovered(null)}
    >
      <text className="dp-pc-head" x={14} y={26}>
        <tspan className="dp-pc-name">TT 12 · USD · 1H</tspan>
        {(
          [
            ["O", shown.open],
            ["H", shown.high],
            ["L", shown.low],
            ["C", shown.close],
          ] as const
        ).map(([label, value]) => (
          <tspan key={label} dx={14}>
            <tspan className="dp-pc-key">{label} </tspan>
            <tspan
              className={shown.close >= shown.open ? "dp-pc-up" : "dp-pc-down"}
            >
              {value.toFixed(4)}
            </tspan>
          </tspan>
        ))}
      </text>
      {ticks.map((price) => (
        <g key={price}>
          <line
            className="dp-pc-grid"
            x1={0}
            x2={plotWidth}
            y1={y(price)}
            y2={y(price)}
          />
          {/* No label where the last price's tag covers it. */}
          {Math.abs(y(price) - y(last.close)) >= 16 && (
            <text className="dp-pc-tick" x={plotWidth + 8} y={y(price) + 4}>
              {chartPrice(price)}
            </text>
          )}
        </g>
      ))}
      {[0, 12, 24, 36, 48, 60].map((hour) => (
        <text
          key={hour}
          className="dp-pc-tick"
          x={hour === 0 ? 4 : x(hour)}
          y={height - 10}
          textAnchor={hour === 0 ? "start" : "middle"}
        >
          {hour % 24 === 0 ? ["Mon", "Tue", "Wed"][hour / 24] : "12:00"}
        </text>
      ))}
      <line
        className="dp-pc-axis"
        x1={plotWidth}
        x2={plotWidth}
        y1={top - 10}
        y2={height - bottom}
      />
      {CANDLES.map((candle, i) => {
        const up = candle.close >= candle.open;
        const bar =
          ((height - bottom - 6 - (priceBottom + 14)) * candle.volume) /
          mostVolume;
        return (
          <g
            key={i}
            className={up ? "dp-pc-up" : "dp-pc-down"}
            opacity={hovered === null || hovered === i ? 1 : 0.55}
          >
            <rect
              className="dp-pc-vol"
              x={x(i) - step * 0.34}
              width={step * 0.68}
              y={height - bottom - 6 - bar}
              height={bar}
            />
            <line
              className="dp-pc-wick"
              x1={x(i)}
              x2={x(i)}
              y1={y(candle.high)}
              y2={y(candle.low)}
            />
            <rect
              className="dp-pc-body"
              x={x(i) - step * 0.32}
              width={step * 0.64}
              y={y(Math.max(candle.open, candle.close))}
              height={Math.max(1, Math.abs(y(candle.open) - y(candle.close)))}
            />
          </g>
        );
      })}
      <line
        className="dp-pc-last"
        x1={0}
        x2={plotWidth}
        y1={y(last.close)}
        y2={y(last.close)}
      />
      <rect
        className="dp-pc-tag"
        x={plotWidth + 2}
        y={y(last.close) - 11}
        width={right - 6}
        height={22}
        rx={5}
      />
      <text className="dp-pc-tag-text" x={plotWidth + 8} y={y(last.close) + 4}>
        {chartPrice(last.close)}
      </text>
    </svg>
  );
}

/**
 * 8.4 Token pages: a live token's page (token-view.tsx), TT 12 of @lena:
 * its head, figures, its price chart (drawn: the page shows Birdeye's), the
 * trade box and the connections beside it, and its trades and top holders
 * under it.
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
                  You hold {dollars(MY_TT12)}
                </span>
              </div>
            </div>
            <div className="tp-price">
              <span className="price num">{priceAt(TT12.marketCap)}</span>
              <span className="tp-chg num up">{pct(TT12.change)} 24h</span>
            </div>
          </div>
          <div className="tp-strip ts-strip">
            <div>
              <small>Market cap</small>
              <b className="num">{usd(TT12.marketCap)}</b>
            </div>
            <div>
              <small>Trusted with</small>
              <b className="num">{usd(trustedAt(TT12.marketCap))}</b>
            </div>
            <div>
              <small>Holders</small>
              <b className="num">37</b>
            </div>
            <div>
              <small>Volume (24h)</small>
              <b className="num">{usd(TT12.volume)}</b>
            </div>
          </div>
          <div className="tp-grid tp-live">
            <div className="tp-chart">
              <PriceChart />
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

/** Every wallet by what it holds, the most first, each between $100K and $1M; @mira's place is 7th. */
const BOARD: BoardRow[] = [
  { rank: 1, who: OMAR, value: 912_460.5, tt: 7, trusted: trustedOf(7) },
  { rank: 2, who: null, wallet: "7Gh2…Lp4E", value: 748_300, tt: null, trusted: null },
  { rank: 3, who: NOOR, value: 631_075.25, tt: 31, trusted: trustedOf(31) },
  { rank: 4, who: LENA, value: 506_128.4, tt: 12, trusted: trustedOf(12) },
  { rank: 5, who: null, wallet: "Bq9X…m3Td", value: 412_870.1, tt: 23, trusted: trustedOf(23) },
  { rank: 6, who: null, wallet: "Hk3P…v8Ra", value: 367_602, tt: 44, trusted: trustedOf(44) },
  { rank: 7, who: MIRA, value: MY_PORTFOLIO, tt: 52, trusted: null },
  { rank: 8, who: INES, value: 264_940, tt: 9, trusted: trustedOf(9) },
  { rank: 9, who: null, wallet: "Cz5N…e1Wb", value: 192_215.3, tt: null, trusted: null },
  { rank: 10, who: THEO, value: 138_980, tt: 18, trusted: trustedOf(18) },
];
const MY_RANK = 7;

/** Who a row is: their picture and handle where the viewer may see them, their wallet otherwise (leaderboard-view.tsx). */
function Who({ who, wallet }: { who: KnownPerson | null; wallet?: string }) {
  return (
    <div className="tok">
      {who ? (
        <Avatar handle={`@${who.xHandle}`} url={who.avatarUrl} size="sm" />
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
 * the ranking's first ten, their own row tinted in it. No "Load more" since
 * UI round 9 (the user: "remove the load more button in the leaderboard").
 */
export function LeaderboardPreview() {
  return (
    <Frame
      label="Preview of the Leaderboard"
      caption="Preview: every wallet ranked by its portfolio value, yours on top"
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
              {BOARD.map((row) => (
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

/**
 * @mira's trusted sale: $60,000 from 9 depositors, 300 SOL, which opens TT 52
 * at (100 + 300)² / 100 = 1,600 SOL of market cap, $320.0K, with three
 * quarters of the supply sold (1 − 100 / 400).
 */
const COMMITTED = 60_000;
const OPENING_CAP = ((100 + COMMITTED / SOL_USD) ** 2 / 100) * SOL_USD;
const SOLD_IN_SALE = `${((1 - 100 / (100 + COMMITTED / SOL_USD)) * 100).toFixed(2)}% of supply`;
const CLAIMABLE = 1240;

/**
 * 8.6 Profile (profile-view.tsx, portfolio-section.tsx): the head, then My
 * Token and My Portfolio. My Token starts in the trusted sale: closing it
 * makes the token live, with fees to claim and liquidity that could be
 * pulled; Publish turns the profile public; Pull only says it is a preview.
 *
 * Each control is its name and its button: the lines that say what the
 * button does, which the page has, were taken out of the preview (the user,
 * 2026-12-01, of the one under Close Trusted Sale: "remove this and all the
 * small text from the buttons in the Profile animation"). The preview
 * stands at the end of Profile since then, under My Portfolio's text.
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
          <Avatar handle="@mira" url={MIRA.avatarUrl} size="lg" />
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
                      label="Committed in your Trusted Sale"
                      value={dollars(COMMITTED)}
                    />
                    <Stat label="Depositors" value={9} />
                    <Stat
                      label="Max opening market cap"
                      value={usd(OPENING_CAP)}
                    />
                    <Stat
                      label="Max sold in Trusted Sale"
                      value={SOLD_IN_SALE}
                    />
                  </>
                )}
              </div>
            </div>
            <div className="ctl-grid" role="group" aria-label="Controls">
              {live ? (
                <div className="ctl">
                  <b>Claim fees</b>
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
                  <b>Close Trusted Sale</b>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setLive(true)}
                  >
                    Close Trusted Sale
                  </button>
                </div>
              )}
              <div className="ctl">
                <b>Publish profile</b>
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
              <Stat label="Invested" value={dollars(MY_INVESTED)} />
              <Stat label="Current value" value={dollars(MY_PORTFOLIO)} />
              <div className="stat">
                <small>Profit / loss</small>
                <b className="num up">+{dollars(MY_GAIN)}</b>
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
                  <b>{dollars(MY_TT12)}</b>
                  <small className="up">+{dollars(MY_GAIN)} +20.8%</small>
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
                      Trusted Sale
                    </span>{" "}
                    your deposit
                  </small>
                </div>
                <span className="pspark">
                  <span className="note">—</span>
                </span>
                <div className="amt num">
                  <b>{dollars(MY_DEPOSIT)}</b>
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
