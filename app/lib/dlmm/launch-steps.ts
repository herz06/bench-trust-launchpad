/**
 * Where an account sits in Bench's two launch steps, `dlmm_create_pool` and
 * `dlmm_launch`, whichever build of the program ran them.
 *
 * Today's build takes the global settings out of both: they were account 1,
 * so every account after it moved down one, and each step names 28. A
 * chain's history keeps the previous build's steps, 29 accounts with the
 * global settings at 1, for every token launched before the upgrade (on
 * devnet TT 35 and TT 36, which stay live). A step says which build sent it
 * by how many accounts it names: neither step takes an account beyond its
 * own, in either build.
 *
 * Places here are today's: the generated client's order
 * (app/generated/bench/instructions/dlmmCreatePool.ts, dlmmLaunch.ts).
 * launch-steps.test.ts holds both builds' orders, as each build's interface
 * file named them.
 *
 * No server-only code: it runs in a browser.
 */

/** How many accounts a launch step of today's build names. */
export const LAUNCH_STEP_ACCOUNTS = 28;
/** How many a launch step of the previous build named: the global settings too, at 1. */
export const PREVIOUS_LAUNCH_STEP_ACCOUNTS = 29;

/**
 * The account at today's place `at` in a launch step's `accounts`, from a
 * step of either build: one place further in a step of the previous
 * build's. Null for a list of another length, which is no launch step
 * either build sent.
 */
export function launchStepAccount<T>(
  accounts: readonly T[],
  at: number
): T | null {
  if (accounts.length === LAUNCH_STEP_ACCOUNTS) return accounts[at] ?? null;
  if (accounts.length === PREVIOUS_LAUNCH_STEP_ACCOUNTS)
    return accounts[at < 1 ? at : at + 1] ?? null;
  return null;
}
