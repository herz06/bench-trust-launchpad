import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import tt12 from "../server/test-fixtures/pool-trades/tt12.json";
import {
  toChainTransaction,
  toWatchTransaction,
  type RpcTransaction,
} from "./transactions";

/**
 * transactions.ts: a transaction as `getTransaction` gives it ("json"), in
 * the server's form and in the browser's, on TT 12's member's buy as devnet
 * recorded it. The server's form is held by chain-history.test.ts.
 */

const [SIGNATURE, RECORDED] = Object.entries(tt12.transactions).find(
  ([signature]) => signature.startsWith("58HioFL3")
)!;
const FOUND: RpcTransaction = {
  ...(RECORDED as unknown as RpcTransaction),
  slot: BigInt(RECORDED.slot),
  blockTime: BigInt(RECORDED.blockTime!),
};
const MEMBER = "4SbpTqyNyZoM47Z9P8Ci7nqALEqvEybWhAvPPZE2rNFk" as Address;
const MINT = tt12.mint as Address;
const WSOL = "So11111111111111111111111111111111111111112" as Address;
/** The pool's two vaults are owned by DAMM v2's pool authority. */
const POOL_AUTHORITY =
  "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC" as Address;

describe("the browser's form", () => {
  test("each token balance with the mint and the owner the node recorded, before and after", () => {
    const chain = toChainTransaction(SIGNATURE as Signature, FOUND);
    expect(chain.preTokenBalances).toEqual([
      {
        accountIndex: 2,
        amount: 20_945_942_692_159n,
        mint: MINT,
        owner: POOL_AUTHORITY,
      },
      { accountIndex: 3, amount: 0n, mint: WSOL, owner: MEMBER },
      {
        accountIndex: 4,
        amount: 128_443_006n,
        mint: WSOL,
        owner: POOL_AUTHORITY,
      },
    ]);
    // The member's account is new: after the buy only.
    expect(chain.postTokenBalances).toContainEqual({
      accountIndex: 5,
      amount: 203_792_284_108n,
      mint: MINT,
      owner: MEMBER,
    });
  });

  test("everything else is the server's form, which keeps the amounts and nothing else of a balance", () => {
    const watched = toWatchTransaction(SIGNATURE as Signature, FOUND);
    const chain = toChainTransaction(SIGNATURE as Signature, FOUND);
    const { preTokenBalances, postTokenBalances, ...rest } = chain;
    const {
      preTokenBalances: pre,
      postTokenBalances: post,
      ...watchedRest
    } = watched;
    expect(rest).toEqual(watchedRest);
    expect(
      preTokenBalances!.map(({ accountIndex, amount }) => ({
        accountIndex,
        amount,
      }))
    ).toEqual([...pre!]);
    expect(
      postTokenBalances!.map(({ accountIndex, amount }) => ({
        accountIndex,
        amount,
      }))
    ).toEqual([...post!]);
    for (const balance of [...pre!, ...post!])
      expect(Object.keys(balance).sort()).toEqual(["accountIndex", "amount"]);
  });

  test("an owner or a mint the node didn't record is none; lists the node didn't give stay null", () => {
    const meta = FOUND.meta!;
    const chain = toChainTransaction(SIGNATURE as Signature, {
      ...FOUND,
      meta: {
        ...meta,
        preTokenBalances: meta.preTokenBalances!.map((balance, at) =>
          at === 0
            ? { ...balance, owner: undefined, mint: undefined }
            : { ...balance, owner: "" as Address }
        ),
        postTokenBalances: null,
      },
    });
    expect(
      chain.preTokenBalances!.map(({ mint, owner }) => [mint, owner])
    ).toEqual([
      [null, null],
      [WSOL, null],
      [WSOL, null],
    ]);
    expect(chain.postTokenBalances).toBeNull();
    // Without metadata, nothing of the balances.
    expect(
      toChainTransaction(SIGNATURE as Signature, { ...FOUND, meta: null })
    ).toMatchObject({
      failed: false,
      preTokenBalances: null,
      postTokenBalances: null,
      instructions: null,
    });
  });

  test("an amount that isn't a whole number is no transaction, as on the server", () => {
    const meta = FOUND.meta!;
    const broken = {
      ...FOUND,
      meta: {
        ...meta,
        postTokenBalances: [
          { accountIndex: 2, mint: MINT, uiTokenAmount: { amount: "1.5" } },
        ],
      },
    };
    expect(() => toChainTransaction(SIGNATURE as Signature, broken)).toThrow();
    expect(() => toWatchTransaction(SIGNATURE as Signature, broken)).toThrow();
  });
});
