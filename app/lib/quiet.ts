/**
 * The site's quiet switch: on while a pull is being confirmed, from the
 * owner's decision until the pull has ended. While it is on, no SWR read of
 * the site goes out, the session's included (app/components/site/
 * site-providers.tsx gives SWR `isPaused: isQuiet`), so the first request a
 * pull makes is Bench's relay (docs/creator-withdrawal-model.md, Pull
 * without warning 2 and 3). No server-only code.
 */
let quiet = false;

/** Whether the site is quiet now. */
export function isQuiet(): boolean {
  return quiet;
}

/** Turns the quiet on or off: on when a pull's confirmation opens, off once it is cancelled or the pull has ended. */
export function setQuiet(on: boolean): void {
  quiet = on;
}
