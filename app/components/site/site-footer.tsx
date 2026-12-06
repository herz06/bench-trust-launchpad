import Link from "next/link";
import { XLogoIcon } from "./bench-ui";
import { FooterHowItWorks } from "./how-it-works-button";
import { FooterThemeSwitch } from "./theme-switch";

const link = "inline-flex items-center gap-2 transition hover:text-brand-text";

function TelegramLogo() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className="h-5 w-5"
    >
      <path d="M21.94 4.3 18.7 19.6c-.24 1.08-.88 1.35-1.79.84l-4.94-3.64-2.38 2.29c-.26.26-.48.48-.99.48l.35-5.02 9.14-8.26c.4-.35-.09-.55-.62-.2L6.17 13.2 1.3 11.68c-1.06-.33-1.08-1.06.22-1.57L20.55 2.8c.88-.33 1.65.2 1.39 1.5z" />
    </svg>
  );
}

/**
 * The site's footer, taken from phase 1 (Bench-games/frontend_demo,
 * apps/frontend/src/components/site-footer.tsx; the user, 2026-11-14:
 * "only the footer"): the same links as the bench.markets footer, in the
 * site's light or dark theme, and since 2026-11-23 Bench's docs, which open
 * in a new tab. It stands at the end of the page, after everything else,
 * and doesn't stay in place while the page scrolls (app-shell.tsx). Where
 * the header has no room for the light/dark switch and the visitor isn't
 * signed in, the switch is here (theme-switch.tsx), and so is How it works,
 * before Docs (how-it-works-button.tsx).
 */
export function SiteFooter() {
  return (
    <footer className="site-footer border-t border-ink/8 bg-page">
      <div className="mx-auto flex w-[min(100%-32px,1180px)] flex-wrap items-center justify-between gap-x-5 gap-y-2.5 py-3.5 text-[13px] text-ink/65 sm:w-[min(100%-64px,1180px)] sm:gap-x-8 sm:gap-y-4 sm:py-[22px] sm:text-sm">
        <nav
          aria-label="Community"
          className="flex flex-wrap items-center gap-4 sm:gap-6"
        >
          <a
            href="https://x.com/benchdotmarkets"
            target="_blank"
            rel="noopener"
            aria-label="Bench on X"
            className={link}
          >
            <XLogoIcon size={18} />
          </a>
          <a
            href="https://t.me/benchcommunity"
            target="_blank"
            rel="noopener"
            aria-label="Bench on Telegram"
            className={link}
          >
            <TelegramLogo />
          </a>
        </nav>
        <FooterThemeSwitch />
        <nav
          aria-label="Docs and legal"
          className="flex flex-wrap items-center gap-4 sm:gap-6"
        >
          <FooterHowItWorks />
          {/* In the same tab, as from the account menu (the user, 2026-12-02; a new tab since UI round 6, 2026-11-23). */}
          <Link prefetch={false} href="/docs" className={link}>
            Docs
          </Link>
          <Link prefetch={false} href="/terms" className={link}>
            Terms
          </Link>
          <Link prefetch={false} href="/privacy" className={link}>
            Privacy Policy
          </Link>
          <span>© 2026 Opportunity Markets Inc.</span>
        </nav>
      </div>
    </footer>
  );
}
