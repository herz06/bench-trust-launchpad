"use client";

import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { publicPath } from "@/app/lib/public-path";
import { AppShell } from "./app-shell";
import {
  CONTENTS,
  PAPER,
  PAPER_LINKS,
  README_LINK,
  type PaperBlock,
  type PreviewPage,
} from "./docs/concept-paper";
import { FeeModel } from "./docs/fee-model";
import { FillExample } from "./docs/fill-example";
import { MissingPiece } from "./docs/missing-piece";
import { TokenLifecycle } from "./docs/token-lifecycle";
import {
  ConnectionsPreview,
  LeaderboardPreview,
  ProfilePreview,
  TokenPagePreview,
  TradePreview,
  TradeRowPreview,
} from "./docs/previews";

/**
 * Bench's docs (UI round 6, 2026-11-23): the user's concept paper
 * (docs/concept-paper.ts). The account menu and the footer open it in a new
 * tab, and it can be read signed out and before the terms are accepted, like
 * the terms and the privacy policy (sign-up-gates.tsx).
 *
 * Its table of contents is a column on the left that stays in view and
 * marks the part being read (the user: "to make it easier for the user to
 * navigate"); on a phone it folds into a "Contents" list under the title.
 * Since UI round 9 (2026-11-30) it shows the paper's nine parts, and a part's
 * own parts only once it is opened (the user: "topics in a point can be
 * extended and arent visible by default").
 */
export function DocsView() {
  return (
    <AppShell view="terms">
      <DocsPaper />
    </AppShell>
  );
}

/** How far below the window's top a heading counts as the part being read: under the sticky header and a little more. */
const READING_LINE = 120;

/** The sticky header's height as the stylesheet sets it (bench.css: .top .wrap). */
const HEADER_HEIGHT = 80;

/**
 * How much taller than that the header stands on a wide window, where it is
 * drawn larger (bench.css: --page-zoom): the reading line moves down with
 * it, as the headings' scroll margin does. Nothing where no header stands
 * above the paper.
 */
function headerGrowth(): number {
  if (!document.querySelector("header.top")) return 0;
  const zoom = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--page-zoom")
  );
  return Number.isFinite(zoom) && zoom > 1 ? HEADER_HEIGHT * (zoom - 1) : 0;
}

/**
 * The paper itself, with its contents column and nothing around it. The app
 * shows it inside its shell (`DocsView`); the public Docs page at
 * bench.markets/docs shows it alone (app/(docs-export)/page.docs.tsx), where
 * no header sits above the reading line.
 */
export function DocsPaper({
  readingLine = READING_LINE,
}: {
  readingLine?: number;
}) {
  const active = useActiveSection(readingLine);
  const [contentsOpen, setContentsOpen] = useState(false);
  const [title, ...rest] = PAPER;
  return (
    <div className="docs">
      <nav className="docs-toc" aria-label="Contents">
        <Contents active={active} place="column" />
      </nav>
      <article className="docs-body">
        <Block block={title} />
        <details
          className="docs-toc-phone"
          open={contentsOpen}
          onToggle={(event) => setContentsOpen(event.currentTarget.open)}
        >
          <summary>Contents</summary>
          <Contents
            active={active}
            place="phone"
            onPick={() => setContentsOpen(false)}
          />
        </details>
        {rest.map((block, index) => (
          <Block key={index} block={block} />
        ))}
      </article>
    </div>
  );
}

/**
 * The part being read: of the headings the contents name, the last one
 * above the reading line (the contents list two parts out of the page's
 * order, as the paper does, so it goes by the page, not the list).
 */
function useActiveSection(readingLine: number): string | null {
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      let current: string | null = null;
      let highest = -Infinity;
      const line = readingLine + headerGrowth();
      for (const { id } of CONTENTS) {
        const top = document.getElementById(id)?.getBoundingClientRect().top;
        if (top !== undefined && top <= line && top > highest) {
          highest = top;
          current = id;
        }
      }
      setActive(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [readingLine]);
  return active;
}

type ContentsEntry = (typeof CONTENTS)[number];

/** The contents as the paper numbers them: each of its nine parts ("6)") with its own parts ("6.1", "6.2"…) under it. */
const CONTENTS_GROUPS: ReadonlyArray<{
  part: ContentsEntry;
  parts: ContentsEntry[];
}> = CONTENTS.filter((entry) => !entry.number.includes(".")).map((part) => ({
  part,
  parts: CONTENTS.filter((entry) =>
    entry.number.startsWith(`${part.number.replace(")", "")}.`)
  ),
}));

/**
 * The paper's table of contents, as written, each a link to its part. A
 * part's own parts are hidden until it is opened, by its name: pressed, the
 * name opens them and goes to the part; pressed again, it hides them and the
 * page stays where it is. While they are hidden, the part stands for
 * whichever of them is being read.
 */
function Contents({
  active,
  place,
  onPick,
}: {
  active: string | null;
  /** Which of the page's two lists this is: its ids must differ from the other's. */
  place: "column" | "phone";
  onPick?: () => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const setPartOpen = (id: string, shown: boolean) =>
    setOpen((now) => {
      if (now.has(id) === shown) return now;
      const next = new Set(now);
      if (shown) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <ol className="docs-toc-list">
      {CONTENTS_GROUPS.map(({ part, parts }) => {
        const shown = open.has(part.id);
        const reading =
          active === part.id ||
          (!shown && parts.some((entry) => entry.id === active));
        const listId = `docs-toc-${place}-${part.id}`;
        return (
          <li key={part.id}>
            {/* One control (the user, 2026-12-01: "one button, opening AND
                closing when pressing on the main name"): a part's name opens
                its own parts and goes to it; pressed again it closes them and
                the page stays where it is. The arrow only shows which way. */}
            <a
              className="docs-toc-part"
              href={`#${part.id}`}
              aria-current={reading ? "location" : undefined}
              aria-expanded={parts.length > 0 ? shown : undefined}
              aria-controls={parts.length > 0 ? listId : undefined}
              onClick={(event) => {
                if (parts.length === 0) {
                  onPick?.();
                  return;
                }
                if (shown) event.preventDefault();
                setPartOpen(part.id, !shown);
              }}
            >
              <span className="num">{part.number}</span>
              <span>{part.label}</span>
              {parts.length > 0 && (
                <svg
                  className="docs-toc-arrow"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M6 3.5 10.5 8 6 12.5" />
                </svg>
              )}
            </a>
            {parts.length > 0 && (
              <ol id={listId} className="docs-toc-sub" hidden={!shown}>
                {parts.map((entry) => (
                  <li key={entry.id}>
                    <a
                      href={`#${entry.id}`}
                      aria-current={
                        active === entry.id ? "location" : undefined
                      }
                      onClick={onPick}
                    >
                      <span className="num">{entry.number}</span>
                      <span>{entry.label}</span>
                    </a>
                  </li>
                ))}
              </ol>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Block({ block }: { block: PaperBlock }) {
  switch (block.kind) {
    case "title":
      return <h1>{block.text}</h1>;
    case "section":
      return <h2 id={block.id}>{block.text}</h2>;
    case "subsection":
      return <h3 id={block.id}>{block.text}</h3>;
    case "item":
      return <h4>{block.text}</h4>;
    case "p":
      return <p>{linked(block.text)}</p>;
    case "list":
      return (
        <ol className="docs-list">
          {block.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ol>
      );
    case "file":
      return <LinkCard />;
    case "tradeRow":
      return <TradeRowPreview />;
    case "fillExample":
      return <FillExample />;
    case "video":
      return <Clip />;
    case "graphic":
      return <MissingPiece />;
    case "lifecycle":
      return <TokenLifecycle />;
    case "fees":
      return <FeeModel />;
    case "preview":
      return <Preview page={block.page} />;
  }
}

/**
 * A paragraph's text, with the paper's linked words as links (`PAPER_LINKS`;
 * the user, 2026-12-01: "cosign.co make this a link"): each opens in a new
 * tab that can't reach back into the page. Text without such words comes
 * back as it is.
 */
function linked(text: string): ReactNode {
  for (const { words, href } of PAPER_LINKS) {
    const at = text.indexOf(words);
    if (at < 0) continue;
    return (
      <>
        {linked(text.slice(0, at))}
        <a
          className="docs-link"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {words}
        </a>
        {linked(text.slice(at + words.length))}
      </>
    );
  }
  return text;
}

/** How long the card says "Copied" after a copy. */
const COPIED_MS = 1800;

/**
 * The link the paper's opening asks to share with an agent: Bench's public
 * README (`README_LINK`; the user's link since 2026-12-01, "The link comes
 * here soon." from round 9 until then, a file before). The card shows the
 * address itself and opens it in a new tab, and beside it stands a button
 * that copies it (the user, 2026-12-01: "there should be a sign to copy
 * link"), since passing the link on is what the card is for. A browser that
 * won't copy changes nothing: the address is on the card to copy by hand.
 */
function LinkCard() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(README_LINK);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <div className="docs-file">
      <a
        className="docs-file-link"
        href={README_LINK}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${README_LINK}: Bench's README on GitHub, opens in a new tab`}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M10 14a4.5 4.5 0 0 0 6.36 0l3-3a4.5 4.5 0 0 0-6.36-6.36l-1.5 1.5" />
          <path d="M14 10a4.5 4.5 0 0 0-6.36 0l-3 3a4.5 4.5 0 0 0 6.36 6.36l1.5-1.5" />
        </svg>
        <span>{README_LINK}</span>
      </a>
      <button
        type="button"
        className={copied ? "docs-file-copy is-copied" : "docs-file-copy"}
        onClick={copy}
        aria-label={copied ? "Link copied" : "Copy the link"}
      >
        {copied ? (
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="m4.5 10.25 3.25 3.25 7.75-7.75" />
          </svg>
        ) : (
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <rect x="6.5" y="6.5" width="9" height="9" rx="1.5" />
            <path d="M4 12.5V5.75C4 4.78 4.78 4 5.75 4h6.75" />
          </svg>
        )}
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

/** The paper's "ANSEM VIDEO": the clip's first 20 seconds (public/media/), played with sound when the reader starts it. */
function Clip() {
  return (
    <figure className="docs-video">
      <video
        controls
        playsInline
        preload="metadata"
        poster={publicPath("/media/ansem-clip-poster.jpg")}
        width={1288}
        height={720}
        aria-label="Ansem on Market Bubble: the first 20 seconds"
      >
        <source src={publicPath("/media/ansem-clip.mp4")} type="video/mp4" />
      </video>
    </figure>
  );
}

/** Under the parts of How it works, a small working preview of the page each describes (docs/previews.tsx); Sign Up & Deposits has none since round 9. */
const PREVIEWS: Record<PreviewPage, ComponentType> = {
  connections: ConnectionsPreview,
  trade: TradePreview,
  tokenPage: TokenPagePreview,
  leaderboard: LeaderboardPreview,
  profile: ProfilePreview,
};

function Preview({ page }: { page: PreviewPage }) {
  const Page = PREVIEWS[page];
  return <Page />;
}
