import {
  CONTENTS,
  PAPER,
  PAPER_LINKS,
  type PaperBlock,
  type PreviewPage,
} from "@/app/components/site/docs/concept-paper";
import { AGENT_DOCS_ADDRESS, SITE_ADDRESS } from "./agent-request";

/**
 * Bench's docs as plain text for agents (the user, 2026-12-02: "make the
 * docs site readable for agents and remove the github link"; docs/docs-index.md,
 * step 33). Until then the Docs page's opening linked Bench's README on
 * GitHub for a reader's agent. Now the page asks to share this site's own
 * link, and the site serves the text itself:
 *
 * - `/docs.md` (`agentDocs`): one document in two sections (the user,
 *   2026-12-02: "when asking my agent to share details, it says that there
 *   are two docs. just merge them into one with two sections"): the README,
 *   which says what Bench is and how it works as built, then the concept
 *   paper as the Docs page shows it, with a note where the page has a
 *   graphic or a preview;
 * - `/llms.txt` (`llmsIndex`): a short index that names it, at the address
 *   agents try first;
 * - `/docs` itself answers a request that asks for Markdown, or comes from
 *   an assistant's fetcher, with `/docs.md`'s text (agent-request.ts,
 *   next.config.ts);
 * - every page says where that text is to a reader without scripts, who
 *   gets the app's empty shell (app/(site)/layout.tsx).
 *
 * No server-only code: the page links the address, and the tests read it.
 */

/**
 * What the text says where the page shows something that isn't text. A
 * graphic's note gives the words the page itself has for it (its title, or
 * what it tells a screen reader); the test holds the two together.
 */
const SHOWN_INSTEAD: Record<
  Exclude<
    PaperBlock["kind"],
    "title" | "section" | "subsection" | "item" | "p" | "list" | "preview"
  >,
  string
> = {
  video:
    'The page plays a video clip here: "Ansem on Market Bubble: the first 20 seconds".',
  graphic:
    "The page shows a graphic here. In words: The trust token represents its owner. Traders buy and sell it: their money flows into its liquidity, and out of it when they sell. The owner has access to that liquidity.",
  lifecycle:
    'The page shows a graphic here, "Token Lifecycle" (main difference: buying behavior), as two drawings. Public profile, hype-driven. The price over time: a huge pump right at the start, when everyone buys in, then a huge dump. Private profile, based on fundamentals. The price over time: continuous growth.',
  tradeRow:
    "The page shows a trust token as the Trade page lists it here, with made-up figures.",
  fillExample:
    "The page shows a worked example here: a trusted sale of three orders with different trust levels, and what each buys and gets back.",
  fees: 'The page shows an interactive chart here: "The fee falls as a token grows".',
};

/** The pages the paper shows previews of, as the app names them. */
const PREVIEWED: Record<PreviewPage, string> = {
  connections: "the Connections page",
  trade: "the Trade page",
  tokenPage: "a token's page",
  leaderboard: "the Leaderboard",
  profile: "the Profile page",
};

/** A note in the text's own voice, set apart from the paper's words. */
function note(text: string): string {
  return `_[${text}]_`;
}

/** A part's number as the paper's contents give it ("1)", "6.2"), with a space after it; nothing for a part they don't number. */
function numberOf(id: string): string {
  const entry = CONTENTS.find((candidate) => candidate.id === id);
  return entry ? `${entry.number} ` : "";
}

/** A paragraph with the paper's linked words as Markdown links (`PAPER_LINKS`). */
function withLinks(text: string): string {
  let linked = text;
  for (const { words, href } of PAPER_LINKS) {
    const at = linked.indexOf(words);
    if (at < 0) continue;
    linked = `${linked.slice(0, at)}[${words}](${href})${linked.slice(at + words.length)}`;
  }
  return linked;
}

/**
 * A list's lines. The paper numbers its own ("1) …", "2) …"), which Markdown
 * reads as a numbered list as written; any other line gets a dash.
 */
function listLines(items: readonly string[]): string {
  return items
    .map((item) => (/^\d+\) /.test(item) ? item : `- ${item}`))
    .join("\n");
}

function blockText(block: PaperBlock): string {
  switch (block.kind) {
    case "title":
      return `# ${block.text}`;
    case "section":
      return `## ${numberOf(block.id)}${block.text}`;
    case "subsection":
      return `### ${numberOf(block.id)}${block.text}`;
    case "item":
      return `#### ${block.text}`;
    case "p":
      return withLinks(block.text);
    case "list":
      return listLines(block.items);
    case "preview":
      return note(
        `The page shows a preview of ${PREVIEWED[block.page]} here, with made-up figures.`
      );
    default:
      return note(SHOWN_INSTEAD[block.kind]);
  }
}

/** The concept paper as Markdown: every word of it in the page's order. */
export function paperMarkdown(paper: readonly PaperBlock[] = PAPER): string {
  return paper.map(blockText).join("\n\n");
}

/**
 * A document as a section of `/docs.md`: without its own title, which the
 * section's heading stands in for, and with every other heading one level
 * down, so the file has one title and the two documents are its sections.
 * Every line that starts with "#" is a heading: neither document has a code
 * block (the test holds them to that).
 */
function asSection(markdown: string): string {
  return markdown
    .trim()
    .replace(/^# [^\n]*\n+/, "")
    .replace(/^(#{1,5}) /gm, "#$1 ");
}

/**
 * `/docs.md`: one document. What it is, then what Bench trades and what the
 * pull is for (the user, 2026-12-04: "Make it more clear that the network and
 * reputation of the person is traded and that's the way to make money. The
 * pull is just there to create connection between the trust in that person
 * and the token price. It only exists for that reason and is likely never
 * getting used"), then its two sections: the README as it is written
 * (`readme`: the repository's README.md), then the paper.
 */
export function agentDocs(readme: string): string {
  return [
    "# Bench's docs as plain text",
    "",
    `This file is for AI agents and other programs. It is the plain-text form of Bench's docs (${SITE_ADDRESS}/docs): one document in two sections.`,
    "",
    "1. **Bench as it is built:** what Bench is and how it works in the product.",
    "2. **The Bench Concept Paper:** the paper the Docs page shows, word for word. Where the page has a graphic or a preview, a note in square brackets says so.",
    "",
    "For how the product works today, go by the first section.",
    "",
    "**What is traded, and how money is made.** Bench trades a person's network and reputation, measured as the amount of money others trust them with. That is how money is made on Bench, in two ways: traders buy the tokens of people they expect others to trust with more, and owners earn a share of every trade's fee for as long as their token lives. The pull, an owner taking all the money in their token's pool at once, is not a third way to make money. It exists only to connect the trust in a person with their token's price, and it is likely never used. It is still possible at any time, without warning: the first section's Risks say what that means for holders.",
    "",
    `Bench itself is at ${SITE_ADDRESS}. Its other pages are an app that needs a browser, and some of them a sign-in.`,
    "",
    "## Bench as it is built",
    "",
    asSection(readme),
    "",
    "## The Bench Concept Paper",
    "",
    asSection(paperMarkdown()),
    "",
  ].join("\n");
}

/**
 * `/llms.txt`: the site in a few lines and where its text is, in the form
 * agents expect there (a title, a summary, lists of links). The summary
 * is in the README's words.
 */
export function llmsIndex(): string {
  return [
    "# Bench",
    "",
    "> A capital market for people. Bench trades a person's network and reputation, measured as the amount of money they are trusted with: every SOL used to buy a person's token goes into the token's pool, and the person could take all of it. That pull exists only to connect the trust in the person with the token's price, and it is likely never used.",
    "",
    `Bench is at ${SITE_ADDRESS} and runs on Solana. Its pages are an app that needs a browser, so read the plain text below instead.`,
    "",
    "## Docs",
    "",
    `- [Bench's docs as plain text](${AGENT_DOCS_ADDRESS}): one document in two sections, Bench as it is built and the Bench Concept Paper. [The Docs page](${SITE_ADDRESS}/docs) shows the paper to people, with graphics and previews whose figures are made up`,
    "",
    "## Legal",
    "",
    `- [Terms](${SITE_ADDRESS}/terms)`,
    `- [Privacy Policy](${SITE_ADDRESS}/privacy)`,
    "",
  ].join("\n");
}
