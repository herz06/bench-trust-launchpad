import { readFileSync } from "node:fs";
import path from "node:path";
import { SITE_ADDRESS } from "@/app/lib/docs/agent-request";
import { agentDocs } from "@/app/lib/docs/agent-text";

/**
 * /docs.md: Bench's docs as plain Markdown, for agents (app/lib/docs/
 * agent-text.ts; docs/docs-index.md, steps 33 and 40): one document whose
 * two sections are the repository's README and the concept paper. The Docs
 * page's own address answers agents with this text too (next.config.ts:
 * the rewrites of agent-request.ts).
 *
 * Built once with the site: it reads no setting and no cookie, and says
 * the same to everyone. The README is read from the repository the site is
 * built in, so the text changes with a deploy and never between two.
 */
export const dynamic = "force-static";

export function GET(): Response {
  const readme = readFileSync(path.join(process.cwd(), "README.md"), "utf8");
  return new Response(agentDocs(readme), {
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      // For a search engine that finds the file: the page it is the text of
      // is the one to list.
      link: `<${SITE_ADDRESS}/docs>; rel="canonical"`,
      // The Docs page's address answers some requests with this file, so
      // nothing between the site and its readers may keep it for the next
      // one (private); a reader's own program may, for a few minutes.
      "cache-control": "private, max-age=300",
    },
  });
}
