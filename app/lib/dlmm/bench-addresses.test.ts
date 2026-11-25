/**
 * Bench's own DLMM Pro addresses (bench-addresses.ts), held to the ones the
 * real program used for the 13 tokens of its recorded run
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), to the accounts
 * it named in its recorded call for a token's launch pool, and to the DAMM
 * v2 launch's derivations of the accounts both launches share. No network:
 *   bun test --conditions=react-server app/lib/dlmm/bench-addresses.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address, type Address } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findSaleVaultPda,
  findTokenVaultPda,
} from "../../generated/bench";
import { findLaunchAddresses } from "../launch-addresses";
import {
  dlmmPoolAccountsOf,
  findBenchEventAuthorityAddress,
  findDlmmLaunchAddresses,
  findDlmmOrderAddresses,
  findDlmmOrderNftMintAddress,
  findDlmmPoolRecordAddress,
  findDlmmPositionNftMintAddress,
} from "./bench-addresses";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  hasDiscriminator,
  INITIALIZE_LAUNCH_POOL_DISCRIMINATOR,
} from "./program";
import { INTERFACE_FILE } from "./test-interface";
import { fromHex } from "./test-pools";
import { tickArrayIndexOf } from "./ticks";

type RecordedToken = (typeof vectors.tokens)[number];

const PROGRAM = address(vectors.benchProgram);
const { floorTick, topTick, tickSpacing } = vectors.template;
const FLOOR_ARRAY = tickArrayIndexOf(floorTick, tickSpacing);
const TOP_ARRAY = tickArrayIndexOf(topTick, tickSpacing);
/** Bench's devnet DAMM v2 config, for the DAMM v2 launch's own derivations. */
const DAMM_CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");

const launchOf = (token: RecordedToken) =>
  findDlmmLaunchAddresses(
    {
      mint: address(token.mint),
      owner: address(token.owner),
      floorArrayIndex: FLOOR_ARRAY,
      topArrayIndex: TOP_ARRAY,
    },
    PROGRAM
  );

describe("Bench's DLMM Pro addresses, held to the real program's run", () => {
  test("the template's two tick arrays: -14 and 108 at tick spacing 32", () => {
    expect(tickSpacing).toBe(32);
    expect(FLOOR_ARRAY).toBe(-14);
    expect(TOP_ARRAY).toBe(108);
  });

  test.each(vectors.tokens.map((token) => [token.name, token] as const))(
    "%s: every address of its launch and of its pool",
    async (_name, token) => {
      const found = await launchOf(token);
      const recorded: Record<string, Address> = {
        tokenState: address(token.tokenState),
        pool: address(token.pool),
        oracle: address(token.oracle),
        reserveX: address(token.reserveX),
        reserveY: address(token.reserveY),
        bitmapExtension: address(token.bitmapExtension),
        position: address(token.position),
        positionNftMint: address(token.positionNftMint),
        positionNftAccount: address(token.positionNftAccount),
        tickArrayLower: address(token.floorTickArray),
        tickArrayUpper: address(token.topTickArray),
      };
      for (const [name, expected] of Object.entries(recorded))
        expect({ name, address: found[name as keyof typeof found] }).toEqual({
          name,
          address: expected,
        });
      expect(
        await findDlmmPositionNftMintAddress(address(token.mint), PROGRAM)
      ).toBe(address(token.positionNftMint));
    }
  );

  test("the first step's call for the launch pool: the pool, its payer and the two accounts DLMM Pro is shown, as the real program named them", async () => {
    // `launchTokens` and `launchWsol` exist only inside the first step, so
    // the record has no address of theirs among a token's: it has them in
    // the one first step whose calls into DLMM Pro it wrote down.
    const step = vectors.calls.find(
      (entry) => entry.instruction === "dlmm_create_pool"
    );
    const token = vectors.tokens.find((entry) => entry.name === step?.token);
    const call = step?.calls.find((made) =>
      hasDiscriminator(fromHex(made.data), INITIALIZE_LAUNCH_POOL_DISCRIMINATOR)
    );
    if (!token || !call) throw new Error("the record has no launch pool call");
    const names = (
      INTERFACE_FILE.instructions as {
        name: string;
        accounts: { name: string }[];
      }[]
    )
      .find((instruction) => instruction.name === "initialize_launch_pool")!
      .accounts.map((account) => account.name);
    expect(call.accounts).toHaveLength(names.length);
    const named = (name: string) =>
      address(call.accounts[names.indexOf(name)].address);
    const found = await launchOf(token);
    expect({
      pool: found.pool,
      creator: found.tokenState,
      payer: found.launchPayer,
      user_token_x: found.launchTokens,
      user_token_y: found.launchWsol,
      reserve_x: found.reserveX,
      reserve_y: found.reserveY,
      oracle: found.oracle,
    }).toEqual({
      pool: named("pool"),
      creator: named("creator"),
      payer: named("payer"),
      user_token_x: named("user_token_x"),
      user_token_y: named("user_token_y"),
      reserve_x: named("reserve_x"),
      reserve_y: named("reserve_y"),
      oracle: named("oracle"),
    });
    // An address of its own: no other account of the launch is at it.
    expect(
      Object.entries(found).filter(([, at]) => at === found.launchTokens)
    ).toEqual([["launchTokens", found.launchTokens]]);
  });

  test.each(vectors.tokens.map((token) => [token.name, token] as const))(
    "%s: a pull's temporary order, held by the token state",
    async (_name, token) => {
      const order = await findDlmmOrderAddresses(
        { mint: address(token.mint), tokenState: address(token.tokenState) },
        PROGRAM
      );
      expect(order).toEqual({
        orderNftMint: address(token.orderNftMint),
        orderNftAccount: address(token.orderNftAccount),
        limitOrder: address(token.limitOrder),
      });
      expect(
        await findDlmmOrderNftMintAddress(address(token.mint), PROGRAM)
      ).toBe(address(token.orderNftMint));
    }
  );

  test("a launched token's pool accounts as its record names them, with the bitmap extension worked out", async () => {
    const token = vectors.tokens[0];
    const accounts = await dlmmPoolAccountsOf({
      pool: address(token.pool),
      oracle: address(token.oracle),
      reserveX: address(token.reserveX),
      reserveY: address(token.reserveY),
      position: address(token.position),
      positionNftAccount: address(token.positionNftAccount),
      tickArrayLower: address(token.floorTickArray),
      tickArrayUpper: address(token.topTickArray),
    });
    expect(accounts.bitmapExtension).toBe(address(token.bitmapExtension));
    expect(accounts.pool).toBe(address(token.pool));
    expect(accounts.tickArrayUpper).toBe(address(token.topTickArray));
  });

  test("Bench's own accounts of a launch are its program's, seeded by the mint", async () => {
    // A mint, and its addresses as derived independently (web3.js v1) for
    // the devnet program ID (app/lib/launch-addresses.test.ts has them too).
    const mint = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
    const found = await findDlmmLaunchAddresses(
      {
        mint,
        owner: address(vectors.tokens[0].owner),
        floorArrayIndex: FLOOR_ARRAY,
        topArrayIndex: TOP_ARRAY,
      },
      BENCH_PROGRAM_ADDRESS
    );
    expect(found.launchRecord).toBe(
      address("AXPd3qn2DegELmqkPdxYG39y9jdqXLzQt4mLiHMyZrzR")
    );
    expect(found.payoutVault).toBe(
      address("3VSpPQdfwvN7327XVGqaS7BweLSMGrgYzvA4MBDEiKgP")
    );
    expect(found.launchPayer).toBe(
      address("35LxExJA4czEoewZfyq7pSuoP8m7rLjzvgFkWDJvd4kf")
    );
    expect(found.launchWsol).toBe(
      address("2iN99soW5woN5qH1p11v2ZfwAkJKqiqCNXvS637nJ52j")
    );
    // The same addresses the generated client derives.
    expect(found.tokenVault).toBe((await findTokenVaultPda({ mint }))[0]);
    expect(found.saleVault).toBe((await findSaleVaultPda({ mint }))[0]);
  });

  test("the accounts both launches share are the DAMM v2 launch's own", async () => {
    // Any DAMM v2 config: none of these depend on it.
    const token = vectors.tokens[3];
    const mint = address(token.mint);
    const [dlmm, damm] = await Promise.all([
      launchOf(token),
      findLaunchAddresses(
        { mint, dammConfig: DAMM_CONFIG },
        { programAddress: PROGRAM }
      ),
    ]);
    expect({
      launchRecord: dlmm.launchRecord,
      tokenVault: dlmm.tokenVault,
      saleVault: dlmm.saleVault,
      payoutVault: dlmm.payoutVault,
      launchPayer: dlmm.launchPayer,
      launchWsol: dlmm.launchWsol,
    }).toEqual({
      launchRecord: damm.launchRecord,
      tokenVault: damm.tokenVault,
      saleVault: damm.saleVault,
      payoutVault: damm.payoutVault,
      launchPayer: damm.launchPayer,
      launchWsol: damm.launchWsol,
    });
    // DLMM Pro's position NFT has a seed of its own, not DAMM v2's, and so
    // has the account that shows DLMM Pro a base unit of the token.
    expect(dlmm.positionNftMint).not.toBe(damm.positionNftMint);
    expect(Object.values(damm)).not.toContain(dlmm.launchTokens);
    expect(dlmm.dlmmPoolRecord).toBe(
      await findDlmmPoolRecordAddress(mint, PROGRAM)
    );
  });

  test("the address the program signs its events with: Anchor's ['__event_authority'] under the program", async () => {
    // The same seed under DLMM Pro gives the event authority DLMM Pro's
    // interface file names, so the seed is Anchor's.
    expect(await findBenchEventAuthorityAddress(DLMM_PRO_PROGRAM_ADDRESS)).toBe(
      DLMM_EVENT_AUTHORITY_ADDRESS
    );
    // Bench's (the program's own tests derive it the same way:
    // tests/common/dlmm.rs, bench_event_authority).
    expect(await findBenchEventAuthorityAddress(PROGRAM)).toBe(
      address("6PNA1w4TnmbWjnyVof3hbTbcVAUpj6veNb37ZaphngdW")
    );
  });
});
