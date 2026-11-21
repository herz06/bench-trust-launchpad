/**
 * What a DLMM Pro token's position has earned and not claimed (fee-read.ts),
 * held to what the real program's recorded claims paid
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), and the pools a
 * claim can't read as Bench's. No network:
 *   bun test --conditions=react-server app/lib/dlmm/fee-read.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address, getAddressEncoder, getBase64Encoder } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  DLMM_POOL_HEADER_SIZE,
} from "./accounts";
import { dlmmFeeAccountsOf, dlmmFeesOf } from "./fee-read";
import { owned } from "./test-pools";

type Recorded = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
  position: string;
};

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const tokenNamed = (name: string) => {
  const found = vectors.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`no recorded token ${name}`);
  return found;
};
/** The four accounts as a reader gets them from the chain, the pool's bytes changeable. */
function read(vector: Recorded, change?: (pool: Uint8Array) => void) {
  const token = tokenNamed(vector.token);
  const pool = bytes(vector.pool);
  change?.(pool);
  return {
    address: address(token.pool),
    mint: address(token.mint),
    pool: owned(pool),
    floorTickArray: owned(bytes(vector.floorTickArray)),
    topTickArray: owned(bytes(vector.topTickArray)),
    position: owned(bytes(vector.position)),
  };
}
/** The access rule's "reached" byte: the second slot's first data byte. */
const REACHED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;
/** The pool's status, what Meteora's operators switched off (accounts.ts: `poolStatus`, a u16). */
const POOL_STATUS_AT = 566;

describe("what a DLMM Pro token's position has earned", () => {
  test("exactly what each recorded claim then took out of the pool", () => {
    expect(vectors.claims.length).toBeGreaterThan(3);
    for (const claim of vectors.claims)
      expect({ note: claim.note, read: dlmmFeesOf(read(claim)) }).toEqual({
        note: claim.note,
        read: { opened: false, lamports: BigInt(claim.feesLamports) },
      });
  });

  test("a pool DLMM Pro opened: nothing can be claimed, said as such", () => {
    const claim = vectors.claims[0];
    expect(dlmmFeesOf(read(claim, (pool) => (pool[REACHED_AT] = 1)))).toEqual({
      opened: true,
    });
  });

  test("a pool Meteora paused (its swaps, its adding or both switched off, or a bit this app doesn't know): exactly what each recorded claim took, as if it were open", () => {
    for (const claim of vectors.claims)
      for (const status of [1, 2, 3, 0x8000]) {
        const paused = read(claim, (pool) =>
          new DataView(pool.buffer).setUint16(POOL_STATUS_AT, status, true)
        );
        expect(decodeDlmmPool(paused.pool!.data).poolStatus).toBe(status);
        expect({ note: claim.note, status, read: dlmmFeesOf(paused) }).toEqual({
          note: claim.note,
          status,
          read: { opened: false, lamports: BigInt(claim.feesLamports) },
        });
      }
  });

  test("a pool a pull emptied: what each slot counted before, which a claim still pays", () => {
    // The recorded trade into the pool that holds nothing any more.
    const emptied = vectors.trades.find(
      (trade) => trade.error === 6023 || trade.note.includes("holds nothing")
    );
    if (!emptied)
      throw new Error("the record has no trade into an emptied pool");
    const found = dlmmFeesOf(read(emptied));
    expect(found).not.toBeNull();
    expect(found?.opened).toBe(false);
  });

  test("a pool a pull emptied is read only as this token's own: another pool's position, another mint beside the token, or another program's account read as nothing", () => {
    const emptied = vectors.trades.find(
      (trade) => trade.error === 6023 || trade.note.includes("holds nothing")
    )!;
    const right = read(emptied);
    expect(dlmmFeesOf(right)).not.toBeNull();
    const elsewhere = getAddressEncoder().encode(
      address(
        vectors.tokens.find((token) => token.name !== emptied.token)!.pool
      )
    );
    // The position names another pool (its pool at byte 8).
    const position = Uint8Array.from(right.position!.data);
    position.set(elsewhere, 8);
    expect(decodeDlmmPositionArray(position).pool).not.toBe(right.address);
    expect(dlmmFeesOf({ ...right, position: owned(position) })).toBeNull();
    // The pool pairs the token with another mint than wrapped SOL (its
    // token Y at byte 40).
    const pool = Uint8Array.from(right.pool!.data);
    pool.set(elsewhere, 40);
    expect(decodeDlmmPool(pool).tokenYMint).not.toBe(
      decodeDlmmPool(right.pool!.data).tokenYMint
    );
    expect(dlmmFeesOf({ ...right, pool: owned(pool) })).toBeNull();
    // Another program's accounts with the same bytes.
    const benchProgram = address(vectors.benchProgram);
    expect(
      dlmmFeesOf({
        ...right,
        pool: { owner: benchProgram, data: right.pool!.data },
      })
    ).toBeNull();
    expect(
      dlmmFeesOf({
        ...right,
        position: { owner: benchProgram, data: right.position!.data },
      })
    ).toBeNull();
  });

  test("accounts that aren't this token's pool and position read as nothing", () => {
    const claim = vectors.claims[0];
    const right = read(claim);
    const other = vectors.tokens.find(
      (token) => token.name !== claim.token && token.mint
    )!;
    expect(dlmmFeesOf({ ...right, mint: address(other.mint) })).toBeNull();
    expect(dlmmFeesOf({ ...right, address: address(other.pool) })).toBeNull();
    expect(dlmmFeesOf({ ...right, pool: null })).toBeNull();
    expect(dlmmFeesOf({ ...right, position: null })).toBeNull();
    expect(
      dlmmFeesOf({
        ...right,
        pool: { owner: address(vectors.benchProgram), data: right.pool!.data },
      })
    ).toBeNull();
  });

  test("the four accounts, in the order the reader expects them", () => {
    const token = vectors.tokens[0];
    expect(
      dlmmFeeAccountsOf({
        pool: address(token.pool),
        tickArrayLower: address(token.floorTickArray),
        tickArrayUpper: address(token.topTickArray),
        position: address(token.position),
      })
    ).toEqual([
      address(token.pool),
      address(token.floorTickArray),
      address(token.topTickArray),
      address(token.position),
    ]);
  });
});
