/**
 * What an owner's page reads from the chain to show what a fee claim would
 * pay them (docs/creator-withdrawal-model.md, Requirement 5): the token's
 * pool, the program's position in it, the token's SOL vault, the program's
 * fee account and the owner's wallet.
 *
 *   loadClaimable(reader, programId, { owner, mint, pool }) → Claimable | null
 *
 * It asks the browser's RPC only, never Bench. Bench's backend reads the same
 * accounts itself before it pays for a claim (app/lib/server/fee-chain.ts),
 * so what the page shows is what prepare will check.
 *
 * The reader is a parameter, so tests pass their own. No server-only code.
 */
import { createSolanaRpc, getBase64Encoder, type Address } from "@solana/kit";
import { findBenchFeesPda } from "../../generated/bench";
import { decodeDammPool, decodeDammPosition } from "../damm-pool";
import {
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { dlmmFeeAccountsOf, dlmmFeesOf } from "../dlmm/fee-read";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import { unclaimedFees } from "./claimable";
import {
  claimRefusal,
  previewFees,
  type ClaimRefusal,
  type FeePreview,
} from "./preview";

/** What the loader asks the browser's RPC; tests replace it. */
export type FeeChainReader = {
  /**
   * Each account's owner, lamports and data at "confirmed", in the order
   * asked; null where nothing lives.
   */
  accounts(
    addresses: readonly Address[]
  ): Promise<({ owner: Address; lamports: bigint; data: Uint8Array } | null)[]>;
  /** The rent minimum of an account without data, on this cluster. */
  rentMinimum(): Promise<bigint>;
};

/** The reader for the browser's RPC URL (the public one of the page's config). */
export function createFeeChainReader(rpcUrl: string): FeeChainReader {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async accounts(addresses) {
      const { value } = await rpc
        .getMultipleAccounts([...addresses], {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send();
      return value.map((account) =>
        account
          ? {
              owner: account.owner,
              lamports: BigInt(account.lamports),
              data: new Uint8Array(getBase64Encoder().encode(account.data[0])),
            }
          : null
      );
    },
    async rentMinimum() {
      return BigInt(
        await rpc
          .getMinimumBalanceForRentExemption(0n, { commitment: "confirmed" })
          .send()
      );
    },
  };
}

/** What a claim would pay the owner now, and whether Bench would relay it. */
export type Claimable = FeePreview & {
  /** Lamports the owner's wallet holds. */
  walletLamports: bigint;
  /** The rent minimum of an account without data, which the numbers use. */
  rentMinimum: bigint;
  /**
   * Why Bench would refuse a claim right now, with the code its prepare
   * route answers (preview.ts: claimRefusal); null if it would go through.
   */
  refusal: ClaimRefusal | null;
  /** Whether a claim would go through: `refusal` is null. */
  payable: boolean;
  /**
   * Only on DLMM Pro, only where it is so: DLMM Pro opened the token's pool
   * to everyone (app/lib/dlmm/pool.ts: dlmmPoolOpened). It earns the owner
   * no more fees, and a claim pays out only what already waits for them in
   * the token's SOL vault; with nothing waiting, `refusal` is
   * `claims_ended`.
   */
  opened?: true;
};

/**
 * What `claim_fees` would pay `token.owner` right now. `pool` is the one in
 * the token's launch record. null if the pool or the position isn't DAMM
 * v2's, which a live token's always are.
 *
 * A token on DLMM Pro (`dlmm`: its pool's accounts as its DLMM Pro record
 * names them) is read the same way, from its pool, its two tick arrays, the
 * position, the SOL vault, Bench's fee account and the owner's wallet in one
 * request (app/lib/dlmm/fee-read.ts). A pool DLMM Pro opened earns the
 * owner no more fees: a claim of it makes no call into the pool and pays
 * only what waits in the token's SOL vault (their half of fees Bench
 * collected before, payouts their wallet couldn't take). It is refused with
 * `claims_ended` only where nothing waits; otherwise the usual rules apply.
 */
export async function loadClaimable(
  reader: FeeChainReader,
  programId: Address,
  token: {
    owner: Address;
    mint: Address;
    pool: Address;
    dlmm?: DlmmPoolAccounts | null;
  }
): Promise<Claimable | null> {
  if (token.dlmm)
    return await loadDlmmClaimable(reader, programId, {
      owner: token.owner,
      mint: token.mint,
      dlmm: token.dlmm,
    });
  const accounts = await findPullAccounts(token, { programAddress: programId });
  const [[pool, position, saleVault, benchFees, wallet], rentMinimum] =
    await Promise.all([
      reader.accounts([
        token.pool,
        accounts.position,
        accounts.saleVault,
        accounts.benchFees,
        token.owner,
      ]),
      reader.rentMinimum(),
    ]);
  if (
    !pool ||
    !position ||
    pool.owner !== DAMM_V2_PROGRAM_ADDRESS ||
    position.owner !== DAMM_V2_PROGRAM_ADDRESS
  )
    return null;
  const decoded = decodeDammPosition(position.data);
  if (decoded.pool !== token.pool) return null;
  const preview = previewFees({
    // What the position hasn't claimed, as DAMM v2 counts it.
    fees: unclaimedFees(decodeDammPool(pool.data), decoded).lamports,
    saleVaultLamports: saleVault?.lamports ?? 0n,
    benchFeesLamports: benchFees?.lamports ?? 0n,
    rentMinimum,
  });
  const walletLamports = wallet?.lamports ?? 0n;
  const refusal = claimRefusal(preview.owner, walletLamports, rentMinimum);
  return {
    ...preview,
    walletLamports,
    rentMinimum,
    refusal,
    payable: refusal === null,
  };
}

/** `loadClaimable` for a token on DLMM Pro. */
async function loadDlmmClaimable(
  reader: FeeChainReader,
  programId: Address,
  token: { owner: Address; mint: Address; dlmm: DlmmPoolAccounts }
): Promise<Claimable | null> {
  const bench = await findDlmmTokenAccounts(token, programId);
  const [benchFeesAddress] = await findBenchFeesPda({
    programAddress: programId,
  });
  const [
    [
      pool,
      floorTickArray,
      topTickArray,
      position,
      saleVault,
      benchFees,
      wallet,
    ],
    rentMinimum,
  ] = await Promise.all([
    reader.accounts([
      ...dlmmFeeAccountsOf(token.dlmm),
      bench.saleVault,
      benchFeesAddress,
      token.owner,
    ]),
    reader.rentMinimum(),
  ]);
  const fees = dlmmFeesOf({
    address: token.dlmm.pool,
    mint: token.mint,
    bench: {
      tokenState: bench.tokenState,
      reserveX: token.dlmm.reserveX,
      reserveY: token.dlmm.reserveY,
    },
    pool,
    floorTickArray,
    topTickArray,
    position,
  });
  if (!fees) return null;
  // An opened pool's fees are no longer claimed: what waits is all a claim
  // pays.
  const preview = previewFees({
    fees: fees.opened ? 0n : fees.lamports,
    saleVaultLamports: saleVault?.lamports ?? 0n,
    benchFeesLamports: benchFees?.lamports ?? 0n,
    rentMinimum,
  });
  const walletLamports = wallet?.lamports ?? 0n;
  const refusal =
    fees.opened && preview.owner === 0n
      ? "claims_ended"
      : claimRefusal(preview.owner, walletLamports, rentMinimum);
  return {
    ...preview,
    walletLamports,
    rentMinimum,
    refusal,
    payable: refusal === null,
    ...(fees.opened ? { opened: true as const } : {}),
  };
}
