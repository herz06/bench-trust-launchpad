import Link from "next/link";
import { AppShell } from "@/app/components/site/app-shell";

export const metadata = { title: "Not found" };

/** What an address without a page shows, inside the site's own frame. */
export default function NotFound() {
  return (
    <AppShell view="token">
      <div className="empty">
        <p>This page doesn&apos;t exist.</p>
        <Link
          className="btn primary"
          href="/"
          style={{ textDecoration: "none" }}
        >
          Back to Bench
        </Link>
      </div>
    </AppShell>
  );
}
