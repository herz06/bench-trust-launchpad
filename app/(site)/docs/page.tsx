import type { Metadata } from "next";
import { DocsView } from "@/app/components/site/docs-view";
import { AGENT_DOCS_ADDRESS } from "@/app/lib/docs/agent-request";

export const metadata: Metadata = {
  title: "Docs",
  // For a program that reads the page's head: the same docs as plain text
  // (app/lib/docs/agent-text.ts).
  alternates: { types: { "text/markdown": AGENT_DOCS_ADDRESS } },
};

/**
 * Bench's docs: the user's concept paper (docs-view.tsx). The account menu
 * and the footer open it in the same tab (a new one until 2026-12-02); it can be read signed out and before
 * the terms are accepted (sign-up-gates.tsx).
 */
export default function DocsPage() {
  return <DocsView />;
}
