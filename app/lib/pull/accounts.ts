/**
 * Every account a pull (`withdraw_all`) names, from the owner's wallet, the
 * token's mint and its pool (docs/creator-withdrawal-model.md, Pull and
 * restart). `reseed` names some of the same.
 *
 * The pool is the one in the token's launch record (`["launch", mint]`), read
 * from the chain: its address depends on the DAMM v2 config the token was
 * launched through, and the settings may name another one by now. Everything
 * else follows from the owner and the mint.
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
  POSITION_NFT_MINT_SEED,
  PULL_WSOL_SEED,
  SALE_VAULT_SEED,
  TOKEN_VAULT_SEED,
} from "../../generated/bench";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";

const text = (value: string): ReadonlyUint8Array =>
  new TextEncoder().encode(value);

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
  /** DAMM v2: the program-owned position. */
  position: Address;
  /** DAMM v2: the token account holding the position's NFT. */
  positionNftAccount: Address;
  /** DAMM v2: the pool's token vault. */
  dammTokenAVault: Address;
  /** DAMM v2: the pool's wrapped-SOL vault. */
  dammTokenBVault: Address;
  /** DAMM v2's pool authority. */
  poolAuthority: Address;
  /** DAMM v2's event authority. */
  dammEventAuthority: Address;
};

/** The pull's accounts for `owner`'s token `mint` and its `pool`. */
export async function findPullAccounts(
  input: { owner: Address; mint: Address; pool: Address },
  config: { programAddress?: Address } = {}
): Promise<PullAccounts> {
  const programAddress = config.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const encoder = getAddressEncoder();
  const mint = encoder.encode(input.mint);
  const pool = encoder.encode(input.pool);
  const bench = async (...seeds: ReadonlyUint8Array[]) =>
    (await getProgramDerivedAddress({ programAddress, seeds }))[0];
  const damm = async (...seeds: ReadonlyUint8Array[]) =>
    (
      await getProgramDerivedAddress({
        programAddress: DAMM_V2_PROGRAM_ADDRESS,
        seeds,
      })
    )[0];

  // The position's NFT mint is a program address of Bench, so the position
  // follows from the token's mint.
  const nftMint = encoder.encode(await bench(POSITION_NFT_MINT_SEED, mint));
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
    position: await damm(text("position"), nftMint),
    positionNftAccount: await damm(text("position_nft_account"), nftMint),
    dammTokenAVault: await damm(text("token_vault"), mint, pool),
    dammTokenBVault: await damm(
      text("token_vault"),
      encoder.encode(WSOL_MINT_ADDRESS),
      pool
    ),
    poolAuthority: await damm(text("pool_authority")),
    dammEventAuthority: await damm(text("__event_authority")),
  };
}
