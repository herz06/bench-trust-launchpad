import "./test-env";
import { describe, expect, test } from "bun:test";
import { AccountRole, address, getU64Decoder } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  CLOSE_SALE_DISCRIMINATOR,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  LAUNCH_DISCRIMINATOR,
  PAYOUT_DISCRIMINATOR,
  SalePhase,
} from "../../generated/bench";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  buildCloseSaleInstruction,
  buildLaunchInstruction,
  buildPayoutInstruction,
  effectivePhase,
  LAUNCH_RENT_BUDGET_LAMPORTS,
} from "./launch-chain";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
/** Bench's devnet DAMM v2 config. */
const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/** TT 10 on devnet, and stand-ins for its owner and Bench's payer. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const OWNER = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const PAYER = address("HnbaK9jQPW4SJ5iHxAZ5fkLQ6ZvdCxWo6iVd6eam6eHN");

const startsWith = (data: ArrayLike<number>, prefix: ArrayLike<number>) =>
  Array.from(prefix).every((byte, i) => data[i] === byte);

describe("effectivePhase", () => {
  test("a close counts as open again once it's 7 days old", () => {
    const closedAt = 1_800_000_000n;
    const closed = { phase: SalePhase.Closed, closedAt };
    expect(effectivePhase(closed, closedAt)).toBe(SalePhase.Closed);
    expect(effectivePhase(closed, closedAt + CLOSE_LAPSE - 1n)).toBe(
      SalePhase.Closed
    );
    expect(effectivePhase(closed, closedAt + CLOSE_LAPSE)).toBe(SalePhase.Open);
    expect(CLOSE_LAPSE).toBe(7n * 24n * 60n * 60n);
  });

  test("open and live sales stay what they are", () => {
    const later = 2_000_000_000n;
    expect(effectivePhase({ phase: SalePhase.Open, closedAt: 0n }, later)).toBe(
      SalePhase.Open
    );
    expect(
      effectivePhase({ phase: SalePhase.Live, closedAt: 1_800_000_000n }, later)
    ).toBe(SalePhase.Live);
  });
});

describe("the close, launch and payout instructions", () => {
  test("close_sale: the owner signs for their own token and pull keys", async () => {
    const instruction = await buildCloseSaleInstruction(OWNER);
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(startsWith(instruction.data ?? [], CLOSE_SALE_DISCRIMINATOR)).toBe(
      true
    );
    expect(instruction.data?.length).toBe(8);
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const [pullKeys] = await findPullKeysPda({ owner: OWNER });
    expect(
      (instruction.accounts ?? []).map((meta) => [meta.address, meta.role])
    ).toEqual([
      [OWNER, AccountRole.READONLY_SIGNER],
      [global, AccountRole.READONLY],
      [tokenState, AccountRole.WRITABLE],
      [pullKeys, AccountRole.READONLY],
    ]);
  });

  test("launch: 25 accounts that all follow from the mint and the config", async () => {
    const instruction = await buildLaunchInstruction({
      payer: PAYER,
      owner: OWNER,
      mint: MINT,
      dammConfig: CONFIG,
    });
    const a = await findLaunchAddresses({ mint: MINT, dammConfig: CONFIG });
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const W = AccountRole.WRITABLE;
    const R = AccountRole.READONLY;
    expect(
      (instruction.accounts ?? []).map((meta) => [meta.address, meta.role])
    ).toEqual([
      [PAYER, AccountRole.WRITABLE_SIGNER],
      [global, R],
      [tokenState, W],
      [a.launchRecord, W],
      [MINT, R],
      [WSOL_MINT_ADDRESS, R],
      [a.tokenVault, W],
      [a.saleVault, W],
      [a.payoutVault, W],
      [a.launchPayer, W],
      [a.launchWsol, W],
      [a.poolCreator, R],
      [a.positionNftMint, W],
      [a.positionNftAccount, W],
      [CONFIG, R],
      [a.poolAuthority, R],
      [a.pool, W],
      [a.position, W],
      [a.dammTokenAVault, W],
      [a.dammTokenBVault, W],
      [TOKEN_PROGRAM_ADDRESS, R],
      [TOKEN_2022_PROGRAM_ADDRESS, R],
      [SYSTEM_PROGRAM, R],
      [a.dammEventAuthority, R],
      [DAMM_V2_PROGRAM_ADDRESS, R],
    ]);
    // The only argument is what the payer lends for DAMM v2's rent.
    const data = instruction.data ?? new Uint8Array();
    expect(startsWith(data, LAUNCH_DISCRIMINATOR)).toBe(true);
    expect(data.length).toBe(16);
    expect(getU64Decoder().decode(data, 8)).toBe(LAUNCH_RENT_BUDGET_LAMPORTS);
  });

  test("payout: the fixed accounts, then a writable ticket and destination per depositor", async () => {
    const pairs = [
      {
        ticket: address("AXPd3qn2DegELmqkPdxYG39y9jdqXLzQt4mLiHMyZrzR"),
        destination: address("3VSpPQdfwvN7327XVGqaS7BweLSMGrgYzvA4MBDEiKgP"),
      },
      {
        ticket: address("35LxExJA4czEoewZfyq7pSuoP8m7rLjzvgFkWDJvd4kf"),
        destination: address("2iN99soW5woN5qH1p11v2ZfwAkJKqiqCNXvS637nJ52j"),
      },
    ];
    const instruction = await buildPayoutInstruction({
      benchPayer: PAYER,
      owner: OWNER,
      mint: MINT,
      dammConfig: CONFIG,
      pairs,
    });
    const a = await findLaunchAddresses({ mint: MINT, dammConfig: CONFIG });
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const W = AccountRole.WRITABLE;
    const R = AccountRole.READONLY;
    expect(
      (instruction.accounts ?? []).map((meta) => [meta.address, meta.role])
    ).toEqual([
      [global, R],
      [PAYER, W],
      [tokenState, R],
      [a.launchRecord, W],
      [a.payoutVault, W],
      [a.tokenVault, W],
      [TOKEN_PROGRAM_ADDRESS, R],
      [pairs[0].ticket, W],
      [pairs[0].destination, W],
      [pairs[1].ticket, W],
      [pairs[1].destination, W],
    ]);
    expect(startsWith(instruction.data ?? [], PAYOUT_DISCRIMINATOR)).toBe(true);
    expect(instruction.data?.length).toBe(8);
  });
});
