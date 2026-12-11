/**
 * Where an account sits in Bench's two launch steps, `dlmm_create_pool` and
 * `dlmm_launch`, whichever build of the program ran them. A chain's history
 * keeps five builds' steps:
 *
 * - **the oldest** (devnet until 2026-11-25; TT 35 and TT 36, which stay
 *   live): both steps named 29 accounts, the global settings at 1;
 * - **release B** (on devnet from 2026-11-25 until the fill's upgrade): the
 *   global settings taken out of both, so every account after them moved
 *   down one, and each step named 28;
 * - **the fill's** (step 15): the pool's creation as release B's; the
 *   launch names the close's fill book too, at 26, right after the System
 *   Program: 29 accounts;
 * - **the config's** (Bench's config, 2026-12-10): the launch as the fill's
 *   build's; the pool's creation names Bench's config at 2 and the PDA that
 *   signs for it at 8, and no longer the two accounts the earlier builds
 *   showed DLMM Pro (`launch_tokens`, `launch_wsol`): 28 accounts again;
 * - **today's** (the launch's guard, step 58): the launch as before; the
 *   pool's creation as the config's build's, and after its System Program,
 *   at 26, the launch's wrapped-SOL account once more (the step leaves a
 *   guard in the pool, and DLMM Pro's add names one): 29 accounts.
 *
 * So a launch of 29 accounts is the oldest build's or a later one's: the
 * oldest build's two steps named the System Program at 26, where the later
 * launches name the fill book, which never is the System Program; 28 is
 * release B's. A pool's creation of 29 accounts is the oldest build's or
 * today's, which names its wrapped-SOL account at 26, never the System
 * Program either; of 28, the config's build's names the wrapped-SOL mint at
 * 6, release B's and the fill build's at 5, where the later ones name the
 * token's mint, which never is wrapped SOL. Neither step takes an account
 * beyond its own, in any build.
 *
 * Places here are today's: the generated client's order
 * (app/generated/bench/instructions/dlmmCreatePool.ts, dlmmLaunch.ts).
 * launch-steps.test.ts holds the five builds' orders, as each build's
 * interface file named them.
 *
 * No server-only code: it runs in a browser.
 */

import { WSOL_MINT_ADDRESS } from "../launch-addresses";

/** How many accounts today's pool's creation names: the launch's wrapped-SOL account too. */
export const CREATE_POOL_ACCOUNTS = 29;
/** Where today's pool's creation names the launch's wrapped-SOL account: right after the System Program. */
export const CREATE_POOL_LAUNCH_WSOL_AT = 26;
/** How many the pool's creation named before the guard, as each step of release B did. */
export const LAUNCH_STEP_ACCOUNTS = 28;
/** How many today's launch names: the close's fill book too. */
export const LAUNCH_ACCOUNTS = 29;
/** How many each step of the oldest build named: the global settings too, at 1. */
export const OLDEST_LAUNCH_STEP_ACCOUNTS = 29;
/** Where today's launch names the close's fill book. */
export const LAUNCH_FILL_BOOK_AT = 26;
/** Where the oldest build's two steps named the System Program (today's 25). */
const OLDEST_SYSTEM_PROGRAM_AT = 26;
/** Where today's pool's creation names the wrapped-SOL mint; the builds before Bench's config named it one place nearer. */
export const CREATE_POOL_WSOL_MINT_AT = 6;
/**
 * Today's places in the pool's creation, at the places the builds before
 * Bench's config named them (release B's, the fill build's), the global
 * settings of the oldest build left out: today's 2 (Bench's config) and 8
 * (the PDA that signs for it) weren't there; their 2 to 7 are today's 3 to
 * 7 and 9; from 10 to the System Program at 25 the places are the same.
 */
// prettier-ignore
const BEFORE_CONFIG_CREATE_POOL_PLACES: readonly (number | null)[] = [
  0, 1, null, 2, 3, 4, 5, 6, null, 7,
];
/** Where those builds named the launch's wrapped-SOL account, the same address as today's. */
const BEFORE_CONFIG_LAUNCH_WSOL_AT = 9;

/** Today's place `at` in the pool's creation, at the place those builds named it; null where they named no such account. */
function beforeConfigCreatePoolPlace(at: number): number | null {
  if (at < BEFORE_CONFIG_CREATE_POOL_PLACES.length)
    return BEFORE_CONFIG_CREATE_POOL_PLACES[at];
  if (at === CREATE_POOL_LAUNCH_WSOL_AT) return BEFORE_CONFIG_LAUNCH_WSOL_AT;
  // Past it: the two accounts every instruction of Bench's ends with.
  return at > CREATE_POOL_LAUNCH_WSOL_AT ? at - 1 : at;
}

/** The System Program's address. */
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

export type LaunchStep = "create-pool" | "launch";

/**
 * The account at today's place `at` in `step`'s `accounts`, from a step of
 * any build. Null for a list of another length, which is no such step of
 * any build; for today's fill book in a launch from before the fill; for
 * Bench's config and its PDA in a pool's creation from before the config;
 * and for the launch's wrapped-SOL account in the config's build's pool's
 * creation, the one build that named none there.
 * `isSystemProgram` and `isWrappedSolMint` tell those two among the
 * accounts: an address is compared with their addresses.
 */
export function launchStepAccount<T>(
  accounts: readonly T[],
  at: number,
  step: LaunchStep,
  isSystemProgram: (account: T) => boolean = (account) =>
    (account as unknown) === SYSTEM_PROGRAM,
  isWrappedSolMint: (account: T) => boolean = (account) =>
    (account as unknown) === WSOL_MINT_ADDRESS
): T | null {
  const launch = step === "launch";
  const oldest =
    accounts.length === OLDEST_LAUNCH_STEP_ACCOUNTS &&
    isSystemProgram(accounts[OLDEST_SYSTEM_PROGRAM_AT]);
  // Today's launch.
  if (launch && accounts.length === LAUNCH_ACCOUNTS && !oldest)
    return accounts[at] ?? null;
  if (
    !launch &&
    !oldest &&
    isWrappedSolMint(accounts[CREATE_POOL_WSOL_MINT_AT])
  ) {
    // Today's pool's creation.
    if (accounts.length === CREATE_POOL_ACCOUNTS) return accounts[at] ?? null;
    // The config's build's: today's without the launch's wrapped-SOL
    // account, so the two accounts after it were one place nearer.
    if (accounts.length !== LAUNCH_STEP_ACCOUNTS) return null;
    if (at === CREATE_POOL_LAUNCH_WSOL_AT) return null;
    return accounts[at > CREATE_POOL_LAUNCH_WSOL_AT ? at - 1 : at] ?? null;
  }
  // A launch from before the fill has no fill book: today's places after
  // it were one place nearer. A pool's creation from before Bench's config
  // has neither the config nor its PDA, named the rest of its first ten
  // nearer, and its wrapped-SOL account among them.
  if (launch && at === LAUNCH_FILL_BOOK_AT) return null;
  const place = launch
    ? at > LAUNCH_FILL_BOOK_AT
      ? at - 1
      : at
    : beforeConfigCreatePoolPlace(at);
  if (place === null) return null;
  // The oldest build: the global settings at 1.
  if (oldest) return accounts[place < 1 ? place : place + 1] ?? null;
  if (accounts.length === LAUNCH_STEP_ACCOUNTS) return accounts[place] ?? null;
  return null;
}
