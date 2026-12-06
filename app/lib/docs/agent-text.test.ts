import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from "next/constants";
import { NextRequest } from "next/server";
import { PAPER, PAPER_LINKS } from "@/app/components/site/docs/concept-paper";
import nextConfig from "../../../next.config";
import { proxy } from "../../../proxy";
import { GET as docsText } from "../../docs.md/route";
import { GET as llmsText } from "../../llms.txt/route";
import {
  AGENT_DOCS_ADDRESS,
  AGENT_DOCS_PATH,
  AGENT_FETCHERS,
  DOCS_PAGE_PATH,
  SITE_ADDRESS,
  agentDocsRewrites,
} from "./agent-request";
import { agentDocs, llmsIndex, paperMarkdown } from "./agent-text";

/**
 * Bench's docs as plain text for agents (agent-text.ts, agent-request.ts,
 * next.config.ts, app/docs.md, app/llms.txt; docs/docs-index.md, step 33):
 * what the text holds, which requests for the Docs page get it, and that
 * everyone else gets the page as before.
 *
 *   bun test --conditions=react-server app/lib/docs/agent-text.test.ts
 */

const REPO = path.resolve(import.meta.dir, "../../..");
const README = readFileSync(path.join(REPO, "README.md"), "utf8");
const source = (file: string) => readFileSync(path.join(REPO, file), "utf8");

/** The routes read the README from the folder the site runs in: the repository's. */
async function fromRepo<T>(run: () => T | Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(REPO);
  try {
    return await run();
  } finally {
    process.chdir(before);
  }
}

/**
 * What a request for `pathname` is served, by the rules as Next applies
 * them (next/dist/shared/lib/router/utils/prepare-destination.js,
 * `matchHas`): a rule holds when each of its headers was sent and its value
 * matches the whole of it, as a regular expression.
 */
function served(pathname: string, headers: Record<string, string>): string {
  for (const rule of agentDocsRewrites()) {
    if (rule.source !== pathname) continue;
    const holds = rule.has.every(({ key, value }) => {
      const sent = headers[key];
      return Boolean(sent) && new RegExp(`^${value}$`).test(sent);
    });
    if (holds) return rule.destination;
  }
  return pathname;
}

/** What the fetchers send, as their makers publish it. */
const AGENTS: Record<(typeof AGENT_FETCHERS)[number], string> = {
  "Claude-User":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
  "Claude-SearchBot":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)",
  "ChatGPT-User":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  "OAI-SearchBot":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.3; +https://openai.com/searchbot",
  "Perplexity-User":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  PerplexityBot:
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  "MistralAI-User":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)",
  "meta-externalfetcher":
    "meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
  // Google lists Chrome's version as W.X.Y.Z: any version, here one.
  "Google-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) Chrome/142.0.0.0 Safari/537.36",
  "Google-GeminiNotebook":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36 (compatible; Google-GeminiNotebook; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-gemininotebook)",
  // The fetcher's former name, which Google lists without a whole string.
  "Google-NotebookLM": "Google-NotebookLM",
};

const BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

/** Everyone else: people's browsers, plain programs, the bots that draw a link's card, and the crawlers that gather training text. */
const OTHERS = [
  BROWSER,
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0",
  "curl/8.5.0",
  "python-requests/2.32.3",
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Twitterbot/1.0",
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.3; +https://openai.com/gptbot",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  // Google's own link previews, as its list of fetchers gives them.
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; Google Web Preview) Chrome/142.0.0.0 Safari/537.36",
  // A name is matched whole, and as it is published.
  "notClaude-User/1.0",
  "Claude-User-agent-tester/2.0",
  "claude-user/1.0",
  "Google-Agentic/1.0",
];

const BROWSER_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8";

describe("which requests for the Docs page get the docs as plain text", () => {
  test("one that asks for Markdown does, and a browser's Accept never does", () => {
    for (const accept of [
      "text/markdown",
      // Claude Code's page fetcher.
      "text/markdown, text/html, */*",
      "text/html;q=0.8, text/markdown;q=1.0",
      "text/html,text/markdown",
    ])
      expect({ accept, served: served(DOCS_PAGE_PATH, { accept }) }).toEqual({
        accept,
        served: AGENT_DOCS_PATH,
      });
    for (const accept of [
      "",
      "*/*",
      "text/*",
      BROWSER_ACCEPT,
      "text/markdownx",
      "application/x-text/markdown",
    ])
      expect({ accept, served: served(DOCS_PAGE_PATH, { accept }) }).toEqual({
        accept,
        served: DOCS_PAGE_PATH,
      });
  });

  test("an assistant's fetcher does by its name, and nobody else", () => {
    expect(Object.keys(AGENTS).sort()).toEqual([...AGENT_FETCHERS].sort());
    for (const [name, sent] of Object.entries(AGENTS)) {
      for (const userAgent of [sent, name, `${name}/2.0`])
        expect({
          userAgent,
          served: served(DOCS_PAGE_PATH, {
            "user-agent": userAgent,
            accept: "*/*",
          }),
        }).toEqual({ userAgent, served: AGENT_DOCS_PATH });
    }
    for (const userAgent of OTHERS)
      expect({
        userAgent,
        served: served(DOCS_PAGE_PATH, {
          "user-agent": userAgent,
          accept: BROWSER_ACCEPT,
        }),
      }).toEqual({ userAgent, served: DOCS_PAGE_PATH });
    // No headers at all: the page.
    expect(served(DOCS_PAGE_PATH, {})).toBe(DOCS_PAGE_PATH);
  });

  test("no other address changes its answer, the app's own pages least of all", () => {
    const agent = {
      "user-agent": AGENTS["Claude-User"],
      accept: "text/markdown",
    };
    expect(served(DOCS_PAGE_PATH, agent)).toBe(AGENT_DOCS_PATH);
    for (const pathname of [
      "/",
      "/trade",
      "/token/31",
      "/profile",
      "/terms",
      "/docs/x",
      "/docsx",
      "/Docs",
      AGENT_DOCS_PATH,
      "/llms.txt",
    ])
      expect({ pathname, served: served(pathname, agent) }).toEqual({
        pathname,
        served: pathname,
      });
    // Every rule is about the one page and the one file.
    for (const rule of agentDocsRewrites()) {
      expect(rule.source).toBe("/docs");
      expect(rule.destination).toBe("/docs.md");
      expect(rule.has).toHaveLength(1);
    }
  });

  test("the site's builds hold exactly these rules, before the page is looked up; the standalone Docs build has none", async () => {
    for (const phase of [PHASE_PRODUCTION_BUILD, PHASE_DEVELOPMENT_SERVER]) {
      const rewrites = await nextConfig(phase).rewrites?.();
      expect(rewrites).toEqual({
        beforeFiles: agentDocsRewrites(),
        afterFiles: [],
        fallback: [],
      });
    }
    // Plain files can't rewrite (next.config.ts: the docs build).
    const before = process.env.DOCS_EXPORT;
    process.env.DOCS_EXPORT = "1";
    try {
      expect(nextConfig(PHASE_PRODUCTION_BUILD).rewrites).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.DOCS_EXPORT;
      else process.env.DOCS_EXPORT = before;
    }
  });

  test("the proxy rewrites nothing: an agent's request passes it like any page's", () => {
    // A rewrite by the proxy is compared with the address Next believes it
    // has, and leaves the server when the two differ (agent-request.ts).
    const response = proxy(
      new NextRequest(`https://bench.markets${DOCS_PAGE_PATH}`, {
        headers: {
          "user-agent": AGENTS["Claude-User"],
          accept: "text/markdown",
        },
      })
    );
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });
});

describe("the docs as plain text", () => {
  test("the paper is there word for word in the page's order, with a note in the place of each graphic and preview", () => {
    const text = paperMarkdown();
    let from = 0;
    for (const block of PAPER) {
      const words =
        block.kind === "list"
          ? block.items
          : "text" in block
            ? [block.text]
            : [];
      for (const piece of words) {
        // A linked word splits its paragraph in the text: look for the parts around it.
        const parts = PAPER_LINKS.reduce(
          (all, { words: linked }) => all.flatMap((part) => part.split(linked)),
          [piece]
        );
        for (const part of parts) {
          const at = text.indexOf(part, from);
          expect({ part: part.slice(0, 60), found: at >= from }).toEqual({
            part: part.slice(0, 60),
            found: true,
          });
          from = at + part.length;
        }
      }
    }
    for (const { words, href } of PAPER_LINKS)
      expect(text).toContain(`[${words}](${href})`);
    // One note for each block that isn't text, and none of the previews' made-up figures.
    const shown = PAPER.filter(
      (block) => !("text" in block) && block.kind !== "list"
    );
    expect(shown.length).toBeGreaterThan(5);
    expect(text.match(/^_\[The page (shows|plays) [^\n]*\]_$/gm)).toHaveLength(
      shown.length
    );
    for (const madeUp of ["$4.12M", "Combined market cap", "TT 12"])
      expect(text).not.toContain(madeUp);
    expect(text).not.toContain("<");
  });

  test("a graphic's note says what the page itself says of it", () => {
    const text = paperMarkdown();
    const said: Record<string, string[]> = {
      "docs-view.tsx": ["Ansem on Market Bubble: the first 20 seconds"],
      "docs/missing-piece.tsx": [
        "The trust token represents its owner. Traders buy and sell it: their money flows into its liquidity, and out of it when they sell. The owner has access to that liquidity.",
      ],
      "docs/token-lifecycle.tsx": [
        "Token Lifecycle",
        "The price over time: a huge pump right at the start, when everyone buys in, then a huge dump.",
        "The price over time: continuous growth.",
      ],
      "docs/fee-model.tsx": ["The fee falls as a token grows"],
    };
    for (const [file, words] of Object.entries(said)) {
      const component = source(`app/components/site/${file}`);
      for (const piece of words) {
        expect({ file, piece, onPage: component.includes(piece) }).toEqual({
          file,
          piece,
          onPage: true,
        });
        expect(text).toContain(piece);
      }
    }
  });

  test("its headings are the paper's, with the numbers its contents give them", () => {
    const text = `\n${paperMarkdown()}\n`;
    expect(text.startsWith("\n# Bench Concept Paper\n\n")).toBe(true);
    for (const heading of [
      "## Summary",
      "## 1) Introduction",
      "## 6) Trust Tokens (TT)",
      "### 6.2 Trusted Sale",
      "### 7.3 All or Nothing",
      "## 9) Vision and Product Ideas",
      "### 9.6 A Look Ahead",
      "#### My Token",
    ])
      expect(text).toContain(`\n\n${heading}\n\n`);
    // A part comes once, as on the page.
    expect(text.match(/^## /gm)).toHaveLength(
      PAPER.filter((block) => block.kind === "section").length
    );
    expect(text.match(/^### /gm)).toHaveLength(
      PAPER.filter((block) => block.kind === "subsection").length
    );
  });

  test("/docs.md is one document: one title, then the README and the paper as its two sections, and says so first", async () => {
    const response = await fromRepo(() => docsText());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8"
    );
    // Nothing between the site and a reader keeps it: /docs answers with it too.
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    // A search engine that finds the file is pointed at the page.
    expect(response.headers.get("link")).toBe(
      '<https://bench.markets/docs>; rel="canonical"'
    );
    const text = await response.text();
    expect(text).toBe(agentDocs(README));
    // One title, and the two sections under it (the user, 2026-12-02: an
    // agent read three titles and rules between them as two docs).
    expect(text.startsWith("# Bench's docs as plain text\n")).toBe(true);
    expect(text.match(/^# /gm)).toHaveLength(1);
    expect([...text.matchAll(/^## (.*)$/gm)].map((match) => match[1])).toEqual(
      ["Bench as it is built", "The Bench Concept Paper"]
    );
    expect(text).not.toMatch(/^-{3,}$/m);
    expect(text).not.toMatch(/^#{7,}/m);
    // Each section is its document's text: the title gone, every other
    // heading one level down, every other line as written. A line that
    // starts with "#" is a heading in both, as neither has a code block.
    const asSection = (markdown: string) => {
      expect(markdown).not.toMatch(/^\s*(```|~~~)/m);
      const [title, ...lines] = markdown.trim().split("\n");
      expect(title).toMatch(/^# \S/);
      while (lines[0] === "") lines.shift();
      return lines
        .map((line) => (/^#{1,5} /.test(line) ? `#${line}` : line))
        .join("\n");
    };
    const sections =
      "\n## Bench as it is built\n\n" +
      `${asSection(README)}\n\n` +
      "## The Bench Concept Paper\n\n" +
      `${asSection(paperMarkdown())}\n`;
    expect(text.endsWith(sections)).toBe(true);
    expect(text).toContain("\n### Why Bench\n");
    expect(text).toContain("\n#### Orders and trust levels\n");
    expect(text).toContain("\n### 6) Trust Tokens (TT)\n");
    expect(text).toContain("\n#### 6.2 Trusted Sale\n");
    expect(text).toContain("\n##### My Token\n");
    // What stands before the sections names both, says they are one
    // document, and names the page they are the text of.
    const opening = text.slice(0, text.length - sections.length);
    expect(opening).toContain(`${SITE_ADDRESS}/docs`);
    expect(opening).toContain("one document in two sections");
    expect(opening).toContain("Bench as it is built");
    expect(opening).toContain("The Bench Concept Paper");
    // Before either section, what is traded and what the pull is for (the
    // user, 2026-12-04): an agent had told the pull as a way to make money.
    expect(opening).toContain("Bench trades a person's network and reputation");
    expect(opening).toContain("The pull, an owner taking all the money in their token's pool at once, is not a third way to make money.");
    expect(opening).toContain("It exists only to connect the trust in a person with their token's price, and it is likely never used.");
    // The README on GitHub is linked nowhere any more.
    expect(text).not.toContain("github.com/herz06");
  });

  test("/llms.txt names the text, and links only pages this site has", async () => {
    const response = await fromRepo(() => llmsText());
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8"
    );
    const text = await response.text();
    expect(text).toBe(llmsIndex());
    // The form agents expect: a title, then a summary as a quote.
    expect(text.startsWith("# Bench\n\n> ")).toBe(true);
    expect(text).toContain("Bench trades a person's network and reputation");
    expect(text).toContain("That pull exists only to connect the trust in the person with the token's price, and it is likely never used.");
    // Its docs are one document: one line, which names the page too.
    const docs = text.slice(text.indexOf("## Docs"), text.indexOf("## Legal"));
    expect(docs.match(/^- /gm)).toHaveLength(1);
    expect(docs).toContain("one document in two sections");
    const links = [...text.matchAll(/\]\((\S+?)\)/g)].map((match) => match[1]);
    expect(links[0]).toBe(AGENT_DOCS_ADDRESS);
    const files: Record<string, string> = {
      [AGENT_DOCS_ADDRESS]: "app/docs.md/route.ts",
      [`${SITE_ADDRESS}/docs`]: "app/(site)/docs/page.tsx",
      [`${SITE_ADDRESS}/terms`]: "app/(site)/terms/page.tsx",
      [`${SITE_ADDRESS}/privacy`]: "app/(site)/privacy/page.tsx",
    };
    expect(links.sort()).toEqual(Object.keys(files).sort());
    for (const file of Object.values(files))
      expect({ file, there: existsSync(path.join(REPO, file)) }).toEqual({
        file,
        there: true,
      });
  });

  test("both files are built once with the site and say the same to everyone", () => {
    expect(AGENT_DOCS_ADDRESS).toBe("https://bench.markets/docs.md");
    for (const file of ["app/docs.md/route.ts", "app/llms.txt/route.ts"]) {
      const route = source(file);
      expect(route).toContain('export const dynamic = "force-static";');
      // Nothing of the request is read: no parameter, no cookie, no header.
      expect(route).toContain("export function GET(): Response {");
      expect(route).not.toMatch(/cookies\(|headers\(\)|process\.env/);
    }
  });

  test("the pages point at it: the Docs page's head, and every page's line for a reader without scripts", () => {
    expect(source("app/(site)/docs/page.tsx")).toContain(
      'alternates: { types: { "text/markdown": AGENT_DOCS_ADDRESS } }'
    );
    const layout = source("app/(site)/layout.tsx");
    const note = layout.slice(
      layout.indexOf("<noscript>"),
      layout.indexOf("</noscript>")
    );
    expect(note).toContain(
      "<a href={AGENT_DOCS_ADDRESS}>{AGENT_DOCS_ADDRESS}</a>"
    );
    // Before the app, so it is the first thing such a reader gets.
    expect(layout.indexOf("<noscript>")).toBeLessThan(
      layout.indexOf("<SiteProviders")
    );
  });
});
