import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { pointAt } from "@/app/lib/docs/line-point";
import { CONTENTS, PAPER, PAPER_LINKS } from "./concept-paper";

/**
 * The Docs page's opening and its graphics (concept-paper.ts, docs-view.tsx).
 * Since 2026-12-02 the opening asks to share this site's own link with the
 * reader's agent, and the card that linked Bench's README on GitHub is gone
 * (docs/docs-index.md, step 33); what an agent then reads is tested in
 * app/lib/docs/agent-text.test.ts.
 *
 *   bun test app/components/site/docs/concept-paper.test.ts
 */

const SITE = path.resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(path.join(SITE, file), "utf8");

describe("the Docs page's opening", () => {
  test("asks to share this site's link, and the Summary follows it at once", () => {
    // The user, 2026-12-02: "the text wll then go the link of this site with your clanker".
    const opening = PAPER[1];
    expect(opening.kind === "p" && opening.text).toBe(
      "This paper is entirely written by hand. For a polished and interactive introduction to Bench, share the link of this site with your clanker."
    );
    const next = PAPER[2];
    expect(next.kind === "section" && next.id).toBe("summary");
  });

  test("the card that linked the README on GitHub is gone: from the paper, the page and the stylesheet", () => {
    expect(PAPER.map((block): string => block.kind)).not.toContain("file");
    const page = read("docs-view.tsx");
    const paper = read("docs/concept-paper.ts");
    for (const source of [page, paper]) {
      expect(source).not.toContain("github.com");
      expect(source).not.toContain("README_LINK");
    }
    expect(page).not.toContain("LinkCard");
    // Nothing on the page writes to the clipboard any more.
    expect(page).not.toContain("clipboard");
    expect(read("../../(site)/bench.css")).not.toContain(".docs-file");
  });

  test("the paper's first line on the page is one link to the docs as plain text", () => {
    const page = read("docs-view.tsx");
    const body = page.slice(page.indexOf('<article className="docs-body">'));
    const link = body.indexOf('<a className="docs-agent" href={AGENT_DOCS_ADDRESS}>');
    // Before the title: the first thing an agent reads of the paper.
    expect(link).toBeGreaterThan(0);
    expect(link).toBeLessThan(body.indexOf("<Block block={title} />"));
    expect(page.match(/className="docs-agent"/g)).toHaveLength(1);
    // An agent the rules don't know reads this page, so the line says the
    // text holds more than it, the README too, and gives the address in its
    // words (the user, 2026-12-02: "README plus paper is good for agents, as
    // long as they get both").
    const words = body
      .slice(link, body.indexOf("</a>", link))
      .replace(/\s+/g, " ");
    expect(words).toContain(
      "how Bench works as built, and this paper, as plain text at {AGENT_DOCS_ADDRESS}"
    );
    // Out of sight, and in sight once the keyboard is on it.
    const css = read("../../(site)/bench.css");
    expect(css).toMatch(/\.docs-agent\{[^}]*clip-path:inset\(50%\)/);
    expect(css).toMatch(/\.docs-agent:focus\{[^}]*clip-path:none/);
  });
});

describe("the Docs page's own graphics", () => {
  test("the contents name a part's own parts in the order they stand on the page", () => {
    // The user, 2026-12-01: "All or Nothing and Connections are in the wrong place in the table of
    // content and need to be exchnaged": the PDF's contents had them the other way round than its text.
    const onPage = PAPER.flatMap((block) =>
      block.kind === "section" || block.kind === "subsection" ? [block.id] : []
    );
    const listed = CONTENTS.map((entry) => entry.id);
    expect(listed).toEqual(onPage.filter((id) => listed.includes(id)));
    const design = CONTENTS.filter((entry) => entry.number.startsWith("7."));
    expect(design.map((entry) => `${entry.number} ${entry.label}`)).toEqual([
      "7.1 Establishing the trust level",
      "7.2 Connections",
      "7.3 All or Nothing",
      "7.4 Trading & Price Discovery",
    ]);
  });

  test("the token lifecycle stands once, under Preserving Privacy, between the two paragraphs the user named", () => {
    // The user, 2026-12-01: "a new graphic in preserving privacy, between
    // following and On Bench".
    const at = PAPER.flatMap((block, index) =>
      block.kind === "lifecycle" ? [index] : []
    );
    expect(at).toHaveLength(1);
    const before = PAPER[at[0] - 1];
    const after = PAPER[at[0] + 1];
    expect(before.kind === "p" && before.text).toEndWith(
      "doesn’t have a big following."
    );
    expect(after.kind === "p" && after.text).toStartWith("On Bench, ");
    // And inside that part of the paper, not the next.
    const sections = PAPER.flatMap((block, index) =>
      block.kind === "section" ? [{ id: block.id, index }] : []
    );
    const part = sections.filter(({ index }) => index < at[0]).at(-1);
    expect(part?.id).toBe("preserving-privacy");
  });

  test("the token lifecycle says what the user asked it to say, of each launch its own", () => {
    const source = read("docs/token-lifecycle.tsx");
    // Its headline, and under it what the user called the main difference.
    expect(source).toContain('<b id="docs-life-title">Token Lifecycle</b>');
    expect(source).toContain("<small>Main difference: buying behavior</small>");
    // Under each drawing stands what the buying is based on, by itself, at the left
    // ("remove Buying behavior on both sides and place hype etc and fundamentals etc. where they were").
    expect(source).toContain('<p className="docs-life-row">{launch.behavior}</p>');
    expect(source).not.toMatch(/<d[ltd]\b|>Buying behavior</);
    // Each drawing is named for a screen reader by what it shows.
    expect(source).toContain("aria-label={launch.shows}");
    // The two launches, in the order they stand side by side: the public one first.
    const publicAt = source.indexOf('key: "public"');
    const privateAt = source.indexOf('key: "private"');
    expect(publicAt).toBeGreaterThan(0);
    expect(privateAt).toBeGreaterThan(publicAt);
    const publicPart = source.slice(publicAt, privateAt);
    const privatePart = source.slice(
      privateAt,
      source.indexOf("];", privateAt)
    );
    // Public: a huge pump right at the start, because everyone buys in, then a huge dump; bought on hype
    // ("Based on hype -> Hype-driven", the user, 2026-12-01).
    expect(publicPart).toContain('title: "Public profile"');
    expect(publicPart).toContain('behavior: "Hype-driven"');
    expect(publicPart).toContain(
      "a huge pump right at the start, when everyone buys in, then a huge dump."
    );
    expect(publicPart).not.toMatch(/fundamentals|growth/i);
    // Private: continuous growth; bought on fundamentals.
    expect(privatePart).toContain('title: "Private profile"');
    expect(privatePart).toContain('behavior: "Based on fundamentals"');
    expect(privatePart).toContain("The price over time: continuous growth.");
    expect(privatePart).not.toMatch(/hype|pump|dump/i);
    // No words stand on the drawings any more ("remove the continuous growth, huge pump and huge dump").
    expect(source.slice(publicAt)).not.toMatch(
      /Huge pump|Huge dump|Continuous growth|marks/
    );
    expect(source).not.toContain("docs-life-mark");
  });

  test("two small round pictures sit on each line: Ansem's and Trump's down the public profile's dump, TT twice at the start of the private one's rise", () => {
    const source = read("docs/token-lifecycle.tsx");
    const launches = source.slice(source.indexOf("const LAUNCHES"));
    const privateAt = launches.indexOf('key: "private"');
    const publicPart = launches.slice(0, privateAt);
    const privatePart = launches.slice(
      privateAt,
      launches.indexOf("];", privateAt)
    );
    // Public: two of the four pictures the user gave, in their order, each a file of the site's own
    // (the user, 2026-12-02: "remove the friend tech and believe logo circles").
    const pictures = [
      ...publicPart.matchAll(
        /\{ at: \d+, picture: `\$\{PICTURES\}([a-z]+\.webp)` \}/g
      ),
    ].map((match) => match[1]);
    expect(pictures).toEqual(["ansem.webp", "trump.webp"]);
    // The two taken away are gone from the site's files too.
    for (const gone of ["believe.webp", "friendtech.webp"])
      expect(
        existsSync(
          path.resolve(
            import.meta.dir,
            "../../../../public/media/lifecycle",
            gone
          )
        )
      ).toBe(false);
    expect(source).toContain('const PICTURES = "/media/lifecycle/";');
    for (const picture of pictures) {
      const file = path.resolve(
        import.meta.dir,
        "../../../../public/media/lifecycle",
        picture
      );
      expect(existsSync(file)).toBe(true);
      // Small: a picture shown at 28 px.
      expect(statSync(file).size).toBeLessThan(8_000);
    }
    expect(publicPart).not.toContain("token:");
    // Private: two trust tokens, each drawn by the app's own circle, which holds "TT" alone
    // (the first two letters of its name, on the token's colour; the user, 2026-12-02: "remove
    // two TT circles from the privacy graphic").
    expect(privatePart.match(/\{ at: \d+, token: "TT \d+" \}/g)).toHaveLength(
      2
    );
    expect(privatePart).not.toContain("picture");
    expect(source).toContain('<Avatar handle={token.token} size="sm" />');

    // "place the four images in the privacy design on the token graph": each is centred on its line,
    // at the line's own point for its moment.
    expect(source).toContain(
      "const point = pointAt(launch.line, token.at);"
    );
    expect(source).toContain("left: share(point.x, WIDTH),");
    expect(source).toContain("top: share(point.y, HEIGHT),");
    const width = Number(source.match(/const WIDTH = (\d+);/)?.[1]);
    const height = Number(source.match(/const HEIGHT = (\d+);/)?.[1]);
    const placed = [publicPart, privatePart].map((part) => {
      const line = part.match(/line:\s*"([^"]+)"/)?.[1] ?? "";
      return [...part.matchAll(/\{ at: (\d+), /g)].map((match) =>
        pointAt(line, Number(match[1]))
      );
    });
    const [onPublic, onPrivate] = placed;
    expect(onPublic).toHaveLength(2);
    expect(onPrivate).toHaveLength(2);
    for (const points of placed) {
      for (const point of points) {
        expect(point.x).toBeGreaterThan(0);
        expect(point.x).toBeLessThan(width);
        expect(point.y).toBeGreaterThan(0);
        expect(point.y).toBeLessThan(height);
      }
      // Left to right, and no picture on another: on a phone the drawing is about 300 px wide and
      // 150 px high, and a picture 28 px across.
      for (let i = 1; i < points.length; i++) {
        expect(points[i].x).toBeGreaterThan(points[i - 1].x);
        const apart = Math.hypot(
          points[i].x - points[i - 1].x,
          ((points[i].y - points[i - 1].y) * 150) / height
        );
        expect(apart).toBeGreaterThan(34);
      }
    }
    // Public: where Believe's and friend.tech's stood (the user, 2026-12-02: "place the ansem and
    // trump circles where those two were"), past the peak and down the dump.
    const moments = (part: string) =>
      [...part.matchAll(/\{ at: (\d+), /g)].map((match) => Number(match[1]));
    expect(moments(publicPart)).toEqual([66, 113]);
    const publicLine = (publicPart.match(/line:\s*"([^"]+)"/)?.[1] ?? "")
      .match(/-?\d+(?:\.\d+)?/g)
      ?.map(Number) as number[];
    let peakX = 0;
    let peakY = Infinity;
    for (let i = 0; i < publicLine.length; i += 2)
      if (publicLine[i + 1] < peakY) [peakX, peakY] = [publicLine[i], publicLine[i + 1]];
    expect(onPublic[0].x).toBeGreaterThan(peakX);
    // Private: at the start of the rise (the user: "place the two remaining ones at the start of
    // the curve"), both in its first fifth, and up it.
    for (const point of onPrivate) expect(point.x).toBeLessThan(width / 5);
    expect(onPublic[1].y).toBeGreaterThan(onPublic[0].y);
    expect(onPrivate[1].y).toBeLessThan(onPrivate[0].y);
    // Decoration to a screen reader, and loaded as the build serves public/.
    expect(source).toContain(
      '<span className="docs-life-tokens" aria-hidden="true">'
    );
    expect(source).toContain("src={publicPath(token.picture)}");
    expect(source).toContain('alt=""');
  });

  test("the public line pumps at the start and dumps, and the private line only rises", () => {
    const source = read("docs/token-lifecycle.tsx");
    // Each line's points as its path names them. In a drawing y grows downward: a lower y is a higher price.
    const lines = [...source.matchAll(/line:\s*"([^"]+)"/g)].map((match) => {
      const numbers = (match[1].match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
      expect(numbers.length % 2).toBe(0);
      const points: { x: number; y: number }[] = [];
      for (let i = 0; i < numbers.length; i += 2)
        points.push({ x: numbers[i], y: numbers[i + 1] });
      return points;
    });
    expect(lines).toHaveLength(2);
    const width = Number(source.match(/const WIDTH = (\d+);/)?.[1]);
    const height = Number(source.match(/const HEIGHT = (\d+);/)?.[1]);
    expect(width).toBeGreaterThan(0);
    for (const line of lines) {
      // From the drawing's left edge to its right, never back in time, and inside the drawing.
      expect(line[0].x).toBe(0);
      expect(line.at(-1)?.x).toBe(width);
      for (let i = 1; i < line.length; i++)
        expect(line[i].x).toBeGreaterThanOrEqual(line[i - 1].x);
      for (const point of line) {
        expect(point.y).toBeGreaterThanOrEqual(0);
        expect(point.y).toBeLessThanOrEqual(height);
      }
    }
    const [publicLine, privateLine] = lines;
    // Public: its highest price comes right at the beginning ("make the pump for public profiles right at
    // the beginning, so earlier": inside the first tenth) and towers over the start, and it ends no higher than it began.
    const peak = publicLine.reduce((a, b) => (b.y < a.y ? b : a));
    expect(peak.x).toBeLessThan(width / 10);
    expect(publicLine[0].y - peak.y).toBeGreaterThan(100);
    expect(publicLine.at(-1)?.y).toBeGreaterThanOrEqual(publicLine[0].y);
    // Private: no point lower than the one before it, and its end far above its start.
    for (let i = 1; i < privateLine.length; i++)
      expect(privateLine[i].y).toBeLessThanOrEqual(privateLine[i - 1].y);
    expect(privateLine[0].y - (privateLine.at(-1)?.y ?? 0)).toBeGreaterThan(60);
  });

  test("the lifecycle's lines wear their own pair of colours, the site's fall and rise in the light theme, and its words a text colour", () => {
    const css = read("../../(site)/bench.css");
    expect(css).toContain(
      ".docs-life-panel.is-public .line{stroke:var(--life-public)}"
    );
    expect(css).toContain(
      ".docs-life-panel.is-private .line{stroke:var(--life-private)}"
    );
    // The light theme's pair is the site's fall and rise; the dark theme's is its own
    // (theme-tokens.test.ts holds it to its contrast).
    const value = (name: string) =>
      css.match(new RegExp(`\\s${name}:(#[0-9A-Fa-f]{6});`))?.[1];
    expect(value("--life-public")).toBe(value("--down"));
    expect(value("--life-private")).toBe(value("--up"));
    const worded = css.match(/\.docs-life-(title|axis|row)\{[^}]*\}/g);
    // The titles, the axes' names, the word under each drawing.
    expect(worded).toHaveLength(3);
    for (const rule of worded ?? [])
      expect(rule).toMatch(/[;{]color:var\(--ink(60)?\)/);
    expect(css).not.toContain("docs-life-mark");
  });

  test("the graphic with the arrows names the Trust Token with a capital T", () => {
    // The user, 2026-12-01: "the T for Token should be capital in the graphic with the arrows".
    const source = read("docs/missing-piece.tsx");
    expect(source).toContain('{ key: "token", label: "Trust Token" }');
    expect(source).not.toContain('"Trust token"');
  });

  test("in that graphic, the traders' arrow points at the Trust Token alone", () => {
    // The user, 2026-12-01: "the arrow from traders to trust token should only
    // go to the trust token not double sided".
    const source = read("docs/missing-piece.tsx");
    const start = source.indexOf("// Traders buy and sell the token");
    expect(start).toBeGreaterThan(0);
    const edge = source.slice(start, source.indexOf("\n    },\n", start));
    // One head, at the token's right edge, pointing left at it.
    expect(edge.match(/direction:/g)).toHaveLength(1);
    expect(edge).toContain(
      '{ x: middleRight + gap, y: y.top, direction: "left" }'
    );
    // No head at the traders' end: the line starts at their box, with no room left for one.
    expect(edge).toContain("path: `M${x.right} ${sideTop}V");
    // The arrow between the token and its liquidity keeps both of its heads.
    const flow = source.slice(
      source.indexOf("// What they pay flows into the liquidity")
    );
    expect(
      flow.slice(0, flow.indexOf("\n    },\n")).match(/direction:/g)
    ).toHaveLength(2);
  });
});

/** All the text the page shows of the paper, in its order. */
const TEXT = PAPER.flatMap((block) =>
  "text" in block ? [block.text] : "items" in block ? block.items : []
).join("\n");

describe("the paper's text after the user's edits of 2026-12-01", () => {
  // "here are a few more changes to the docs, just text": their list, line by
  // line, as what stood there and what stands there now.
  const REWORDED: [was: string, is: string][] = [
    ["Assets on Bench are tied", "Tokens launched on Bench are tied"],
    [
      "While we had an opportunity-first approach",
      "became obvious: Where we had an opportunity-first approach",
    ],
    [
      "on its head made sense and is how we progressed",
      "Flipping this script on its head is how we progressed",
    ],
    [
      "and make them quantifiable",
      "to create stronger signals. The most obvious implementation",
    ],
    [
      "trust another person with money",
      // That sentence is cut since the user's list of 2026-12-02: the words that stand there now.
      "but it could also mean a lot of different things.",
    ],
    [
      "would be trusted with a person that way",
      "adding up all capital that is trusted with a person, the total",
    ],
    [
      "saying that the person is traded",
      "saying that the person itself is traded is an accurate description.",
    ],
    [
      "pump.fun is perfectly designed for trading assets backed by attention",
      "have a small lifecycle. Attention starts at zero",
    ],
    [
      "and the price of the asset.",
      "is trusted with and the price of the token. This is solved",
    ],
    ["The more money going into", "The more money goes into buying the token"],
    [
      "which has a mutual interest",
      "person grows, which aligns the interests of both parties.",
    ],
    [
      "It is open from the owner’s first connection",
      "It remains open until the token owner decides to close it.",
    ],
    [
      "only restricted to a person’s connections",
      "a presale that is only open to a person’s connections",
    ],
    [
      "this setup for trust tokens to exist",
      "the first one that allows this setup to exist.",
    ],
    [
      "stays hidden to others. The orders",
      "This limit stays hidden to others during the sale. The orders",
    ],
    [
      "Pulling the liquidity can have terrible social and economical consequences",
      "understood by everyone before launching a token.",
    ],
    [
      "For extended security",
      "Bench asks everybody who launches a trust token to enable 2FA on their X account.",
    ],
  ];

  test("each reworded passage reads as the user wrote it, once, and its old wording is gone", () => {
    expect(REWORDED).toHaveLength(17);
    for (const [was, is] of REWORDED) {
      expect(TEXT).not.toContain(was);
      expect([is, TEXT.split(is).length - 1]).toEqual([is, 1]);
    }
    expect(TEXT).not.toContain("urges");
    expect(TEXT).not.toContain("pump.fun is");
  });

  test("the passages that were cut end where a sentence ends", () => {
    // A cut leaves no doubled space and no space before a full stop.
    expect(TEXT).not.toMatch(/ {2}| \./);
    for (const block of PAPER)
      if (block.kind === "p") {
        expect(block.text).toBe(block.text.trim());
        // A paragraph ends as a sentence does (three end with a colon, before what they announce).
        expect(block.text).toMatch(/[.?!:”"]$/);
        expect(block.text[0]).toBe(block.text[0].toUpperCase());
      }
  });

  test("Preserving Privacy starts with today's only way to launch: its first paragraph is gone", () => {
    const at = PAPER.findIndex(
      (block) => block.kind === "section" && block.id === "preserving-privacy"
    );
    const first = PAPER[at + 1];
    expect(first.kind === "p" && first.text).toStartWith(
      "Today, the only way to personally launch a token is by doing it publicly"
    );
    expect(TEXT).not.toContain("In crypto, there is hardly a bigger mistake");
    expect(TEXT).not.toContain("images of their cat");
    expect(TEXT).not.toContain("the reputation it has today");
  });

  test("Trust Tokens starts with the Trade row, and the supply's two sentences open the paragraph under it", () => {
    const at = PAPER.findIndex(
      (block) => block.kind === "section" && block.id === "trust-tokens"
    );
    expect(PAPER[at + 1].kind).toBe("tradeRow");
    const first = PAPER[at + 2];
    expect(first.kind === "p" && first.text).toStartWith(
      "Every trust token has a supply of 21 million. The token is not mintable, the liquidity is unlocked. A trust token is minted with a user’s first connection, which automatically opens the trusted sale."
    );
    // The two sentences in front of them are gone, and the two that stayed stand once.
    expect(TEXT).not.toContain("Every person signing up on Bench");
    expect(TEXT).not.toContain("numbered in the order that people sign up");
    expect(
      TEXT.split("Every trust token has a supply of 21 million.")
    ).toHaveLength(2);
    expect(
      TEXT.split("The token is not mintable, the liquidity is unlocked.")
    ).toHaveLength(2);
  });

  test("cosign.co is a link in the text, the paper's only one, and opens in a new tab", () => {
    expect(PAPER_LINKS).toEqual([
      { words: "cosign.co", href: "https://cosign.co" },
    ]);
    for (const { words, href } of PAPER_LINKS) {
      // Its words stand once in the text, in a paragraph, so they are a link exactly once.
      expect(TEXT.split(words)).toHaveLength(2);
      expect(
        PAPER.filter(
          (block) => block.kind === "p" && block.text.includes(words)
        )
      ).toHaveLength(1);
      const url = new URL(href);
      expect(url.protocol).toBe("https:");
      expect([url.username, url.password, url.search, url.hash]).toEqual([
        "",
        "",
        "",
        "",
      ]);
      // The link goes where its words say.
      expect(url.hostname).toBe(words);
    }
    expect(TEXT).toContain("at the launch of Cosign (cosign.co), one flaw");
    const source = read("docs-view.tsx");
    // Every paragraph's text goes through the linking, and nothing else makes a paragraph.
    expect(source).toContain("return <p>{linked(block.text)}</p>;");
    expect(source).not.toContain("<p>{block.text}</p>");
    const start = source.indexOf("function linked(");
    const linking = source.slice(start, source.indexOf("\n}\n", start));
    expect(linking).toContain("for (const { words, href } of PAPER_LINKS)");
    expect(linking).toContain("href={href}");
    expect(linking).toContain('target="_blank"');
    expect(linking).toContain('rel="noopener noreferrer"');
    // What stands before and after the words is linked on in turn, so nothing of the text is lost.
    expect(linking).toContain("{linked(text.slice(0, at))}");
    expect(linking).toContain("{linked(text.slice(at + words.length))}");
    expect(linking).toContain("{words}");
    expect(read("../../(site)/bench.css")).toMatch(
      /\.docs-link\{color:var\(--teal-text\);text-decoration:underline/
    );
  });
});

describe("the worked example under Trusted Sale, after the user's edits of 2026-12-01", () => {
  const example = read("docs/fill-example.tsx");
  /** What the component shows: its code without its comments. */
  const shown = example.replace(/\/\*\*[\s\S]*?\*\//g, "");

  test("the line under its headline, its opening paragraph, its table and the table's note are gone", () => {
    // "In SOL, for a token that starts at 100 SOL -> delete this"
    expect(shown).not.toContain("for a token that starts at");
    expect(shown).not.toContain("<small>In SOL");
    // "Ben, Ana and Cleo are connections of the token owner. ... remove this"
    expect(shown).not.toContain("are connections of the token");
    expect(shown).not.toContain("which nobody else sees");
    // "Order Bought Back Tokens Average price ... remove this"
    expect(shown).not.toMatch(/<table|<thead|<tbody|<th\b|<td\b/);
    expect(shown).not.toContain("Average price");
    expect(shown).not.toContain("pays less on");
    // No paragraph is left in it, and none of the styles of what went.
    expect(shown).not.toMatch(/<p\b/);
    const css = read("../../(site)/bench.css");
    expect(css).not.toContain("docs-fill-table");
    expect(css).not.toContain("docs-fill-note");
    expect(css).not.toContain(".docs-fill-head small");
  });

  test("its headline, its lanes and its steps in words stand as they did", () => {
    expect(shown).toContain("<b>Example: three orders in one Trusted Sale</b>");
    expect(shown.match(/className="docs-fill-lanes"/g)).toHaveLength(1);
    // The lanes are one picture for a screen reader, named by what the sale does.
    expect(shown).toContain('role="img"');
    expect(shown).toContain(
      "aria-label={`The sale fills from 0 to ${EXAMPLE_TOTAL} SOL."
    );
    // Four steps: the three stretches of the fill, then the launch.
    expect(shown.match(/className="docs-fill-steps"/g)).toHaveLength(1);
    expect(shown.match(/<li>/g)).toHaveLength(4);
    expect(shown).toContain("<b>The launch</b> buys with {EXAMPLE_TOTAL} SOL:");
    // Under Trusted Sale, once.
    const at = PAPER.flatMap((block, index) =>
      block.kind === "fillExample" ? [index] : []
    );
    expect(at).toHaveLength(1);
    const heading = PAPER.slice(0, at[0])
      .reverse()
      .find((block) => block.kind === "subsection");
    expect(heading?.kind === "subsection" && heading.id).toBe("trusted-sale");
  });
});

describe("the paper's text after the user's third list of 2026-12-01", () => {
  // "more changes": its lines on the text, as what stood there and what
  // stands there now.
  const REWORDED_AGAIN: [was: string, is: string][] = [
    [
      "through trading fees every 30-60 days",
      "from pulling the liquidity every 30-60 days through trading fees.",
    ],
    [
      "a variety of things to do exactly that",
      "To make money. And there are a variety of ways to do that: every trust token",
    ],
    [
      "price of the asset class",
      "nobody knows what the correct price of an asset is, and price finding",
    ],
    [
      "unpeg the connection between asset price and trust level",
      "which would unpeg the asset price from the trust level and would kill",
    ],
    [
      "gets their own Meteora DLMM Pro pool and",
      "Every trust token is tradable on all major trading terminals.",
    ],
    [
      "One trading risk is",
      "Risks increase when the token price changes very fast",
    ],
    [
      "Bench makes investing in people possible in the first place",
      "This doesn’t just apply to start-ups. Right now, someone who spots",
    ],
    [
      "Bench allows every person",
      "Bench enables every person with an internet connection to profit",
    ],
    [
      "add value to this world",
      "find a new way to create and add value. I am very optimistic",
    ],
    [
      "reward moral behavior",
      "Trust tokens introduce a way to financially reward behavior.",
    ],
  ];

  test("each of its ten passages reads as the user wrote it, once, and its old wording is gone", () => {
    expect(REWORDED_AGAIN).toHaveLength(10);
    for (const [was, is] of REWORDED_AGAIN) {
      expect(TEXT).not.toContain(was);
      expect([is, TEXT.split(is).length - 1]).toEqual([is, 1]);
    }
    // "price of the asset class is -> price of an asset is": the passage the
    // second list left standing.
    expect(TEXT).not.toContain("price of the asset");
    // The paragraph it opens with a new sentence is a paragraph of its own, as it was.
    expect(
      PAPER.filter(
        (block) =>
          block.kind === "p" &&
          block.text.startsWith("This doesn’t just apply to start-ups. ")
      )
    ).toHaveLength(1);
    expect(
      PAPER.filter(
        (block) =>
          block.kind === "p" &&
          block.text ===
            "Every trust token is tradable on all major trading terminals."
      )
    ).toHaveLength(1);
  });

  test("the fee model's heading no longer says where the fee goes after a pull", () => {
    // "Back to 1.50% after a pull -> delete this"
    const model = read("docs/fee-model.tsx").replace(/\/\*\*[\s\S]*?\*\//g, "");
    expect(model).not.toContain("after a pull");
    expect(model).not.toContain("START_FEE_BPS");
    // Its headline stands, alone in its head.
    const head = model.slice(
      model.indexOf('<div className="docs-fees-head">'),
      model.indexOf('<p className="docs-fees-now"')
    );
    expect(head).toContain(
      '<b id="docs-fees-title">The fee falls as a token grows</b>'
    );
    expect(head).not.toContain("<small");
    expect(read("../../(site)/bench.css")).not.toContain(
      ".docs-fees-head small"
    );
  });
});

describe("the paper's text after the user's list of 2026-12-02", () => {
  // "apply these changes ... the other is just text": what stood there, and
  // what stands there now (for a cut passage, the words around the cut).
  const EDITED: [was: string, is: string][] = [
    [
      "All these assets failed to represent a person",
      "All previous attempts failed to represent a person beyond the attention they attract. Tokens launched on Bench",
    ],
    ["financial access, their network", "financial access and reputation."],
    [
      "In other words, they are a way to monetize personal insights",
      "the information they surface. Throughout the year",
    ],
    ["which are temporary by nature", "can be applied to job openings."],
    ["the more thought that went into it", "the more thought going into it,"],
    [
      "incredibly versatile in its meaning",
      "but it could also mean a lot of different things.",
    ],
    [
      "a ton of reasons why somebody would be willing to trust",
      "different things. By taking this idea further",
    ],
    [
      "there needed to be a reason for people to surface it",
      "there needs to be a reason to surface it.",
    ],
    ["metric, what is really traded", "metric, what's really traded"],
    [
      "grow influence and responsibility",
      "grow in influence and responsibility",
    ],
  ];

  test("each of its ten edits reads as the user wrote it, once, and its old wording is gone", () => {
    expect(EDITED).toHaveLength(10);
    for (const [was, is] of EDITED) {
      expect(TEXT).not.toContain(was);
      expect([is, TEXT.split(is).length - 1]).toEqual([is, 1]);
    }
  });
});

describe("Venture Investing after the user's two edits of 2026-12-06", () => {
  // "do these changes at venture investing section of the docs": "into a
  // unicorn.", and the direct bet's sentence ends at "the person": what
  // followed its colon is gone.
  const EDITED: [was: string, is: string][] = [
    ["next company to a unicorn", "grow their next company into a unicorn."],
    [
      "investing in their trust token would drive their trust level up",
      "Bench lets investors take a direct bet on the person. Especially in a world",
    ],
  ];

  test("both read as the user wrote them, once, and the old wording is gone", () => {
    for (const [was, is] of EDITED) {
      expect(TEXT).not.toContain(was);
      expect([is, TEXT.split(is).length - 1]).toEqual([is, 1]);
    }
    expect(TEXT).not.toContain("borrow more money against it");
  });
});

describe("the previews after the user's third list of 2026-12-01", () => {
  const source = read("docs/previews.tsx");
  /** The previews' code without its comments. */
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  /** Every number written after `key:` between two places of the code. */
  const figures = (from: string, to: string, key: string) => {
    const start = code.indexOf(from);
    expect(start).toBeGreaterThan(0);
    const part = code.slice(start, code.indexOf(to, start));
    return [...part.matchAll(new RegExp(`\\b${key}: ([0-9_.]+)`, "g"))].map(
      (match) => Number(match[1].replaceAll("_", ""))
    );
  };

  test("every live token's market cap is in the hundreds of thousands or the millions", () => {
    // "make the market cap of all tokens in the examples higher, in the
    // millions or hundreds of thousands"
    const caps = figures("const TOKENS: TradeToken[] = [", "\n];", "marketCap");
    expect(caps).toHaveLength(7);
    for (const cap of caps) {
      expect(cap).toBeGreaterThanOrEqual(100_000);
      expect(cap).toBeLessThan(100_000_000);
    }
    // A price and what a token is trusted with follow from its market cap: neither is written by hand.
    expect(code).not.toMatch(/price: "\$/);
    expect(code).not.toMatch(/trusted: [0-9]*[1-9]/);
    expect(code).toContain("<td>{priceAt(token.marketCap)}</td>");
    expect(code).toContain("<td>{usd(trustedAt(token.marketCap))}</td>");
    // The token's page takes its figures from the same token.
    expect(code).toContain("const TT12 = liveToken(12);");
    expect(code).toContain("{usd(TT12.marketCap)}");
    expect(code).not.toMatch(/usd\([0-9_]+\)/);
  });

  test("what a token is trusted with and its price are the model's, at $200 a SOL", () => {
    // docs/creator-withdrawal-model.md: from a start at 100 SOL, a token at a
    // market cap of M SOL has √(100 M) − 100 SOL behind it.
    expect(code).toContain(
      "return Math.round((Math.sqrt((100 * marketCap) / SOL_USD) - 100) * SOL_USD);"
    );
    expect(code).toContain("return `$${(marketCap / SUPPLY).toPrecision(3)}`;");
    expect(code).toContain("const SOL_USD = 200;");
    expect(code).toContain("const SUPPLY = 21_000_000;");
    // The start itself: 100 SOL of market cap, nothing behind it yet.
    expect(Math.round((Math.sqrt((100 * 20_000) / 200) - 100) * 200)).toBe(0);
    // TT 12 at $4.12M: 20,600 SOL of market cap, $267,054 behind it, $0.196 a token.
    expect(Math.round((Math.sqrt((100 * 4_120_000) / 200) - 100) * 200)).toBe(
      267_054
    );
    expect(`$${(4_120_000 / 21_000_000).toPrecision(3)}`).toBe("$0.196");
  });

  test("the Leaderboard's ten portfolios lie in the hundreds of thousands, the most first", () => {
    // "the portfolio value on the leaderboard also in hundreds of thousands"
    const held = Number(
      code.match(/const MY_TT12 = ([0-9_]+);/)?.[1].replaceAll("_", "")
    );
    const deposit = Number(
      code.match(/const MY_DEPOSIT = ([0-9_]+);/)?.[1].replaceAll("_", "")
    );
    expect(code).toContain("const MY_PORTFOLIO = MY_TT12 + MY_DEPOSIT;");
    const start = code.indexOf("const BOARD: BoardRow[] = [");
    const board = code.slice(start, code.indexOf("\n];", start));
    const values = [...board.matchAll(/value: ([A-Z_0-9.]+),/g)].map((match) =>
      match[1] === "MY_PORTFOLIO"
        ? held + deposit
        : Number(match[1].replaceAll("_", ""))
    );
    expect(values).toHaveLength(10);
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(100_000);
      expect(value).toBeLessThan(1_000_000);
    }
    expect(values).toEqual([...values].sort((a, b) => b - a));
    // The viewer's own row is the seventh.
    expect(values[6]).toBe(held + deposit);
    expect(code).toContain("const MY_RANK = 7;");
  });

  test("everyone the viewer may see has a picture of the site's own, and nobody is shown without one", () => {
    // "add images to all pfps that would be visible to the owner"
    const pictured = [
      ...(
        code.match(/const PICTURED = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? ""
      ).matchAll(/"([a-z]+)"/g),
    ].map((match) => match[1]);
    // Every made-up member the previews name, and the one invite already sent.
    const people = [...code.matchAll(/= person\([0-9]+, "([a-z]+)"/g)].map(
      (match) => match[1]
    );
    expect(people).toHaveLength(8);
    expect(pictured.sort()).toEqual([...people, "nia"].sort());
    expect(code).toContain("avatarUrl: pictureOf(handle),");
    // No avatar is drawn without a picture's address any more.
    expect(code).not.toContain("url={null}");
    expect(code).not.toContain("avatarUrl: null");
    // The files: one each, and the three stand-ins for a handle typed into the invite field.
    const folder = path.resolve(
      import.meta.dir,
      "../../../../public/media/pfp"
    );
    const files = readdirSync(folder).sort();
    expect(files).toEqual(
      [...pictured, "guest-1", "guest-2", "guest-3"]
        .map((name) => `${name}.svg`)
        .sort()
    );
    expect(code).toContain("const GUEST_PICTURES = 3;");
    for (const file of files) {
      const picture = readFileSync(path.join(folder, file), "utf8");
      // A drawing and nothing else: no script, no link, nothing fetched from elsewhere.
      expect(picture).toStartWith(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">'
      );
      expect(picture.trimEnd()).toEndWith("</svg>");
      expect(picture).not.toMatch(
        /<script|href|url\(|<image|<foreignObject|on[a-z]+=/i
      );
      expect(picture.match(/http/g)).toHaveLength(1);
      expect(picture.length).toBeLessThan(1500);
    }
  });

  test("the Profile preview's controls are a name and a button each", () => {
    // "Launch your token: ... remove this and all the small text from the
    // buttons in the Profile animation"
    const start = code.indexOf('<div className="ctl-grid"');
    expect(start).toBeGreaterThan(0);
    const controls = code.slice(
      start,
      code.indexOf('className="dp-col tight"', start)
    );
    expect(controls.match(/<div className="ctl">/g)).toHaveLength(4);
    expect(controls).not.toContain("dp-p");
    expect(controls).not.toMatch(/<p\b/);
    for (const gone of [
      "Launch your token",
      "isn&apos;t asked for again",
      "ready to claim",
      "Show your name, picture",
      "Holders keep their tokens",
      "nothing to pull",
    ])
      expect(code).not.toContain(gone);
    for (const name of [
      "<b>Claim fees</b>",
      "<b>Close Trusted Sale</b>",
      "<b>Publish profile</b>",
      "<b>Pull liquidity</b>",
    ])
      expect(controls).toContain(name);
    expect(controls.match(/<button\b/g)).toHaveLength(4);
    // What a press of Pull answers stays: without it the button would do nothing one can see.
    expect(controls).toContain("This is only a preview: nothing is pulled.");
    expect(read("../../(site)/bench.css")).not.toContain(".ctl .dp-p");
  });

  test("the Profile preview stands at the end of Profile, under My Portfolio's text", () => {
    // "place the animation at the end of Profile, under the My Portfolio text"
    const at = PAPER.findIndex(
      (block) => block.kind === "preview" && block.page === "profile"
    );
    expect(at).toBeGreaterThan(0);
    const next = PAPER[at + 1];
    expect(next.kind === "section" && next.id).toBe("vision-and-product-ideas");
    const before = PAPER[at - 1];
    expect(before.kind === "p" && before.text).toStartWith(
      "The portfolio page shows details on open positions"
    );
    const heading = PAPER[at - 2];
    expect(heading.kind === "item" && heading.text).toBe("My Portfolio");
    // The other previews stand where they did: one under each of the four parts before it.
    expect(
      PAPER.flatMap((block) => (block.kind === "preview" ? [block.page] : []))
    ).toEqual(["connections", "trade", "tokenPage", "leaderboard", "profile"]);
  });
});

describe("the made-up trade box sells as the page's does (docs-index.md, step 34)", () => {
  test("a sale is typed in the token, with the page's shares beside Max", () => {
    const shares = (file: string) =>
      /const SELL_SHARES(?:: readonly number\[\])? = \[([0-9, ]+)\];/.exec(
        read(file)
      )?.[1];
    // Written out a second time: the user's "10%, 25%, 50%, 75% and Max".
    expect(shares("trade-box.tsx")).toBe("10, 25, 50, 75");
    expect(shares("docs/previews.tsx")).toBe(shares("trade-box.tsx"));
    // A sale's field is named for the token, never for money.
    const preview = read("docs/previews.tsx");
    expect(preview).toContain('"Tokens to sell, in TT 12"');
    expect(read("trade-box.tsx")).toContain("`Tokens to sell, in ${label}`");
  });
});
