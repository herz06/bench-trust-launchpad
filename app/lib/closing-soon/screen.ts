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
export const CLOSING_SOON_CONFIRM_TEXT =
  "Each of your connections gets an email saying that a connection is closing their Trusted Sale soon, and sees a green circle around your picture in their Connections for 3 days. It can't be taken back, and you can announce it again once the 3 days are over. Closing stays up to you: nothing changes on-chain.";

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
  /** Unix time now. */
  nowSeconds: number;
}): ClosingSoonBox | null {
  const { view } = input;
  if (view.kind !== "sale" || view.phase === "closed") return null;
  if (input.launchesOpen === false) return { kind: "launches_closed" };
  if (input.launchesOpen === null || input.until === undefined)
    return { kind: "loading" };
  if (input.until !== null && input.until > input.nowSeconds)
    return { kind: "active", until: input.until };
  return { kind: "offer" };
}

const OFFER_TEXT =
  "Let your connections know you mean to close your Trusted Sale soon. Each of them gets an email, and your picture has a green circle in their Connections for 3 days. Nothing changes on-chain.";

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
      return `Your connections know you're closing soon. Your green circle shows until ${when(box.until)}, and after that you can announce it again.`;
    case "launches_closed":
      return "Bench hasn't opened launches yet.";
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
