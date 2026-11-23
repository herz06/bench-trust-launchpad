import type { ReactNode } from "react";
import { AppShell } from "./app-shell";

/**
 * Bench's docs (UI round 6, 2026-11-23): the account menu and the footer
 * open them in a new tab. In the terms' look, with the sections of
 * legal-page.tsx (`Section`, `List`, `Strong`, `TextLink`). Readable signed
 * out and before the terms are accepted, like the terms and the privacy
 * policy (sign-up-gates.tsx).
 */
export function DocsView({
  intro,
  children,
}: {
  intro?: ReactNode;
  children: ReactNode;
}) {
  return (
    <AppShell view="terms">
      <article className="terms legal">
        <h1>Docs</h1>
        {intro && <p>{intro}</p>}
        {children}
      </article>
    </AppShell>
  );
}
