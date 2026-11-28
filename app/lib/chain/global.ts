/**
 * Bench's payer as the program's global settings name it, read by a
 * member's own browser from the chain (the second review's H-37 and H-38):
 * the only key that may pay what Bench prepares for a member, or lend a
 * pull's rent. A page never takes it from Bench's answers: a wrong answer
 * could otherwise name someone else's key, and whoever holds it would
 * decide whether and when the member's transaction lands.
 *
 * The reader is a parameter (the browser's RPC, app/lib/pull/chain.ts:
 * createPullChainReader), so tests pass their own. No server-only code.
 */
import { address, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  getGlobalDecoder,
  getGlobalSize,
  GLOBAL_DISCRIMINATOR,
} from "../../generated/bench";

/** What this asks of the chain: one account, at "confirmed"; null where nothing lives there. */
export type GlobalReader = {
  account(
    address: Address
  ): Promise<{ owner: Address; data: Uint8Array } | null>;
};

/** An address of 32 zero bytes: what the settings hold for a key not set yet. */
const UNSET = address("11111111111111111111111111111111");

/**
 * Bench's payer as `programAddress`'s global settings name it. Null where
 * the settings can't be read, aren't the program's own account of their
 * size and kind, or name no payer yet. A read that fails throws: the
 * caller says the settings can't be read.
 */
export async function readGlobalBenchPayer(
  reader: GlobalReader,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address | null> {
  const [at] = await findGlobalPda({ programAddress });
  const account = await reader.account(at);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getGlobalSize() ||
    !GLOBAL_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  try {
    const payer = getGlobalDecoder().decode(account.data).benchPayer;
    return payer === UNSET ? null : payer;
  } catch {
    return null;
  }
}
