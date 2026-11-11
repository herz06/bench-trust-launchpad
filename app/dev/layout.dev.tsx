import type { Metadata } from "next";
import "./dev.css";
import { geistMono, inter } from "../fonts";
import { DevShell } from "./dev-shell";

/**
 * The root layout of the dev pages. Like them it is a layout only under
 * `next dev` (next.config.ts adds `dev.tsx` to the page extensions there), so
 * no production build contains it. The real pages have their own root layout
 * and stylesheet (app/(site)/layout.tsx).
 */
export const metadata: Metadata = { title: "Bench dev pages" };

export default function DevLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={`${inter.variable} ${geistMono.variable} antialiased`}>
        <DevShell>{children}</DevShell>
      </body>
    </html>
  );
}
