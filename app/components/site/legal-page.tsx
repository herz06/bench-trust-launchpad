import Link from "next/link";
import type { ReactNode } from "react";
import { AppShell } from "./app-shell";

/**
 * A legal page, as phase 1 laid them out (Bench-games/frontend_demo,
 * apps/frontend/src/components/legal-page.tsx), in Bench's shell: a title,
 * when it was last updated, an introduction, then numbered sections. The
 * privacy policy uses it, its text as phase 1 had it (the user, 2026-11-14).
 */

export function TextLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  const className =
    "text-[#008B7F] underline underline-offset-2 transition hover:text-[#002B2F]";
  if (href.startsWith("/")) {
    return (
      <Link prefetch={false} href={href} className={className}>
        {children}
      </Link>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      {children}
    </a>
  );
}

export function ContactLink() {
  return (
    <TextLink href="https://x.com/benchdotmarkets">
      @benchdotmarkets on X
    </TextLink>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section>
      <h2>{title}</h2>
      <div className="legal-body">{children}</div>
    </section>
  );
}

export function List({ children }: { children: ReactNode }) {
  return <ul className="legal-list">{children}</ul>;
}

export function Strong({ children }: { children: ReactNode }) {
  return <strong className="font-medium text-[#002B2F]">{children}</strong>;
}

export function LegalPage({
  title,
  updated,
  intro,
  children,
}: {
  title: string;
  /** When the text was last changed, as it says it. */
  updated: string;
  intro: ReactNode;
  children: ReactNode;
}) {
  return (
    <AppShell view="terms">
      <article className="terms legal">
        <h1>{title}</h1>
        <p className="note">Last updated {updated}</p>
        <p>{intro}</p>
        {children}
      </article>
    </AppShell>
  );
}
