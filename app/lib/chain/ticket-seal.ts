/**
 * The two states a ticket's seal takes after its payout, as the program
 * writes them (`anchor/programs/bench/src/lib.rs`: `REFUND_WAITING`,
 * `TOKENS_WAITING_PREFIX`; `state/ticket.rs`: `Ticket::tokens_waiting`).
 * Shared by the server and the browser: no server-only code here.
 *
 * - `REFUND_WAITING` (32 bytes of 0xFF): the payout paid the tokens, and the
 *   refund waits in the ticket (its amount) for `claim_refund`.
 * - Tokens waiting (since the second review's H-04, 2026-11-27): the first 24
 *   bytes are 0xFE, the last 8 the tokens, little-endian. The payout worked
 *   out the tokens, but the depositor's token account couldn't take them
 *   (it isn't there, is held by another wallet, or has a delegate or a close
 *   authority), so they wait in the payout vault for `claim_tokens`. The
 *   ticket's amount is then a refund that waits too, or 0.
 *
 * A deposit's seal is never either (the program refuses them: `BadSeal`).
 */

/** The seal of a ticket whose refund waits in it. */
export const REFUND_WAITING_SEAL: Uint8Array = new Uint8Array(32).fill(0xff);

/** The first 24 bytes of the seal of a ticket whose tokens wait. */
export const TOKENS_WAITING_PREFIX: Uint8Array = new Uint8Array(24).fill(0xfe);

/** Whether `seal` is `REFUND_WAITING`. */
export function refundWaits(seal: ArrayLike<number>): boolean {
  if (seal.length !== 32) return false;
  for (let i = 0; i < 32; i++) if (seal[i] !== 0xff) return false;
  return true;
}

/** The tokens that wait for a ticket with this seal, or null if none do. */
export function tokensWaitingIn(seal: ArrayLike<number>): bigint | null {
  if (seal.length !== 32) return null;
  for (let i = 0; i < 24; i++) if (seal[i] !== 0xfe) return null;
  let tokens = 0n;
  for (let i = 31; i >= 24; i--) tokens = (tokens << 8n) | BigInt(seal[i]);
  return tokens;
}

/** The seal the program writes for a ticket whose `tokens` wait. */
export function tokensWaitingSeal(tokens: bigint): Uint8Array {
  if (tokens < 0n || tokens >= 1n << 64n)
    throw new RangeError("tokens out of range");
  const seal = new Uint8Array(32);
  seal.set(TOKENS_WAITING_PREFIX, 0);
  let left = tokens;
  for (let i = 24; i < 32; i++) {
    seal[i] = Number(left & 0xffn);
    left >>= 8n;
  }
  return seal;
}

/** Whether a deposit may carry `seal`: neither all zero nor a payout state. */
export function isDepositSeal(seal: ArrayLike<number>): boolean {
  if (seal.length !== 32) return false;
  let allZero = true;
  for (let i = 0; i < 32; i++) if (seal[i] !== 0) allZero = false;
  return !allZero && !refundWaits(seal) && tokensWaitingIn(seal) === null;
}
