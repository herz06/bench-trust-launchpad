import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./site.css";
import "./bench.css";
import { SiteProviders } from "@/app/components/site/site-providers";
import { inter, jetBrainsMono } from "@/app/fonts";
import { loadMe } from "@/app/lib/server/me";

/**
 * The root layout of every real page. The dev pages have a root layout of
 * their own (app/dev/layout.dev.tsx), so this is the only place bench.css is
 * loaded: it styles `body`, tables and buttons for the whole page and must
 * never meet the dev pages' stylesheet. Going from one to the other is a full
 * page load.
 */
export const metadata: Metadata = {
  title: {
    default: "Bench · the capital market for trust",
    template: "%s · Bench",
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
        <SiteProviders initial={me} nonce={nonce}>
          {children}
        </SiteProviders>
      </body>
    </html>
  );
}
