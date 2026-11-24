import type { Metadata, Viewport } from "next";
import "../(site)/site.css";
import "../(site)/bench.css";
import { inter, jetBrainsMono } from "@/app/fonts";

/**
 * The root layout of the public Docs page (bench.markets/docs), and of
 * nothing else: only the docs build reads `*.docs.tsx` files
 * (next.config.ts), and it reads no other page, layout or route of the app.
 * So this page is plain files: no session, no account, no request to Bench.
 *
 * The site's two stylesheets and fonts, as the app's own layout loads them.
 * No theme switch: the page is the site's light theme, which is what the
 * stylesheets give a page that sets nothing.
 */
export const metadata: Metadata = {
  title: "Docs · Bench",
  description:
    "Every token is tied to a real person and backed by the money other people trust them with.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function DocsExportLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${inter.variable} ${jetBrainsMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
