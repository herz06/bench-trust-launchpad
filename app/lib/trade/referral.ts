import { findAssociatedTokenPda } from "@solana-program/token";
import { getAddressDecoder, type Address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";

/**
 * Where the referral share of a trade made on Bench goes
 * (docs/fee-schedule.md, section 4; docs/creator-withdrawal-model.md, Fees):
 * the treasury's associated wrapped-SOL account. DLMM Pro pays a fifth of
 * its own share of each trading fee into the referral account a swap
 * names, in wrapped SOL (docs/dlmm-pro.md): 2% of the fee in a pool through
 * Bench's config, 4% in a launch pool from before it.
 *
 * A swap that names a referral account which isn't there fails, so a trade
 * names it only after the page has read it and found it to be what it
 * should be (`isReferralAccount`): a missing account costs Bench its share
 * of that trade and never a member their trade.
 *
 * Browser-safe: the page works the address out itself from the treasury in
 * Bench's settings on the chain, and asks no server for it.
 */

/** The treasury's associated wrapped-SOL account. */
export async function findReferralAccount(treasury: Address): Promise<Address> {
  const [account] = await findAssociatedTokenPda({
    owner: treasury,
    mint: WSOL_MINT_ADDRESS,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return account;
}

/** An SPL token account's size, and where its mint, its owner and its state sit. */
const TOKEN_ACCOUNT_SIZE = 165;
const MINT_OFFSET = 0;
const OWNER_OFFSET = 32;
const STATE_OFFSET = 108;
const STATE_INITIALIZED = 1;

/**
 * Whether `account` is a wrapped-SOL account of the treasury's that a swap
 * can pay into: the Token program's, of a token account's size, for
 * wrapped SOL, owned by the treasury, and initialized (not frozen).
 */
export function isReferralAccount(
  account: { owner: Address; data: Uint8Array } | null,
  treasury: Address
): boolean {
  if (
    !account ||
    account.owner !== TOKEN_PROGRAM_ADDRESS ||
    account.data.length !== TOKEN_ACCOUNT_SIZE
  )
    return false;
  const decoder = getAddressDecoder();
  return (
    decoder.decode(account.data, MINT_OFFSET) === WSOL_MINT_ADDRESS &&
    decoder.decode(account.data, OWNER_OFFSET) === treasury &&
    account.data[STATE_OFFSET] === STATE_INITIALIZED
  );
}
