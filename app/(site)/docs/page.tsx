import type { Metadata } from "next";
import { DocsView } from "@/app/components/site/docs-view";
import { Section } from "@/app/components/site/legal-page";

export const metadata: Metadata = { title: "Docs" };

// TEMPORARY (UI round 6): the user's text replaces this before the commit.
export default function DocsPage() {
  return (
    <DocsView intro="The docs' text comes here.">
      <Section title="1. A section">
        <p>Placeholder until the text is in.</p>
      </Section>
    </DocsView>
  );
}
