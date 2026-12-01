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
  test("the graphic with the arrows names the Trust Token with a capital T", () => {
    // The user, 2026-12-01: "the T for Token should be capital in the graphic with the arrows".
    const source = read("docs/missing-piece.tsx");
    expect(source).toContain('{ key: "token", label: "Trust Token" }');
    expect(source).not.toContain('"Trust token"');
  });
});
