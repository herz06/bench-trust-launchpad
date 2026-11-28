/**
 * The round of a token's trusted sale (app/lib/trusted-sale/seal.ts:
 * saleRoundOf; the second review's H-24), read by a member's own browser
 * from the chain, for the secret a new order is sealed with. Bench's answers
 * never say it.
 *
 * The token's vault names its token state: the vault's authority. The
 * reader is a parameter (the browser's RPC, app/lib/pull/chain.ts:
 * createPullChainReader), so tests pass their own. No server-only code.
 */
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  findTokenVaultPda,
  getTokenStateDecoder,
  getTokenStateSize,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import { saleRoundOf } from "../trusted-sale/seal";
import type { GlobalReader } from "./global";
import { decodeTokenAccount } from "./token-account";

/**
 * The round of `mint`'s trusted sale. Null where the token isn't Bench's,
 * or isn't as the program keeps it: its vault, its token state for this
 * mint, at the owner's address. A read that fails throws.
 */
export async function readSaleRound(
  reader: GlobalReader,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<bigint | null> {
  const [vaultAt] = await findTokenVaultPda({ mint }, { programAddress });
  const vault = await reader.account(vaultAt);
  if (!vault || vault.owner !== TOKEN_PROGRAM_ADDRESS) return null;
  const held = decodeTokenAccount(vault.data);
  if (!held || held.mint !== mint) return null;
  const account = await reader.account(held.owner);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenStateSize() ||
    !TOKEN_STATE_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  let state;
  try {
    state = getTokenStateDecoder().decode(account.data);
  } catch {
    return null;
  }
  if (state.mint !== mint) return null;
  const [expected] = await findTokenStatePda(
    { owner: state.owner },
    { programAddress }
  );
  if (expected !== held.owner) return null;
  return saleRoundOf(state);
}

/**
 * `readSaleRound` through a reader with `getAccount` (the server's
 * AccountReader: app/lib/server/token-chain.ts), for the scripts and tests
 * that act as a member's browser. Throws where the sale can't be read.
 */
export async function saleRoundThrough(
  accounts: {
    getAccount(
      address: Address
    ): Promise<{ owner: Address; data: Uint8Array } | null>;
  },
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<bigint> {
  const round = await readSaleRound(
    { account: (address) => accounts.getAccount(address) },
    mint,
    programAddress
  );
  if (round === null) throw new Error("The sale can't be read");
  return round;
}
