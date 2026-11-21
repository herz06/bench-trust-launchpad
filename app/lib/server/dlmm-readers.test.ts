/**
 * The server's readers of a live token on DLMM Pro: its venue with its DLMM
 * Pro record (token-venue.ts) and what a claim or a collection would move
 * (fee-chain.ts: readFeeState), on the made-up chain of the server's tests,
 * with the accounts the real program recorded
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json). No network:
 *   bun test --conditions=react-server app/lib/server/dlmm-readers.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import { address, getBase64Encoder, type Address } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  findBenchFeesPda,
  getDlmmPoolEncoder,
  getLaunchRecordEncoder,
} from "../../generated/bench";
import {
  dlmmPoolAccountsOf,
  findDlmmPoolRecordAddress,
  findDlmmTokenAccounts,
} from "../dlmm/bench-addresses";
import { previewFees } from "../claim-fees/preview";
import { DLMM_POOL_HEADER_SIZE } from "../dlmm/accounts";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { readFeeState } from "./fee-chain";
import { findLaunchRecordAddress } from "./launch-chain";
import { createFakeChain, rentFor } from "./test-token-chain";
import { readTokenVenue } from "./token-venue";

const PROGRAM = address(vectors.benchProgram);
const SYSTEM = address("11111111111111111111111111111111");
const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const CLAIM = vectors.claims[0];
const TOKEN = vectors.tokens.find((token) => token.name === CLAIM.token)!;
const MINT = address(TOKEN.mint);
const OWNER = address(TOKEN.owner);

/** A made-up chain holding the token's launch record (`amm` its AMM byte) and its DLMM Pro record. */
async function world(
  options: {
    amm?: number;
    dlmmRecord?: boolean;
    otherPool?: boolean;
    otherPosition?: boolean;
  } = {}
) {
  const chain = createFakeChain();
  const put = (
    at: Address,
    owner: Address,
    data: Uint8Array,
    lamports?: bigint
  ) =>
    chain.set({
      address: at,
      owner,
      lamports: lamports ?? rentFor(data.length),
      executable: false,
      data,
    });
  put(
    await findLaunchRecordAddress(MINT, PROGRAM),
    PROGRAM,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint: MINT,
        pool: address(TOKEN.pool),
        position: address(TOKEN.position),
        launchedAt: 1_790_000_000n,
        tokensBought: 1n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 255,
        positionNftMintBump: 255,
        restartPending: false,
        pulls: 0,
        lastPullAt: 0n,
        amm: options.amm ?? AMM_DLMM_PRO,
        reserved: new Uint8Array(50),
      })
    )
  );
  if (options.dlmmRecord !== false)
    put(
      await findDlmmPoolRecordAddress(MINT, PROGRAM),
      PROGRAM,
      Uint8Array.from(
        getDlmmPoolEncoder().encode({
          mint: MINT,
          pool: options.otherPool ? SYSTEM : address(TOKEN.pool),
          oracle: address(TOKEN.oracle),
          reserveX: address(TOKEN.reserveX),
          reserveY: address(TOKEN.reserveY),
          position: options.otherPosition ? SYSTEM : address(TOKEN.position),
          positionNftAccount: address(TOKEN.positionNftAccount),
          tickArrayLower: address(TOKEN.floorTickArray),
          tickArrayUpper: address(TOKEN.topTickArray),
          floorSqrtPrice: BigInt(vectors.template.floorSqrtPrice),
          floorTick: vectors.template.floorTick,
          topTick: vectors.template.topTick,
          tickSpacing: vectors.template.tickSpacing,
          orderLamports: BigInt(vectors.template.orderLamports),
          orderSaleTokens: BigInt(vectors.template.orderSaleTokens),
          createdAt: 1_790_000_000n,
          bump: 255,
          positionNftMintBump: 255,
          orderNftMintBump: 255,
          reserved: new Uint8Array(64),
        })
      )
    );
  // The pool, its tick arrays and the position as the recorded claim found them.
  put(address(TOKEN.pool), DLMM_PRO_PROGRAM_ADDRESS, bytes(CLAIM.pool));
  put(
    address(TOKEN.floorTickArray),
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(CLAIM.floorTickArray)
  );
  put(
    address(TOKEN.topTickArray),
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(CLAIM.topTickArray)
  );
  put(address(TOKEN.position), DLMM_PRO_PROGRAM_ADDRESS, bytes(CLAIM.position));
  return chain;
}

describe("a live token's venue on the server", () => {
  test("on DLMM Pro: the venue, the token's DLMM Pro record and its pool's accounts", async () => {
    const chain = await world();
    const found = await readTokenVenue(chain.reader, MINT, PROGRAM);
    expect(found?.venue).toEqual({
      amm: "dlmm",
      mint: MINT,
      pool: address(TOKEN.pool),
    });
    expect(found?.dlmm?.accounts).toEqual(
      await dlmmPoolAccountsOf({
        pool: address(TOKEN.pool),
        oracle: address(TOKEN.oracle),
        reserveX: address(TOKEN.reserveX),
        reserveY: address(TOKEN.reserveY),
        position: address(TOKEN.position),
        positionNftAccount: address(TOKEN.positionNftAccount),
        tickArrayLower: address(TOKEN.floorTickArray),
        tickArrayUpper: address(TOKEN.topTickArray),
      })
    );
  });

  test("on DAMM v2: no DLMM Pro record is asked for", async () => {
    const chain = await world({ amm: AMM_DAMM_V2, dlmmRecord: false });
    const found = await readTokenVenue(chain.reader, MINT, PROGRAM);
    expect(found?.venue.amm).toBe("damm");
    expect(found?.dlmm).toBeNull();
    // Not even read: a DAMM v2 token's pull, claim and collection cost no
    // read more than before DLMM Pro.
    expect(chain.reads).not.toContain(
      await findDlmmPoolRecordAddress(MINT, PROGRAM)
    );
  });

  test("not live: null; a DLMM Pro token without its record, or with another pool in it: refused", async () => {
    expect(
      await readTokenVenue(createFakeChain().reader, MINT, PROGRAM)
    ).toBeNull();
    await expect(
      readTokenVenue((await world({ dlmmRecord: false })).reader, MINT, PROGRAM)
    ).rejects.toThrow();
    await expect(
      readTokenVenue((await world({ otherPool: true })).reader, MINT, PROGRAM)
    ).rejects.toThrow();
    await expect(
      readTokenVenue(
        (await world({ otherPosition: true })).reader,
        MINT,
        PROGRAM
      )
    ).rejects.toThrow();
    await expect(
      readTokenVenue((await world({ amm: 7 })).reader, MINT, PROGRAM)
    ).rejects.toThrow();
  });
});

describe("what a claim or a collection would move, on DLMM Pro", () => {
  const RENT = rentFor(0);
  async function feeState(
    change?: (chain: Awaited<ReturnType<typeof world>>) => Promise<void>
  ) {
    const chain = await world();
    const { saleVault } = await findDlmmTokenAccounts(
      { owner: OWNER, mint: MINT },
      PROGRAM
    );
    const [benchFees] = await findBenchFeesPda({ programAddress: PROGRAM });
    chain.set({
      address: saleVault,
      owner: SYSTEM,
      lamports: RENT + 5_000_000n,
      executable: false,
      data: new Uint8Array(0),
    });
    chain.set({
      address: benchFees,
      owner: PROGRAM,
      lamports: RENT,
      executable: false,
      data: new Uint8Array(0),
    });
    await change?.(chain);
    const venue = await readTokenVenue(chain.reader, MINT, PROGRAM);
    return {
      chain,
      state: await readFeeState(
        chain.reader,
        {
          owner: OWNER,
          mint: MINT,
          pool: address(TOKEN.pool),
          dlmm: venue!.dlmm!.accounts,
        },
        PROGRAM
      ),
    };
  }

  test("the recorded claim's fees, split as a claim splits them, with what waits in the SOL vault, in one request", async () => {
    const { chain, state } = await feeState();
    expect(state).toEqual({
      ...previewFees({
        fees: BigInt(CLAIM.feesLamports),
        saleVaultLamports: RENT + 5_000_000n,
        benchFeesLamports: RENT,
        rentMinimum: RENT,
      }),
      rentMinimum: RENT,
    });
    // The pool, its tick arrays, the position, the SOL vault and Bench's fee account: one moment of the chain.
    expect(chain.requests.at(-1)?.length).toBe(6);
  });

  test("a pool DLMM Pro opened: nothing to claim, and it says so", async () => {
    const { state } = await feeState(async (chain) => {
      const pool = chain.accounts.get(address(TOKEN.pool))!;
      const data = Uint8Array.from(pool.data);
      data[DLMM_POOL_HEADER_SIZE + 96 + 17] = 1;
      chain.set({ ...pool, data });
    });
    expect(state.opened).toBe(true);
    expect(state.bench).toBe(0n);
    // What waits in the vault is the owner's all the same: the program won't pay it out.
    expect(state.owner).toBe(5_000_000n);
  });

  test("a position that isn't the pool's: refused, never guessed", async () => {
    await expect(
      feeState(async (chain) => {
        chain.accounts.delete(address(TOKEN.position));
      })
    ).rejects.toThrow();
  });
});
