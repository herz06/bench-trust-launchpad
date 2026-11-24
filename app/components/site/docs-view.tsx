"use client";

import { useEffect, useState, type ComponentType } from "react";
import { publicPath } from "@/app/lib/public-path";
import { AppShell } from "./app-shell";
import {
  CONTENTS,
  PAPER,
  type PaperBlock,
  type PreviewPage,
} from "./docs/concept-paper";
import { FeeModel } from "./docs/fee-model";
import { MissingPiece } from "./docs/missing-piece";
import {
  ConnectionsPreview,
  LeaderboardPreview,
  ProfilePreview,
  SignUpPreview,
  TokenPagePreview,
  TradePreview,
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
        <Contents active={active} />
      </nav>
      <article className="docs-body">
        <Block block={title} />
        <details
          className="docs-toc-phone"
          open={contentsOpen}
          onToggle={(event) => setContentsOpen(event.currentTarget.open)}
        >
          <summary>Contents</summary>
          <Contents active={active} onPick={() => setContentsOpen(false)} />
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
      for (const { id } of CONTENTS) {
        const top = document.getElementById(id)?.getBoundingClientRect().top;
        if (top !== undefined && top <= readingLine && top > highest) {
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

/** The paper's table of contents, as written, each a link to its part. */
function Contents({
  active,
  onPick,
}: {
  active: string | null;
  onPick?: () => void;
}) {
  return (
    <ol className="docs-toc-list">
      {CONTENTS.map((entry) => (
        <li key={entry.id} className={entry.number.includes(".") ? "sub" : ""}>
          <a
            href={`#${entry.id}`}
            aria-current={active === entry.id ? "location" : undefined}
            onClick={onPick}
          >
            <span className="num">{entry.number}</span>
            <span>{entry.label}</span>
          </a>
        </li>
      ))}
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
      return <p>{block.text}</p>;
    case "list":
      return (
        <ol className="docs-list">
          {block.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ol>
      );
    case "file":
      return <FileCard />;
    case "video":
      return <Clip />;
    case "graphic":
      return <MissingPiece />;
    case "fees":
      return <FeeModel />;
    case "preview":
      return <Preview page={block.page} />;
  }
}

/** The file the paper's opening asks to download and give to an agent: its place until the user's file comes. */
function FileCard() {
  return (
    <div className="docs-file">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 2.75h8.5L19 7.25v14H6Z" />
        <path d="M14.5 2.75v4.5H19M9.5 12.5h6M9.5 16h6" />
      </svg>
      <span>The file comes here soon.</span>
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

/** Under each part of How it works, a small working preview of the page it describes (docs/previews.tsx). */
const PREVIEWS: Record<PreviewPage, ComponentType> = {
  signUp: SignUpPreview,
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
