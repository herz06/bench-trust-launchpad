/**
 * Bench's own trial tokens (docs/docs-index.md, step 19): the tokens of the
 * test accounts that try a launch on mainnet right after launches open,
 * before anything is announced. They are told apart from members' tokens by
 * their numbers alone, which lie far above any member's:
 *
 * - a test account gets its number from this range when it first signs in
 *   (app/lib/server/signup.ts; TRIAL_X_USER_IDS names the accounts);
 * - the name and the description in such a token's file say that it is a
 *   test token (app/lib/server/token-metadata.ts); on-chain it is `TT <n>`
 *   like every token, since the program names it;
 * - Bench's lists leave these tokens out unless TRIAL_TOKENS_SHOWN is set
 *   (app/lib/server/trial-filter.ts).
 *
 * No secrets and no server state here: the range is public, like the numbers.
 */

/** The first trial number. Members' numbers count up from 1 and never get here. */
export const TRIAL_TOKEN_NUMBER_MIN = 99_000_001;
/** The last: the highest number the program takes (`TT` and 8 digits). */
export const TRIAL_TOKEN_NUMBER_MAX = 99_999_999;

/** Whether `number` is a trial token's. */
export function isTrialTokenNumber(number: number): boolean {
  return (
    Number.isInteger(number) &&
    number >= TRIAL_TOKEN_NUMBER_MIN &&
    number <= TRIAL_TOKEN_NUMBER_MAX
  );
}
