/**
 * Every address a token's launch touches, from its mint alone
 * (docs/creator-withdrawal-model.md, Presale and launch): Bench's own program
 * addresses and Meteora DAMM v2's for the pool. The position NFT's mint is a
 * program address of Bench, so the pool, its vaults and the position all
 * follow from the token's mint and Bench's DAMM v2 config.
 *
 * Pure address math with Kit: no Meteora SDK (it needs web3.js v1), and
 * nothing here reads the chain.
 */
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DAMM_POOL_CREATOR_SEED,
  LAUNCH_PAYER_SEED,
  LAUNCH_SEED,
  LAUNCH_WSOL_SEED,
  PAYOUT_VAULT_SEED,
  POSITION_NFT_MINT_SEED,
  SALE_VAULT_SEED,
  TOKEN_VAULT_SEED,
} from "../generated/bench";

/** Meteora DAMM v2 (the same address on mainnet and devnet). */
export const DAMM_V2_PROGRAM_ADDRESS = address(
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"
);
/** Wrapped SOL: token B of every Bench pool. */
export const WSOL_MINT_ADDRESS = address(
  "So11111111111111111111111111111111111111112"
);
/** The classic SPL Token program (Bench's tokens and wrapped SOL). */
export const TOKEN_PROGRAM_ADDRESS = address(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
/** Token-2022: DAMM v2's position NFTs. */
export const TOKEN_2022_PROGRAM_ADDRESS = address(
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
);

const text = (value: string): ReadonlyUint8Array =>
  new TextEncoder().encode(value);

export type LaunchAddresses = {
  /** The launched token's record, `["launch", mint]`. */
  launchRecord: Address;
  /** The token vault (the full supply until the launch), `["token_vault", mint]`. */
  tokenVault: Address;
  /** The trusted sale's SOL, `["sale_vault", mint]`. */
  saleVault: Address;
  /** The depositors' tokens until they're paid out, `["payout_vault", mint]`. */
  payoutVault: Address;
  /** DAMM v2's payer during the launch, `["launch_payer", mint]`. */
  launchPayer: Address;
  /** The presale as wrapped SOL during the launch, `["launch_wsol", mint]`. */
  launchWsol: Address;
  /** The pool creator authority of Bench's config, `["damm_pool_creator"]`. */
  poolCreator: Address;
  /** The position NFT's mint, `["position_nft_mint", mint]`. */
  positionNftMint: Address;
  /** DAMM v2: the token account holding the position NFT. */
  positionNftAccount: Address;
  /** DAMM v2: the pool for this config and pair. */
  pool: Address;
  /** DAMM v2: the position. */
  position: Address;
  /** DAMM v2: the pool's token vault. */
  dammTokenAVault: Address;
  /** DAMM v2: the pool's wrapped-SOL vault. */
  dammTokenBVault: Address;
  /** DAMM v2's pool authority. */
  poolAuthority: Address;
  /** DAMM v2's event authority. */
  dammEventAuthority: Address;
};

/**
 * The launch's addresses for `mint` and Bench's DAMM v2 config. DAMM v2 seeds
 * a config pool with the pair's larger mint first (raw bytes); Bench's mints
 * sort before wrapped SOL (docs/token-order-requirement.md), but the order is
 * computed here either way.
 */
export async function findLaunchAddresses(
  input: { mint: Address; dammConfig: Address },
  config: { programAddress?: Address } = {}
): Promise<LaunchAddresses> {
  const programAddress = config.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const encoder = getAddressEncoder();
  const mint = encoder.encode(input.mint);
  const wsol = encoder.encode(WSOL_MINT_ADDRESS);
  const bench = async (...seeds: ReadonlyUint8Array[]) =>
    (await getProgramDerivedAddress({ programAddress, seeds }))[0];
  const damm = async (...seeds: ReadonlyUint8Array[]) =>
    (
      await getProgramDerivedAddress({
        programAddress: DAMM_V2_PROGRAM_ADDRESS,
        seeds,
      })
    )[0];

  const mintIsLarger = compareBytes(mint, wsol) > 0;
  const [first, second] = mintIsLarger ? [mint, wsol] : [wsol, mint];
  const positionNftMint = await bench(POSITION_NFT_MINT_SEED, mint);
  const nftMint = encoder.encode(positionNftMint);
  const pool = await damm(
    text("pool"),
    encoder.encode(input.dammConfig),
    first,
    second
  );
  const poolBytes = encoder.encode(pool);
  return {
    launchRecord: await bench(LAUNCH_SEED, mint),
    tokenVault: await bench(TOKEN_VAULT_SEED, mint),
    saleVault: await bench(SALE_VAULT_SEED, mint),
    payoutVault: await bench(PAYOUT_VAULT_SEED, mint),
    launchPayer: await bench(LAUNCH_PAYER_SEED, mint),
    launchWsol: await bench(LAUNCH_WSOL_SEED, mint),
    poolCreator: await bench(DAMM_POOL_CREATOR_SEED),
    positionNftMint,
    positionNftAccount: await damm(text("position_nft_account"), nftMint),
    pool,
    position: await damm(text("position"), nftMint),
    dammTokenAVault: await damm(text("token_vault"), mint, poolBytes),
    dammTokenBVault: await damm(text("token_vault"), wsol, poolBytes),
    poolAuthority: await damm(text("pool_authority")),
    dammEventAuthority: await damm(text("__event_authority")),
  };
}

function compareBytes(a: ArrayLike<number>, b: ArrayLike<number>): -1 | 0 | 1 {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
