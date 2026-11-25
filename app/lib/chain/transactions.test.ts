import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import recordedRun from "../server/test-fixtures/program-actions/dlmm-e2e.json";
import {
  toChainTransaction,
  toWatchTransaction,
  type RpcTransaction,
} from "./transactions";

/**
 * transactions.ts: a transaction as `getTransaction` gives it ("json"), in
 * the server's form and in the browser's, on the end-to-end run's DLMM Pro
 * pull as the node recorded it (test-fixtures/program-actions/dlmm-e2e.json).
 * The server's form is held by chain-history.test.ts.
 */

const [SIGNATURE, RECORDED] = Object.entries(recordedRun.transactions).find(
  ([signature]) => signature.startsWith("3hNYykqe")
)!;
const FOUND: RpcTransaction = {
  ...(RECORDED as unknown as RpcTransaction),
  slot: BigInt(RECORDED.slot),
  blockTime: BigInt(RECORDED.blockTime!),
};
const MINT = recordedRun.mint as Address;
const WSOL = "So11111111111111111111111111111111111111112" as Address;
/** The token's state, which owns the token's accounts and the position's NFT. */
const TOKEN_STATE = "BMUqpnTGqieTmbbDNczM3EX73MCuDfgNz86vbKW7coVm" as Address;
/** DLMM Pro's pool authority, which owns the pool's two reserves. */
const POOL_AUTHORITY =
  "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru" as Address;
/** The mint of the position's NFT, a Token-2022 token. */
const POSITION_NFT_MINT =
  "DhAfVs9Ti2c4kURoSFm1zwRUF9JQg2c4tHvReZUNBdKo" as Address;

describe("the browser's form", () => {
  test("each token balance with the mint and the owner the node recorded, before and after", () => {
    const chain = toChainTransaction(SIGNATURE as Signature, FOUND);
    expect(chain.preTokenBalances).toEqual([
      { accountIndex: 9, amount: 13n, mint: MINT, owner: TOKEN_STATE },
      {
        accountIndex: 12,
        amount: 19_828_349_455_033n,
        mint: MINT,
        owner: POOL_AUTHORITY,
      },
      {
        accountIndex: 17,
        amount: 5_940_000_001n,
        mint: WSOL,
        owner: POOL_AUTHORITY,
      },
      {
        accountIndex: 23,
        amount: 1n,
        mint: POSITION_NFT_MINT,
        owner: TOKEN_STATE,
      },
    ]);
    // The pull took the pool's SOL and put the tokens back.
    expect(chain.postTokenBalances).toEqual([
      { accountIndex: 9, amount: 3n, mint: MINT, owner: TOKEN_STATE },
      {
        accountIndex: 12,
        amount: 19_828_349_455_043n,
        mint: MINT,
        owner: POOL_AUTHORITY,
      },
      {
        accountIndex: 17,
        amount: 18_003_753n,
        mint: WSOL,
        owner: POOL_AUTHORITY,
      },
      {
        accountIndex: 23,
        amount: 1n,
        mint: POSITION_NFT_MINT,
        owner: TOKEN_STATE,
      },
    ]);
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
      [MINT, null],
      [WSOL, null],
      [POSITION_NFT_MINT, null],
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
