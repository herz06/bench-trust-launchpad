/**
 * The close's transaction decodes back to exactly the shape Bench's relay and
 * the owner's browser rebuild: a version 1 message with the close's budget
 * in its config, its fixed priority fee included, fee payer bench_payer, a recent
 * blockhash, `close_sale` alone, and empty signatures. Since 2026-11-15 no
 * durable nonce: nothing of the System Program's. The builder asks nobody
 * anything:
 *   bun test app/lib/close-sale
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionSize,
  type Blockhash,
  type Transaction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_SALE_DISCRIMINATOR,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
} from "../../generated/bench";
import {
  buildCloseSaleTransaction,
  CLOSE_SALE_BUDGET,
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  CLOSE_SALE_PRIORITY_FEE_LAMPORTS,
  type CloseSaleTransactionInput,
} from "./transactions";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const benchPayer = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const owner = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const BLOCKHASH = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash;

const input: CloseSaleTransactionInput = {
  benchPayer,
  owner,
  lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n },
  config: CLOSE_SALE_BUDGET,
};

function decode(transaction: Transaction) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1) throw new Error("Expected a version 1 message");
  return { compiled, message: decompileTransactionMessage(compiled) };
}

describe("the close's transaction", () => {
  test("close_sale alone, paid by bench_payer, on the blockhash given, with the close's budget and nothing signed", async () => {
    const transaction = await buildCloseSaleTransaction(input);
    const { compiled, message } = decode(transaction);

    expect(compiled.staticAccounts[0]).toBe(benchPayer);
    expect(compiled.lifetimeToken as string).toBe(BLOCKHASH);
    expect(message.config).toEqual({
      computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: CLOSE_SALE_PRIORITY_FEE_LAMPORTS,
    });
    // The close's one priority fee, which Bench pays: 0.0001 SOL in all
    // (decided 2026-11-30). A number of this test's own, so a change of
    // the constant has to be made here too.
    expect(message.config?.priorityFeeLamports).toBe(100_000n);
    expect(CLOSE_SALE_BUDGET.priorityFeeLamports).toBe(100_000n);

    expect(message.instructions).toHaveLength(1);
    const [close] = message.instructions;
    expect(close.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(close.data).toEqual(CLOSE_SALE_DISCRIMINATOR);
    expect(close.accounts).toEqual([
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: (await findGlobalPda())[0], role: AccountRole.READONLY },
      {
        address: (await findTokenStatePda({ owner }))[0],
        role: AccountRole.WRITABLE,
      },
      {
        address: (await findPullKeysPda({ owner }))[0],
        role: AccountRole.READONLY,
      },
      // Since 2026-11-26: read by the program, to refuse a durable nonce.
      {
        address: address("Sysvar1nstructions1111111111111111111111111"),
        role: AccountRole.READONLY,
      },
    ]);
    // Nothing of a durable nonce: no System Program, no nonce account.
    expect(compiled.staticAccounts).not.toContain(SYSTEM_PROGRAM);

    // Two signers, both slots empty: the owner's browser signs, then Bench.
    expect(transaction.signatures).toEqual({
      [benchPayer]: null,
      [owner]: null,
    });
  });

  test("its size: smaller than with the nonce's advance (493 bytes on devnet, 2026-11-10)", async () => {
    const transaction = await buildCloseSaleTransaction(input);
    // 386 bytes until the Instructions sysvar became its fifth account
    // (2026-11-26), 419 until its priority fee's 8 bytes (2026-11-30).
    expect(getTransactionSize(transaction)).toBe(427);
  });

  test("the last valid block height isn't in the message: any value builds the same bytes", async () => {
    const one = await buildCloseSaleTransaction(input);
    const other = await buildCloseSaleTransaction({
      ...input,
      lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 0n },
    });
    expect(other.messageBytes).toEqual(one.messageBytes);
  });

  test("another blockhash, owner or payer builds another message", async () => {
    const one = await buildCloseSaleTransaction(input);
    for (const changed of [
      {
        ...input,
        lifetime: {
          blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM" as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
      },
      { ...input, owner: benchPayer, benchPayer: owner },
    ])
      expect(
        (await buildCloseSaleTransaction(changed)).messageBytes
      ).not.toEqual(one.messageBytes);
  });
});
