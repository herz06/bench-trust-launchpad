import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressEncoder, type Address } from "@solana/kit";
import {
  decodeDlmmPositionArray,
  DLMM_POSITION_ARRAY_HEADER_SIZE,
} from "../dlmm/accounts";
import { DLMM_ACTION_GROUP } from "../dlmm/circuit-breaker";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import {
  ALL_GROUPS_OFF,
  groupsOff,
  meteorasSwitchData,
} from "../dlmm/test-switch";
import { readFeeState, UnrecognizedPoolError } from "./fee-chain";
import { DLMM_CLAIM, setupDlmmClaim } from "./test-dlmm-claim-fees";
import { newKeys, SYSTEM_PROGRAM } from "./test-pull";
import { rentFor, type FakeChain } from "./test-token-chain";

const RENT = rentFor(0);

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
    expect(paid).toBe(27_201_511n);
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
    const seven = [
      token.dlmm.pool,
      token.dlmm.tickArrayLower,
      token.dlmm.tickArrayUpper,
      token.dlmm.position,
      bench.saleVault,
      benchFees,
      // Meteora's switch over the whole of DLMM Pro.
      DLMM_POOL_AUTHORITY_ADDRESS,
    ];
    expect(chain.requests).toEqual([seven]);
    // And nothing one by one, which a node could answer from another slot.
    expect(chain.reads).toEqual(seven);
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

  test("while Meteora's switch over the whole of DLMM Pro has a group a claim and a collection need off, the fees are read and said to be paused", async () => {
    const { chain, token } = await dlmmTokenOwing(12_000_001n);
    const open = await readFeeState(chain.reader, token);
    expect(open.claimsPaused).toBeUndefined();
    const switchedTo = (off: bigint) => {
      const data = meteorasSwitchData(off);
      chain.set({
        address: DLMM_POOL_AUTHORITY_ADDRESS,
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: rentFor(data.length),
        executable: false,
        data,
      });
    };
    const G = DLMM_ACTION_GROUP;
    for (const off of [groupsOff(G.claimFee), groupsOff(G.maintenance)]) {
      switchedTo(off);
      expect(await readFeeState(chain.reader, token)).toEqual({
        ...open,
        claimsPaused: true,
      });
    }
    switchedTo(ALL_GROUPS_OFF & ~groupsOff(G.claimFee, G.maintenance));
    expect(await readFeeState(chain.reader, token)).toEqual(open);
    switchedTo(0n);
    expect(await readFeeState(chain.reader, token)).toEqual(open);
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
