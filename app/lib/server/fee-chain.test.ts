import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressEncoder, type Address } from "@solana/kit";
import { poolData, positionData } from "../claim-fees/test-accounts";
import {
  decodeDlmmPositionArray,
  DLMM_POSITION_ARRAY_HEADER_SIZE,
} from "../dlmm/accounts";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import { readFeeState, UnrecognizedPoolError } from "./fee-chain";
import { DLMM_CLAIM, setupDlmmClaim } from "./test-dlmm-claim-fees";
import { newKeys, setup, SYSTEM_PROGRAM } from "./test-pull";
import { rentFor, type FakeChain } from "./test-token-chain";

const RENT = rentFor(0);

/** A live token whose position owes `pending` lamports and nothing more. */
async function tokenOwing(pending: bigint) {
  const { chain, member, mint, pool } = await setup();
  const token = { owner: member.address, mint, pool };
  const accounts = await findPullAccounts(token);
  const damm = (address: Address, data: Uint8Array) =>
    chain.set({
      address,
      owner: DAMM_V2_PROGRAM_ADDRESS,
      lamports: rentFor(data.length - 8),
      executable: false,
      data,
    });
  damm(pool, poolData(0n));
  damm(accounts.position, positionData({ pool, pending }));
  hold(chain, accounts.saleVault, RENT);
  hold(chain, accounts.benchFees, RENT);
  return { chain, token, accounts, damm };
}

/** A System Program account without data that holds `lamports`. */
function hold(chain: FakeChain, address: Address, lamports: bigint) {
  chain.set({
    address,
    owner: SYSTEM_PROGRAM,
    lamports,
    executable: false,
    data: new Uint8Array(),
  });
}

describe("readFeeState", () => {
  test("what the position owes is split in half, the odd lamport to the owner", async () => {
    const { chain, token } = await tokenOwing(12_000_001n);
    expect(await readFeeState(chain.reader, token)).toEqual({
      fees: 12_000_001n,
      bench: 6_000_000n,
      waiting: 0n,
      owner: 6_000_001n,
      rentMinimum: RENT,
    });
  });

  test("fees that accrued since the position was last touched count", async () => {
    const { chain, token, accounts, damm } = await tokenOwing(0n);
    // Liquidity 2^64 and a counter 3 * 2^64 ahead of the checkpoint: 3 lamports.
    damm(token.pool, poolData(5n + (3n << 64n)));
    damm(
      accounts.position,
      positionData({
        pool: token.pool,
        checkpoint: 5n,
        pending: 40n,
        unlocked: (1n << 64n) - 7n,
        locked: 7n,
      })
    );
    const state = await readFeeState(chain.reader, token);
    expect(state.fees).toBe(43n);
    expect(state.bench).toBe(21n);
    expect(state.owner).toBe(22n);
  });

  test("what waits in the token's SOL vault is the owner's", async () => {
    const { chain, token, accounts } = await tokenOwing(2_000_000n);
    hold(chain, accounts.saleVault, RENT + 5_000_000n);
    expect(await readFeeState(chain.reader, token)).toEqual({
      fees: 2_000_000n,
      bench: 1_000_000n,
      waiting: 5_000_000n,
      owner: 6_000_000n,
      rentMinimum: RENT,
    });
  });

  test("without a fee account a small half isn't Bench's", async () => {
    const { chain, token, accounts } = await tokenOwing(12_000n);
    chain.accounts.delete(accounts.benchFees);
    const state = await readFeeState(chain.reader, token);
    expect(state.bench).toBe(0n);
    expect(state.owner).toBe(12_000n);
  });

  test("it reads the pool, the position, the SOL vault and the fee account in one request: one moment of the chain", async () => {
    const { chain, token, accounts } = await tokenOwing(10n);
    chain.reads.length = 0;
    chain.requests.length = 0;
    await readFeeState(chain.reader, token);
    const four = [
      token.pool,
      accounts.position,
      accounts.saleVault,
      accounts.benchFees,
    ];
    expect(chain.requests).toEqual([four]);
    // And nothing one by one, which a node could answer from another slot.
    expect(chain.reads).toEqual(four);
  });

  test("why one request: a position read after a claim, with the pool as it was before it, would owe an absurd amount", async () => {
    // What the arithmetic makes of a checkpoint that is ahead of the pool's
    // counter. One request can't produce that pair; two could.
    const { chain, token, accounts, damm } = await tokenOwing(0n);
    damm(token.pool, poolData(5n << 128n));
    damm(
      accounts.position,
      positionData({
        pool: token.pool,
        checkpoint: 6n << 128n,
        pending: 0n,
        unlocked: 1_000n,
      })
    );
    const torn = await readFeeState(chain.reader, token);
    expect(torn.fees).toBe(2n ** 64n - 1n);
    // The same position against the pool of its own moment owes nothing.
    damm(token.pool, poolData(6n << 128n));
    expect((await readFeeState(chain.reader, token)).fees).toBe(0n);
  });

  test("a pool or a position that isn't DAMM v2's is refused", async () => {
    const { chain, token, accounts, damm } = await tokenOwing(10n);
    const position = chain.accounts.get(accounts.position)!;

    chain.accounts.delete(accounts.position);
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "position isn't a DAMM v2 account"
    );
    chain.set({ ...position, owner: SYSTEM_PROGRAM });
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "position isn't a DAMM v2 account"
    );

    // A position of another pool.
    const other = (await newKeys()).address;
    damm(accounts.position, positionData({ pool: other, pending: 10n }));
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "another pool"
    );

    chain.set(position);
    chain.accounts.delete(token.pool);
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "pool isn't a DAMM v2 account"
    );
    hold(chain, token.pool, RENT);
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "pool isn't a DAMM v2 account"
    );
  });

  test("its errors name no address", async () => {
    const { chain, token, accounts } = await tokenOwing(10n);
    chain.accounts.delete(accounts.position);
    const error = await readFeeState(chain.reader, token).catch(
      (thrown: Error) => thrown
    );
    expect(error).toBeInstanceOf(Error);
    for (const address of [
      token.owner,
      token.mint,
      token.pool,
      accounts.position,
    ])
      expect((error as Error).message).not.toContain(address);
  });
});

// ---------------------------------------------------------------- a token on DLMM Pro

/**
 * A member's live token on DLMM Pro whose position owes `pending` lamports
 * (test-dlmm-claim-fees.ts), or what the real program's recorded claim
 * found where `pending` is left out; its SOL vault and Bench's fee account
 * at their rent minimum.
 */
async function dlmmTokenOwing(pending?: bigint) {
  const s = await setupDlmmClaim({ pending });
  const token = {
    owner: s.member.address,
    mint: s.mint,
    pool: s.accounts.pool,
    dlmm: s.accounts,
  };
  return { ...s, token };
}

describe("readFeeState for a token on DLMM Pro", () => {
  test("what the position owes is split in half, the odd lamport to the owner", async () => {
    const { chain, token } = await dlmmTokenOwing(12_000_001n);
    expect(await readFeeState(chain.reader, token)).toEqual({
      fees: 12_000_001n,
      bench: 6_000_000n,
      waiting: 0n,
      owner: 6_000_001n,
      rentMinimum: RENT,
    });
  });

  test("fees that accrued since the position was last touched count: the recorded claim's, to the lamport", async () => {
    const { chain, token } = await dlmmTokenOwing();
    const recorded = chain.accounts.get(token.dlmm.position)!;
    // Nothing was counted in the position before: all of what the real
    // program's claim paid had accrued since.
    const [slot] = decodeDlmmPositionArray(recorded.data).slots;
    expect(slot.feePendingY).toBe(0n);
    expect(slot.feeGrowthCheckpointY).toBe(0n);
    const paid = BigInt(DLMM_CLAIM.feesLamports);
    expect(paid).toBe(24_179_120n);
    expect(await readFeeState(chain.reader, token)).toEqual({
      fees: paid,
      bench: paid / 2n,
      waiting: 0n,
      owner: paid - paid / 2n,
      rentMinimum: RENT,
    });

    // 40 lamports counted as pending when it was last touched: on top.
    const data = Uint8Array.from(recorded.data);
    new DataView(data.buffer).setBigUint64(
      DLMM_POSITION_ARRAY_HEADER_SIZE + 104,
      40n,
      true
    );
    chain.set({ ...recorded, data });
    const state = await readFeeState(chain.reader, token);
    expect(state.fees).toBe(paid + 40n);
    expect(state.bench).toBe((paid + 40n) / 2n);
    expect(state.owner).toBe(paid + 40n - (paid + 40n) / 2n);
  });

  test("what waits in the token's SOL vault is the owner's", async () => {
    const { chain, token, bench } = await dlmmTokenOwing(2_000_000n);
    hold(chain, bench.saleVault, RENT + 5_000_000n);
    expect(await readFeeState(chain.reader, token)).toEqual({
      fees: 2_000_000n,
      bench: 1_000_000n,
      waiting: 5_000_000n,
      owner: 6_000_000n,
      rentMinimum: RENT,
    });
  });

  test("without a fee account a small half isn't Bench's", async () => {
    const { chain, token, benchFees } = await dlmmTokenOwing(12_000n);
    chain.accounts.delete(benchFees);
    const state = await readFeeState(chain.reader, token);
    expect(state.bench).toBe(0n);
    expect(state.owner).toBe(12_000n);
  });

  test("it reads the pool, its two tick arrays, the position, the SOL vault and the fee account in one request: one moment of the chain", async () => {
    const { chain, token, bench, benchFees } = await dlmmTokenOwing(10n);
    chain.reads.length = 0;
    chain.requests.length = 0;
    await readFeeState(chain.reader, token);
    const six = [
      token.dlmm.pool,
      token.dlmm.tickArrayLower,
      token.dlmm.tickArrayUpper,
      token.dlmm.position,
      bench.saleVault,
      benchFees,
    ];
    expect(chain.requests).toEqual([six]);
    // And nothing one by one, which a node could answer from another slot.
    expect(chain.reads).toEqual(six);
  });

  test("why one request: a position read after a claim, with the pool as it was before it, would owe more than a u64 holds: refused, never a figure", async () => {
    // A checkpoint a lamport's worth ahead of the pool's counter: the
    // difference wraps around 128 bits, as the program counts, far past
    // what a u64 holds. One request can't produce that pair; two could.
    const { chain, token, owe } = await dlmmTokenOwing(0n);
    owe(0n, { checkpointAhead: 1n });
    await expect(readFeeState(chain.reader, token)).rejects.toBeInstanceOf(
      UnrecognizedPoolError
    );
    // The same position against the pool of its own moment owes nothing.
    owe(0n);
    expect((await readFeeState(chain.reader, token)).fees).toBe(0n);
  });

  test("a pool or a position that isn't DLMM Pro's, or isn't the token's, is refused", async () => {
    const { chain, token } = await dlmmTokenOwing(10n);
    const position = chain.accounts.get(token.dlmm.position)!;
    const pool = chain.accounts.get(token.dlmm.pool)!;

    chain.accounts.delete(token.dlmm.position);
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "pool or position isn't in the answer"
    );
    chain.set({ ...position, owner: SYSTEM_PROGRAM });
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "don't read as its own"
    );

    // A position of another pool.
    const other = (await newKeys()).address;
    const elsewhere = Uint8Array.from(position.data);
    elsewhere.set(getAddressEncoder().encode(other), 8);
    chain.set({ ...position, data: elsewhere });
    expect(decodeDlmmPositionArray(elsewhere).pool).toBe(other);
    await expect(readFeeState(chain.reader, token)).rejects.toBeInstanceOf(
      UnrecognizedPoolError
    );

    chain.set(position);
    chain.accounts.delete(token.dlmm.pool);
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "pool or position isn't in the answer"
    );
    hold(chain, token.dlmm.pool, RENT);
    await expect(readFeeState(chain.reader, token)).rejects.toThrow(
      "don't read as its own"
    );
    // And as it was, it reads.
    chain.set(pool);
    expect((await readFeeState(chain.reader, token)).fees).toBe(10n);
  });

  test("its errors name no address", async () => {
    const { chain, token } = await dlmmTokenOwing(10n);
    for (const remove of [token.dlmm.position, token.dlmm.tickArrayLower]) {
      const removed = chain.accounts.get(remove)!;
      chain.accounts.delete(remove);
      const error = await readFeeState(chain.reader, token).catch(
        (thrown: Error) => thrown
      );
      expect(error).toBeInstanceOf(Error);
      for (const address of [
        token.owner,
        token.mint,
        token.pool,
        token.dlmm.position,
        token.dlmm.tickArrayLower,
      ])
        expect((error as Error).message).not.toContain(address);
      chain.set(removed);
    }
  });
});
