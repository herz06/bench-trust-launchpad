import type { Metadata } from "next";
import { DocsView } from "@/app/components/site/docs-view";

export const metadata: Metadata = { title: "Docs" };

/**
 * Bench's docs: the user's concept paper (docs-view.tsx). The account menu
 * and the footer open it in a new tab; it can be read signed out and before
 * the terms are accepted (sign-up-gates.tsx).
 */
export default function DocsPage() {
  return <DocsView />;
}
