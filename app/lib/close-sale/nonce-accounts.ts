/**
 * Where Bench's durable nonce accounts for `close_sale` live
 * (docs/creator-withdrawal-model.md, Launch reliability, item 1): account i
 * sits at `createAccountWithSeed(bench_payer, "close-nonce-<i>", System
 * Program)`, so the pool follows from bench_payer's address alone. Only
 * bench_payer can create an account at such an address, as its base.
 *
 * Worked out in one place: Bench's server picks and checks a close's nonce
 * account with it (app/lib/server/close-nonces.ts), and an owner's browser
 * holds a close Bench prepared to it before the wallet signs (./client.ts:
 * checkPreparedClose). Nothing here reads the chain, and there is no
 * server-only code.
 */
import { address, createAddressWithSeed, type Address } from "@solana/kit";

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");

/** Account i's seed is this prefix and i in decimal. */
export const CLOSE_NONCE_SEED_PREFIX = "close-nonce-";
/**
 * The pool's upper bound: indexes 0 to 31. The relay accepts no nonce account
 * beyond it, and the whole pool is read in one `getMultipleAccounts` request
 * (which takes at most 100 addresses).
 */
export const MAX_CLOSE_NONCES = 32;

/** The seed of the pool's account `index`: `close-nonce-<index>`. */
export function closeNonceSeed(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_CLOSE_NONCES)
    throw new RangeError(
      `A close nonce's index runs from 0 to ${MAX_CLOSE_NONCES - 1}`
    );
  return `${CLOSE_NONCE_SEED_PREFIX}${index}`;
}

/** The address of the pool's account `index`, derived from bench_payer and its seed. */
export async function closeNonceAddress(
  benchPayer: Address,
  index: number
): Promise<Address> {
  return await createAddressWithSeed({
    baseAddress: benchPayer,
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    seed: closeNonceSeed(index),
  });
}

/** The pool's first `count` addresses, in index order (all of them by default). */
export async function closeNonceAddresses(
  benchPayer: Address,
  count: number = MAX_CLOSE_NONCES
): Promise<Address[]> {
  return await Promise.all(
    Array.from({ length: count }, (_, index) =>
      closeNonceAddress(benchPayer, index)
    )
  );
}
