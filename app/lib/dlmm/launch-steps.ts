/**
 * Where an account sits in Bench's two launch steps, `dlmm_create_pool` and
 * `dlmm_launch`, whichever build of the program ran them. A chain's history
 * keeps three builds' steps:
 *
 * - **the oldest** (devnet until 2026-11-25; TT 35 and TT 36, which stay
 *   live): both steps named 29 accounts, the global settings at 1;
 * - **the last** (release B, on devnet from 2026-11-25 until the fill's
 *   upgrade): the global settings taken out of both, so every account after
 *   them moved down one, and each step named 28;
 * - **today's** (step 15, the fill): the pool's creation as the last
 *   build's; the launch names the close's fill book too, at 26, right after
 *   the System Program: 29 accounts.
 *
 * So 28 accounts are a step of the last build or today's pool's creation,
 * which has the same order. 29 are a step of the oldest build or today's
 * launch: the oldest build's two steps named the System Program at 26,
 * where today's launch names its fill book, which never is the System
 * Program. Neither step takes an account beyond its own, in any build.
 *
 * Places here are today's: the generated client's order
 * (app/generated/bench/instructions/dlmmCreatePool.ts, dlmmLaunch.ts).
 * launch-steps.test.ts holds the three builds' orders, as each build's
 * interface file named them.
 *
 * No server-only code: it runs in a browser.
 */

/** How many accounts today's pool's creation names, as each step of the last build did. */
export const LAUNCH_STEP_ACCOUNTS = 28;
/** How many today's launch names: the close's fill book too. */
export const LAUNCH_ACCOUNTS = 29;
/** How many each step of the oldest build named: the global settings too, at 1. */
export const OLDEST_LAUNCH_STEP_ACCOUNTS = 29;
/** Where today's launch names the close's fill book. */
export const LAUNCH_FILL_BOOK_AT = 26;
/** Where the oldest build's two steps named the System Program (today's 25). */
const OLDEST_SYSTEM_PROGRAM_AT = 26;

/** The System Program's address. */
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

export type LaunchStep = "create-pool" | "launch";

/**
 * The account at today's place `at` in `step`'s `accounts`, from a step of
 * any build. Null for a list of another length, which is no such step of
 * any build, and for today's fill book in a launch from before the fill.
 * `isSystemProgram` tells the System Program among the accounts: an address
 * is compared with its address.
 */
export function launchStepAccount<T>(
  accounts: readonly T[],
  at: number,
  step: LaunchStep,
  isSystemProgram: (account: T) => boolean = (account) =>
    (account as unknown) === SYSTEM_PROGRAM
): T | null {
  const launch = step === "launch";
  const oldest =
    accounts.length === OLDEST_LAUNCH_STEP_ACCOUNTS &&
    isSystemProgram(accounts[OLDEST_SYSTEM_PROGRAM_AT]);
  // Today's launch.
  if (launch && accounts.length === LAUNCH_ACCOUNTS && !oldest)
    return accounts[at] ?? null;
  // A launch from before the fill has no fill book: today's places after
  // it were one place nearer.
  if (launch && at === LAUNCH_FILL_BOOK_AT) return null;
  const place = launch && at > LAUNCH_FILL_BOOK_AT ? at - 1 : at;
  // The oldest build: the global settings at 1.
  if (oldest) return accounts[place < 1 ? place : place + 1] ?? null;
  if (accounts.length === LAUNCH_STEP_ACCOUNTS) return accounts[place] ?? null;
  return null;
}
