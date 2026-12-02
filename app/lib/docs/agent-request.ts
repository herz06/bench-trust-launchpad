/**
 * Which requests for the Docs page get its plain text instead of the page
 * (docs/docs-index.md, step 33; the text itself: agent-text.ts). Nothing is
 * imported here: next.config.ts reads the rules, and the pages the
 * addresses.
 *
 * The Docs page asks its reader to share "the link of this site" with
 * their agent. An agent that opens that link gets the page's HTML with the
 * site's menus and the previews' made-up figures between the paper's lines;
 * these two kinds of request get the text alone:
 *
 * - one that asks for Markdown (`Accept: text/markdown`), as coding agents'
 *   page fetchers do. No browser sends that;
 * - one from an assistant's own fetcher or an AI search crawler, by the
 *   name each publishes for its User-Agent.
 *
 * Everyone else gets the page as before. What is served is the same docs
 * in another form, at an address anyone can open (`AGENT_DOCS_PATH`).
 *
 * The rules are rewrites of Next's own (`agentDocsRewrites`, in
 * next.config.ts), not a rewrite by the proxy: Next takes a config
 * rewrite's destination as a path of this site whatever name the request
 * came under, while it compares a proxy's rewrite with the address it
 * believes it has, and sends the request out again when the two differ.
 * Tried 2026-12-02 on a dev server: started on 127.0.0.1, it asked
 * `localhost` for the file, and with a forwarded https it answered 500.
 */

/** The site's public address: what the text's links start with, wherever it is built. */
export const SITE_ADDRESS = "https://bench.markets";

/** Where the site serves its docs as plain Markdown (app/docs.md/route.ts). */
export const AGENT_DOCS_PATH = "/docs.md";

/** The same as a full address: what the pages link for agents. */
export const AGENT_DOCS_ADDRESS = `${SITE_ADDRESS}${AGENT_DOCS_PATH}`;

/** The page whose address answers agents with that text. */
export const DOCS_PAGE_PATH = "/docs";

/**
 * The names assistants' fetchers and AI search crawlers send, as their
 * makers publish them: Anthropic, OpenAI, Perplexity, Mistral, Meta and
 * Google. Each fetches a page for a person who asked, or for a search
 * answer. Google's, from its list of user-triggered fetchers (read
 * 2026-12-02): Google-Agent, which Gemini's agents browse with at a
 * person's request, and the fetcher of Gemini Notebook, which reads the
 * links a person gives it as sources, by its name and by the one it had
 * (Google-NotebookLM, which Google still serves until August 2026).
 * Gemini's chat and xAI's Grok publish no name for a link they open: they
 * get the page, whose first line points to the text (docs-view.tsx).
 * The same makers' training crawlers (GPTBot, ClaudeBot) are not here: they
 * get the page like anyone, where Cloudflare lets them through at all.
 */
export const AGENT_FETCHERS = [
  "Claude-User",
  "Claude-SearchBot",
  "ChatGPT-User",
  "OAI-SearchBot",
  "Perplexity-User",
  "PerplexityBot",
  "MistralAI-User",
  "meta-externalfetcher",
  "Google-Agent",
  "Google-GeminiNotebook",
  "Google-NotebookLM",
] as const;

/**
 * An Accept header that lists Markdown: `text/markdown` as one of its
 * types, with or without parameters. Next matches a rule's value against
 * the whole header, as written here.
 */
export const ASKS_FOR_MARKDOWN = "(?:.*,)?\\s*text/markdown\\s*(?:[;,].*)?";

/** A User-Agent that holds one of the names, whole: "notClaude-User" isn't one. */
export const AGENT_FETCHER = `(?:.*[^A-Za-z0-9-])?(?:${AGENT_FETCHERS.join("|")})(?:[^A-Za-z0-9-].*)?`;

/**
 * The rewrites, for next.config.ts (`beforeFiles`: before the page itself
 * is looked up): a request for the Docs page with either header is served
 * the text. A rule's conditions must all hold, so each header has its rule.
 */
export function agentDocsRewrites(): {
  source: string;
  has: { type: "header"; key: string; value: string }[];
  destination: string;
}[] {
  return [
    { key: "accept", value: ASKS_FOR_MARKDOWN },
    { key: "user-agent", value: AGENT_FETCHER },
  ].map((header) => ({
    source: DOCS_PAGE_PATH,
    has: [{ type: "header" as const, ...header }],
    destination: AGENT_DOCS_PATH,
  }));
}
