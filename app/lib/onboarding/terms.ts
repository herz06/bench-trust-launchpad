/**
 * Bench's terms as a member accepts them when signing up: a draft in plain
 * words, until Bench's real terms are supplied (docs/docs-index.md, step 9:
 * the real terms text is not in this step). The page shows them under a
 * line that says so (`TERMS_ARE_A_DRAFT`).
 *
 * - **One sentence has to be there:** that a member's trusted sale opens at
 *   their first connection. Signing up is the consent to it
 *   (docs/creator-withdrawal-model.md, Token creation and trusted sale
 *   opening, rule 3).
 * - **Every other sentence says what docs/ says** (README__Bench.md;
 *   connections-and-approvals.md, sections 1 and 7), and no more: no rule
 *   is made up here, and nothing is promised that the docs don't say.
 * - **A change of the text is a new version.** A member accepts a version,
 *   and that record is never changed (the `terms_acceptances` table). So
 *   whoever changes a sentence gives `TERMS_VERSION` a new value with it:
 *   everyone is then asked again, and nobody is on record for a text they
 *   didn't see. terms.test.ts holds the two together.
 *
 * Shared with the page: no server-only code.
 */

/** The version a member accepts: what `terms_acceptances.version` holds. */
export const TERMS_VERSION = "draft-2026-11-25";

/** True until Bench's real terms replace this text. */
export const TERMS_ARE_A_DRAFT = true;

export const TERMS: readonly { heading: string; text: string }[] = [
  {
    heading: "Your account, your wallet and your token number",
    text: "You sign up with your X account. Every account gets a Solana wallet; only SOL can be sent to it. Everyone who signs up also gets a token number at sign-up: your token is named TT followed by that number.",
  },
  {
    heading: "Your trusted sale opens at your first connection",
    text: "Your trusted sale opens at your first connection. Signing up is your consent to that: your token is created automatically then, and you don't need to do or sign anything. Nothing goes live without you: only you can close your trusted sale, which launches your token.",
  },
  {
    heading: "Invitations and connections are permanent",
    text: "An invitation you send is permanent. It shows your token number, and how much money you are trusted with, to the person you invite. An accepted invitation is a connection, and a connection can't be removed. The people you are connected with see who is behind your token and what you invest in, and can take part in your trusted sale while it is open.",
  },
  {
    heading: "Your profile can turn public for good",
    text: "Who is behind your token is shown only to your connections and to the people you invited. Once you publish your profile, or once you have pulled liquidity, it is public for good: everyone then sees which token is yours and what you invest in. After a pull your image also carries a red circle, for good.",
  },
  {
    heading: "A token's owner can take all the money in it",
    text: "The owner of a live token can pull all the SOL in their token's pool at once, at any time, which drops the price to near zero. Whoever buys a token knows this up front. Money put into a trusted sale buys the token at its launch, and can be pulled like the rest from then on. The owner holds no tokens, and nobody can create new ones.",
  },
  {
    heading: "You sign for your wallet, Bench doesn't",
    text: "Every transaction of yours carries your own signature: Bench's server never signs for a member. Signing in needs your X account and your passkey; your session then signs what you do on Bench, and a pull asks for your passkey again. Bench can't block a pull, and can't keep you from taking your SOL back out of a trusted sale while it is open.",
  },
];
