import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { PAPER, README_LINK } from "./concept-paper";

/**
 * The link the Docs page's opening asks to share with an agent
 * (concept-paper.ts: `README_LINK`; docs-view.tsx shows it as the opening's
 * card). No network here: that the address answers without a sign-in and
 * holds the README was read when the link was set (docs/docs-index.md,
 * step 28), and is read again whenever it changes.
 *   bun test app/components/site/docs/concept-paper.test.ts
 */

const SITE = path.resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(path.join(SITE, file), "utf8");

describe("the Docs page's opening link", () => {
  test("is Bench's public README on GitHub", () => {
    // Written out a second time: a slip in the constant fails here.
    expect(README_LINK).toBe("https://github.com/herz06/Bench_README");
  });

  test("is a plain https address: nothing in it but the host and the path", () => {
    const url = new URL(README_LINK);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("github.com");
    expect([
      url.username,
      url.password,
      url.port,
      url.search,
      url.hash,
    ]).toEqual(["", "", "", "", ""]);
    // As written is as a browser reads it: no dot segments, no stray spaces.
    expect(url.href).toBe(README_LINK);
    expect(url.pathname.split("/")).toEqual(["", "herz06", "Bench_README"]);
  });

  test("the card comes once, right under the sentence that asks to share the link", () => {
    const cards = PAPER.flatMap((block, index) =>
      block.kind === "file" ? [index] : []
    );
    expect(cards).toEqual([2]);
    const opening = PAPER[1];
    expect(opening.kind).toBe("p");
    expect(opening.kind === "p" && opening.text).toContain(
      "share the link below"
    );
  });

  test("the card is a link to it that shows the address and opens in a new tab", () => {
    const source = read("docs-view.tsx");
    const start = source.indexOf("function LinkCard()");
    expect(start).toBeGreaterThan(0);
    const card = source.slice(start, source.indexOf("\n}\n", start));
    // One element links, to the address and nowhere else.
    expect(card.match(/<a\b/g)).toHaveLength(1);
    expect(card.match(/href=/g)).toHaveLength(1);
    expect(card).toContain("href={README_LINK}");
    // A new tab that can't reach back into the page, and learns no referrer.
    expect(card).toContain('target="_blank"');
    expect(card).toContain('rel="noopener noreferrer"');
    // The address is the card's text: it is there to be copied.
    expect(card).toContain("<span>{README_LINK}</span>");
    // What a screen reader says starts with what the card shows.
    expect(card).toContain("aria-label={`${README_LINK}: ");
    // The place that waited for the link is gone, here and in the stylesheet.
    expect(source).not.toContain("comes here soon");
    expect(read("../../(site)/bench.css")).not.toMatch(
      /\.docs-file\{[^}]*dashed/
    );
  });

  test("beside the link stands one button that copies exactly that address, and says when it has", () => {
    // The user, 2026-12-01: "there should be a sign to copy link".
    const source = read("docs-view.tsx");
    const start = source.indexOf("function LinkCard()");
    const card = source.slice(start, source.indexOf("\n}\n", start));
    expect(card.match(/<button\b/g)).toHaveLength(1);
    expect(card).toContain('type="button"');
    // What is copied is the address the card shows, and nothing else is written to the clipboard.
    expect(card.match(/clipboard\.writeText\(/g)).toHaveLength(1);
    expect(card).toContain("navigator.clipboard.writeText(README_LINK)");
    // It has a name for a screen reader before and after, and its word changes with it.
    expect(card).toContain(
      'aria-label={copied ? "Link copied" : "Copy the link"}'
    );
    expect(card).toContain('{copied ? "Copied" : "Copy"}');
    // A browser that refuses leaves the card as it is: no "Copied" without a copy.
    const refused = card.slice(
      card.indexOf("catch"),
      card.indexOf("setCopied(true)")
    );
    expect(refused).toContain("return;");
    // The button isn't inside the link: a button in a link is neither.
    const link = card.slice(card.indexOf("<a"), card.indexOf("</a>"));
    expect(link).not.toContain("<button");
  });
});

describe("the Docs page's own graphics", () => {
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
    expect(source).toContain("<dt>Buying behavior</dt>");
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
    // Public: a huge pump at the start, because everyone buys in, then a huge dump; bought on hype.
    expect(publicPart).toContain('title: "Public profile"');
    expect(publicPart).toContain('behavior: "Based on hype"');
    expect(publicPart).toContain('text: "Huge pump"');
    expect(publicPart).toContain('text: "Huge dump"');
    expect(publicPart).toContain(
      "a huge pump at the start, when everyone buys in, then a huge dump."
    );
    expect(publicPart).not.toMatch(/fundamentals|growth/i);
    // Private: continuous growth; bought on fundamentals.
    expect(privatePart).toContain('title: "Private profile"');
    expect(privatePart).toContain('behavior: "Based on fundamentals"');
    expect(privatePart).toContain('text: "Continuous growth"');
    expect(privatePart).toContain("The price over time: continuous growth.");
    expect(privatePart).not.toMatch(/hype|pump|dump/i);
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
    // Public: its highest price comes in the first fifth and towers over the start, and it ends no higher than it began.
    const peak = publicLine.reduce((a, b) => (b.y < a.y ? b : a));
    expect(peak.x).toBeLessThan(width / 5);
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
    const worded = css.match(
      /\.docs-life-(title|mark|axis|row d[td])\{[^}]*\}/g
    );
    // The titles, the words on the drawings, the axes' names, the row's two halves.
    expect(worded).toHaveLength(5);
    for (const rule of worded ?? [])
      expect(rule).toMatch(/[;{]color:var\(--ink(60)?\)/);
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
