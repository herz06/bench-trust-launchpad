/**
 * The member's browser tells Bench when Turnkey refuses one of its calls for
 * the rate or the signing quota (the verification round's N-01). Those calls
 * go from the browser to Turnkey, so Bench's server would never know of
 * them: this posts the refusal's kind and the call's name, and nothing else,
 * to Bench's own route, which writes the alert naming the member from their
 * session (app/lib/server/turnkey-refusal-report.ts).
 *
 * Best effort and quiet: one report per kind and call a minute from a page,
 * sent without waiting, and a report that fails is let go. Turnkey's words
 * aren't sent: they can name the member's organization.
 */
import {
  TURNKEY_REFUSAL_ROUTE,
  type BrowserTurnkeyCall,
  type TurnkeyRefusal,
} from "./refusals";

/** How long a page keeps quiet after a report of one kind and call. */
export const REPORT_EVERY_MS = 60_000;

/** How a report is sent: the page's `fetch`, as far as a report uses it. */
export type SendReport = (url: string, init: RequestInit) => Promise<unknown>;

/** What a report is sent with, for tests. */
export type ReporterDependencies = {
  fetch?: SendReport;
  now?: () => number;
};

/** A reporter with its own memory of what it sent. */
export function createRefusalReporter({
  fetch: send = (url, init) => globalThis.fetch(url, init),
  now = Date.now,
}: ReporterDependencies = {}) {
  const sentAt = new Map<string, number>();
  return (refusal: TurnkeyRefusal, call: BrowserTurnkeyCall): void => {
    const key = `${refusal}:${call}`;
    const at = now();
    const last = sentAt.get(key);
    if (last !== undefined && at - last < REPORT_EVERY_MS && at >= last) return;
    sentAt.set(key, at);
    try {
      void send(TURNKEY_REFUSAL_ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refusal, call }),
        credentials: "same-origin",
        // Sent even if the page is left in the meantime.
        keepalive: true,
      }).catch(() => {});
    } catch {
      // No fetch here: nothing to tell.
    }
  };
}

/** This page's reporter (turnkey/client.ts). */
export const reportTurnkeyRefusal = createRefusalReporter();
