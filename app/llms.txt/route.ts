import { llmsIndex } from "@/app/lib/docs/agent-text";

/**
 * /llms.txt: what Bench is in a few lines and where its docs are as plain
 * text (app/lib/docs/agent-text.ts; docs/docs-index.md, step 33). Agents
 * handed a site's address look here first. Built once with the site; it
 * says the same to everyone.
 */
export const dynamic = "force-static";

export function GET(): Response {
  return new Response(llmsIndex(), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}
