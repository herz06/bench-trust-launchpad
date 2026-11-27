/**
 * What Bench's program pays SOL into: a plain wallet, an account of the
 * System Program without data (docs/creator-withdrawal-model.md, Known
 * limits; anchor/programs/bench/src/wallet.rs: is_plain_wallet; the audit's
 * finding S003, 2026-11-26).
 *
 * A wallet's key can sign its account over to another program (the System
 * Program's `Assign`), give it data (`Allocate`), or make it a nonce
 * account. Whoever controls that program, or the nonce's authority, could
 * then take what is paid into it, with no signature of the wallet's. So the
 * program pays SOL into a plain wallet only. Otherwise the SOL waits where
 * it is (a pull's payout in the token's SOL vault, a refund in its ticket),
 * or the payment is refused (a fee claim, a refund's claim, a take-back
 * from the trusted sale). Bench's own flows never change a wallet so; a
 * takeover of its signing, such as a copied session, can. In practice it
 * stays so, and Bench names no other wallet to pay instead (decided
 * 2026-11-26).
 *
 * The owner's page, the trusted sale's relay and the settle job decide by
 * this rule before anyone signs or pays for anything. No server-only code.
 */
import { address, type Address } from "@solana/kit";

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");

/** A wallet's account as the chain has it: null where nothing lives there, which holds nothing. */
export type WalletAccount = {
  owner: Address;
  lamports: bigint;
  data: ArrayLike<number>;
} | null;

/**
 * Whether `account` is a plain wallet, as the program decides it: its
 * program is the System Program and it holds no data. Nothing at the
 * address is one too: a payment creates a System Program account without
 * data there.
 */
export function isPlainWallet(
  account: Pick<NonNullable<WalletAccount>, "owner" | "data"> | null | undefined
): boolean {
  return (
    !account ||
    (account.owner === SYSTEM_PROGRAM_ADDRESS && account.data.length === 0)
  );
}
