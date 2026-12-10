/**
 * Bench's own DLMM Pro addresses (bench-addresses.ts), held to the ones the
 * real program used for the 13 tokens of its recorded run
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), to the accounts
 * it named in its recorded call for a token's pool through Bench's config.
 * No network:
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
import {
  dlmmPoolAccountsOf,
  findBenchEventAuthorityAddress,
  findDlmmLaunchAddresses,
  findDlmmOrderAddresses,
  findDlmmOrderNftMintAddress,
  findDlmmPoolCreatorAddress,
  findDlmmPositionNftMintAddress,
} from "./bench-addresses";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  hasDiscriminator,
  INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR,
} from "./program";
import { INTERFACE_FILE } from "./test-interface";
import { fromHex } from "./test-pools";
import { tickArrayIndexOf } from "./ticks";

type RecordedToken = (typeof vectors.tokens)[number];

const PROGRAM = address(vectors.benchProgram);
/** The config the recorded run created its pools through: Bench's. */
const CONFIG = address(vectors.dlmmConfig);
const { floorTick, topTick, tickSpacing } = vectors.template;
const FLOOR_ARRAY = tickArrayIndexOf(floorTick, tickSpacing);
const TOP_ARRAY = tickArrayIndexOf(topTick, tickSpacing);

const launchOf = (token: RecordedToken) =>
  findDlmmLaunchAddresses(
    {
      mint: address(token.mint),
      owner: address(token.owner),
      floorArrayIndex: FLOOR_ARRAY,
      topArrayIndex: TOP_ARRAY,
      config: CONFIG,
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

  test("the first step's call for the pool: the pool, the config, its payer and the PDA that signs for the config, as the real program named them", async () => {
    // `launchPayer` exists only inside the first step, so the record has no
    // address of it among a token's: it has it in the one first step whose
    // calls into DLMM Pro it wrote down.
    const step = vectors.calls.find(
      (entry) => entry.instruction === "dlmm_create_pool"
    );
    const token = vectors.tokens.find((entry) => entry.name === step?.token);
    const call = step?.calls.find((made) =>
      hasDiscriminator(
        fromHex(made.data),
        INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR
      )
    );
    if (!token || !call) throw new Error("the record has no pool's creation");
    const names = (
      INTERFACE_FILE.instructions as {
        name: string;
        accounts: { name: string }[];
      }[]
    )
      .find(
        (instruction) =>
          instruction.name === "initialize_pool_with_dynamic_config"
      )!
      .accounts.map((account) => account.name);
    expect(call.accounts).toHaveLength(names.length);
    const named = (name: string) =>
      address(call.accounts[names.indexOf(name)].address);
    const found = await launchOf(token);
    expect({
      pool: found.pool,
      config: found.dlmmConfig,
      creator: found.tokenState,
      payer: found.launchPayer,
      pool_creator_authority: found.poolCreator,
      reserve_x: found.reserveX,
      reserve_y: found.reserveY,
      oracle: found.oracle,
    }).toEqual({
      pool: named("pool"),
      config: named("config"),
      creator: named("creator"),
      payer: named("payer"),
      pool_creator_authority: named("pool_creator_authority"),
      reserve_x: named("reserve_x"),
      reserve_y: named("reserve_y"),
      oracle: named("oracle"),
    });
    // The PDA is the program's, and the one its config names
    // (spike/scripts/22-dlmm-vectors.ts holds that config to Meteora's).
    expect(found.poolCreator).toBe(await findDlmmPoolCreatorAddress(PROGRAM));
    expect(found.poolCreator).toBe(
      address("DSkkQD2ZyLwz39Ek36CRHrjsnQxBR95BUN6q41ME3Kj6")
    );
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
    // the devnet program ID.
    const mint = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
    const found = await findDlmmLaunchAddresses(
      {
        mint,
        owner: address(vectors.tokens[0].owner),
        floorArrayIndex: FLOOR_ARRAY,
        topArrayIndex: TOP_ARRAY,
        config: CONFIG,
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
