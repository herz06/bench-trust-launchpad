import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./site.css";
import "./bench.css";
import { SiteProviders } from "@/app/components/site/site-providers";
import { inter, jetBrainsMono } from "@/app/fonts";
import { AGENT_DOCS_ADDRESS } from "@/app/lib/docs/agent-request";
import { loadMe } from "@/app/lib/server/me";

/**
 * The root layout of every real page. The dev pages have a root layout of
 * their own (app/dev/layout.dev.tsx), so this is the only place bench.css is
 * loaded: it styles `body`, tables and buttons for the whole page and must
 * never meet the dev pages' stylesheet. Going from one to the other is a full
 * page load.
 */
export const metadata: Metadata = {
  // The tab says "Bench" on every page (the user, 2026-12-01: "the tab should
  // just show the name Bench"): the template has no place for a page's own
  // title, which pages still give for their own records.
  title: {
    default: "Bench",
    template: "Bench",
  },
  // The logo's mark in its own colour, whole and solid (the icon until then
  // was the mark at 40% opacity, which read as grey): dark on a light tab and
  // white on a dark one, which one SVG can be and an .ico can't.
  // app/favicon.ico, the dark mark, stays for whatever doesn't take an SVG.
  icons: {
    icon: [{ url: "/media/icon.svg", type: "image/svg+xml", sizes: "any" }],
  },
  description:
    "Every token is tied to a real person and backed by the money other people trust them with.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default async function SiteLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // Known before the first paint, so a signed-in member never sees the
  // signed-out page flash.
  const me = await loadMe();
  // The page's nonce (proxy.ts, the strict Content-Security-Policy): the
  // theme's script before the first paint runs only with it.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    // The theme's script sets data-theme and color-scheme on <html> before
    // React starts (site-providers.tsx): React is told not to mind.
    <html
      lang="en"
      className={`${inter.variable} ${jetBrainsMono.variable}`}
      suppressHydrationWarning
    >
      <body>
        {/* For a reader without scripts, who gets the app's empty shell (a
            browser with them off, an agent's page fetcher): where Bench's
            docs are as plain text (app/lib/docs/agent-text.ts). */}
        <noscript>
          <p className="noscript-note">
            Bench is an app that needs JavaScript. What Bench is and how it
            works, as plain text:{" "}
            <a href={AGENT_DOCS_ADDRESS}>{AGENT_DOCS_ADDRESS}</a>
          </p>
        </noscript>
        <SiteProviders initial={me} nonce={nonce}>
          {children}
        </SiteProviders>
      </body>
    </html>
  );
}
