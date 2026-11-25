/**
 * Bench's own accounts of a token that a pull, a claim and a collection
 * name, from the owner's wallet and the token's mint
 * (docs/creator-withdrawal-model.md, Pull). The pool's accounts are the
 * token's DLMM Pro record's (app/lib/dlmm/bench-addresses.ts).
 *
 * Pure address math with Kit: nothing here reads the chain. The browser
 * builds the pull from these, and Bench's relay checks a pull against them.
 */
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  LAUNCH_SEED,
  PULL_WSOL_SEED,
  SALE_VAULT_SEED,
  TOKEN_VAULT_SEED,
} from "../../generated/bench";

export type PullAccounts = {
  /** The program's settings, `["global"]`. */
  global: Address;
  /** The owner's pull keys, `["pull_keys", owner]`. */
  pullKeys: Address;
  /** The owner's token, `["token_state", owner]`. */
  tokenState: Address;
  /** The launched token's record, `["launch", mint]`. */
  launchRecord: Address;
  /** The unsold tokens, `["token_vault", mint]`. */
  tokenVault: Address;
  /** The token's SOL vault, `["sale_vault", mint]`. */
  saleVault: Address;
  /** The pull's SOL as wrapped SOL, inside the instruction only, `["pull_wsol", mint]`. */
  pullWsol: Address;
  /** Where Bench's half of the fees collects, `["bench_fees"]`. */
  benchFees: Address;
};

/**
 * Bench's accounts for `owner`'s token `mint`. A `pool` given with them
 * changes nothing: none of these follow from it.
 */
export async function findPullAccounts(
  input: { owner: Address; mint: Address; pool?: Address },
  config: { programAddress?: Address } = {}
): Promise<PullAccounts> {
  const programAddress = config.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const mint = getAddressEncoder().encode(input.mint);
  const bench = async (...seeds: ReadonlyUint8Array[]) =>
    (await getProgramDerivedAddress({ programAddress, seeds }))[0];
  const [[global], [pullKeys], [tokenState], [benchFees]] = await Promise.all([
    findGlobalPda({ programAddress }),
    findPullKeysPda({ owner: input.owner }, { programAddress }),
    findTokenStatePda({ owner: input.owner }, { programAddress }),
    findBenchFeesPda({ programAddress }),
  ]);
  return {
    global,
    pullKeys,
    tokenState,
    launchRecord: await bench(LAUNCH_SEED, mint),
    tokenVault: await bench(TOKEN_VAULT_SEED, mint),
    saleVault: await bench(SALE_VAULT_SEED, mint),
    pullWsol: await bench(PULL_WSOL_SEED, mint),
    benchFees,
  };
}
