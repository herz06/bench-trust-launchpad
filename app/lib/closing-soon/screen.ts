/**
 * What "closing soon" shows (docs/creator-withdrawal-model.md, Closing the
 * trusted sale, rule 7), as plain functions: My Token's box and its
 * confirmation (app/components/site/profile-view.tsx), and when a
 * connection's picture has the green circle (connections-view.tsx). The
 * words are the user's (2026-11-27): the box is headed "Closing soon", its
 * button says "Announce Close", and the mail names nobody. No server-only
 * code.
 */
import type { TokenStage } from "../connections/screen";
import type { MyTokenView } from "../my-token/screen";

/** The box's heading. */
export const CLOSING_SOON_TITLE = "Closing soon";
/** Its button, and the confirmation's (decided 2026-11-27: "it should read Announce Close"). */
export const CLOSING_SOON_BUTTON = "Announce Close";
/** The button once pressed, greyed out while the signal shows. */
export const CLOSING_SOON_DONE = "Announced";

export const CLOSING_SOON_CONFIRM_TITLE = "Announce that you're closing soon?";
/** The user's words, 2026-12-02. */
export const CLOSING_SOON_CONFIRM_TEXT =
  "Share that you intend to close the sale soon. Your connections will see a green circle around your profile.";

/** What a connection's green circle says on hover, and to whoever can't see it. */
export const CLOSING_SOON_LABEL = "Closing their Trusted Sale soon";

/** What My Token's "Closing soon" box offers. */
export type ClosingSoonBox =
  /** The button: the sale is open, launches are open, and no signal shows. */
  | { kind: "offer" }
  /** A signal shows until `until` (Unix seconds): the button is greyed out. */
  | { kind: "active"; until: number }
  /** Bench hasn't opened launches: nobody can close yet, so nothing is offered. */
  | { kind: "launches_closed" }
  /** Bench has paused closing for everyone (close-sale/paused.ts): nobody can close for now, so nothing is offered. */
  | { kind: "closes_paused" }
  /** Not read yet: the button waits. */
  | { kind: "loading" };

/**
 * The box, while the owner's sale is open (or open again after a lapse);
 * none once it is closed and on a live token, where the slot holds Pull
 * liquidity. Offered on an empty sale too, and without a passkey for pulls:
 * the owner can close later either way.
 */
export function closingSoonBoxOf(input: {
  view: MyTokenView;
  /** Whether Bench's settings have launches open; null while not known. */
  launchesOpen: boolean | null;
  /** The owner's signal as Bench said it: until when, null for none; undefined while not read. */
  until: number | null | undefined;
  /** Whether Bench has paused closing for everyone, as Bench said it with the signal; null while not read. */
  allClosesPaused: boolean | null;
  /** Unix time now. */
  nowSeconds: number;
}): ClosingSoonBox | null {
  const { view } = input;
  if (view.kind !== "sale" || view.phase === "closed") return null;
  if (input.launchesOpen === false) return { kind: "launches_closed" };
  if (input.launchesOpen === null || input.until === undefined)
    return { kind: "loading" };
  // A signal that shows already runs its 3 days, paused or not.
  if (input.until !== null && input.until > input.nowSeconds)
    return { kind: "active", until: input.until };
  if (input.allClosesPaused === true) return { kind: "closes_paused" };
  return { kind: "offer" };
}

/** The user's words, 2026-12-02. Each connection still gets an email. */
const OFFER_TEXT =
  "Let your connections know you want to close your Trusted Sale soon. They see a green circle around your profile for the next three days.";

/** While Bench has paused closing for everyone: no button, as before launches open. */
const CLOSES_PAUSED_TEXT =
  "Closing is paused right now, so a close can't be announced.";

/** What the box says; `when` writes a moment (Unix seconds) in the reader's own time zone. */
export function closingSoonBoxText(
  box: ClosingSoonBox,
  when: (seconds: number) => string
): string {
  switch (box.kind) {
    case "offer":
    case "loading":
      return OFFER_TEXT;
    case "active":
      // In the confirmation's words (2026-12-02): the button stays greyed
      // out until then, which says when it can be announced again.
      return `Your connections see a green circle around your profile until ${when(box.until)}.`;
    case "launches_closed":
      return "Bench hasn't opened launches yet.";
    case "closes_paused":
      return CLOSES_PAUSED_TEXT;
  }
}

/** What the page says once a press has started the signal: how many emails go out. */
export function announcedText(mailed: number): string {
  if (mailed <= 0)
    return "Your connections see your green circle. None of them has an email address to tell.";
  return mailed === 1
    ? "Your connections are being told: 1 email is on its way."
    : `Your connections are being told: ${mailed.toLocaleString("en-US")} emails are on their way.`;
}

/** What the page says where a signal of the owner's shows already (another tab, another press). */
export function alreadyAnnouncedText(
  until: number,
  when: (seconds: number) => string
): string {
  return `Your connections were told already: you can announce it again from ${when(until)}.`;
}

/**
 * Whether a connection's picture has the green circle: their signal shows
 * at `nowSeconds`, and their token isn't live. The close ends it: a live
 * token never shows it, and while the page doesn't know where the token
 * stands, it shows nothing either.
 */
export function closingSoonShown(
  until: number | null,
  stage: TokenStage,
  nowSeconds: number
): boolean {
  return until !== null && until > nowSeconds && stage.kind === "sale";
}
