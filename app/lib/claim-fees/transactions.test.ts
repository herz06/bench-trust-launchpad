/**
 * The claim's transaction decodes back to exactly the shape Bench's relay
 * rebuilds: a version 1 message with a fixed budget in its config and no
 * priority fee, fee payer bench_payer, `claim_fees` alone, and empty
 * signatures. The builder asks nobody anything:
 *   bun test app/lib/claim-fees
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionSize,
  type Address,
  type Blockhash,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  CLAIM_FEES_DISCRIMINATOR,
  parseClaimFeesInstruction,
} from "../../generated/bench";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import {
  buildClaimFeesInstruction,
  buildClaimFeesTransaction,
  CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  type ClaimFeesTransactionInput,
} from "./transactions";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const benchPayer = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const owner = address(vectors.owner);
/** TT 10 on devnet and its pool through Bench's devnet config. */
const mint: Address = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const pool: Address = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");

const input: ClaimFeesTransactionInput = {
  benchPayer,
  owner,
  mint,
  pool,
  lifetime: {
    blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
    lastValidBlockHeight: 1000n,
  },
};

function decode(transaction: Transaction) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    throw new Error(`expected a version 1 message, got ${compiled.version}`);
  const message = decompileTransactionMessage(compiled);
  return {
    transaction,
    compiled,
    message,
    instructions: message.instructions as readonly Instruction[],
  };
}

/** The claim's one instruction, with its accounts by name. */
function claimOf(decoded: ReturnType<typeof decode>) {
  return parseClaimFeesInstruction(
    decoded.instructions[0] as Parameters<typeof parseClaimFeesInstruction>[0]
  );
}

describe("the claim's transaction", () => {
  test("a version 1 message paid by bench_payer, with the claim's fixed budget, no priority fee and empty signatures", async () => {
    const decoded = decode(await buildClaimFeesTransaction(input));
    expect(decoded.message.config).toEqual({
      computeUnitLimit: CLAIM_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    expect(CLAIM_FEES_COMPUTE_UNIT_LIMIT).toBe(120_000);
    expect(CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT).toBe(8 * 1024 * 1024);
    expect(decoded.compiled.staticAccounts[0]).toBe(benchPayer);
    expect(decoded.message.feePayer.address).toBe(benchPayer);
    expect(decoded.compiled.lifetimeToken).toBe(input.lifetime.blockhash);
    // The owner signs next, in their browser; bench_payer last, in the relay.
    expect(Object.keys(decoded.transaction.signatures)).toEqual([
      benchPayer,
      owner,
    ]);
    expect(
      Object.values(decoded.transaction.signatures).every(
        (signature) => signature === null
      )
    ).toBe(true);
  });

  test("claim_fees, and nothing else", async () => {
    const decoded = decode(await buildClaimFeesTransaction(input));
    expect(decoded.instructions).toHaveLength(1);
    const [claim] = decoded.instructions;
    expect(claim.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    // No arguments: the instruction's data is its discriminator.
    expect(new Uint8Array(claim.data!)).toEqual(
      new Uint8Array(CLAIM_FEES_DISCRIMINATOR)
    );
    expect(claim.accounts).toHaveLength(20);
    // Nothing named that the instruction doesn't use.
    expect(decoded.compiled.staticAccounts).toHaveLength(21);
  });

  test("claim_fees names the owner's token's accounts, the pool's and DAMM v2's", async () => {
    const parsed = claimOf(decode(await buildClaimFeesTransaction(input)));
    const a = await findPullAccounts({ owner, mint, pool });
    const got = Object.fromEntries(
      Object.entries(parsed.accounts).map(([name, meta]) => [
        name,
        meta.address,
      ])
    );
    expect(got).toEqual({
      payer: benchPayer,
      owner,
      tokenState: a.tokenState,
      launchRecord: a.launchRecord,
      mint,
      wsolMint: WSOL_MINT_ADDRESS,
      tokenVault: a.tokenVault,
      saleVault: a.saleVault,
      pullWsol: a.pullWsol,
      benchFees: a.benchFees,
      poolAuthority: a.poolAuthority,
      pool,
      position: a.position,
      positionNftAccount: a.positionNftAccount,
      dammTokenAVault: a.dammTokenAVault,
      dammTokenBVault: a.dammTokenBVault,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      systemProgram: SYSTEM_PROGRAM,
      dammEventAuthority: a.dammEventAuthority,
      dammProgram: DAMM_V2_PROGRAM_ADDRESS,
    });
    // The pool on devnet is the one launch-addresses derives for this config.
    const launch = await findLaunchAddresses({
      mint,
      dammConfig: address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu"),
    });
    expect(pool).toBe(launch.pool);
    expect(got.position).toBe(launch.position);
  });

  test("only bench_payer and the owner sign; what the claim writes to is writable, the rest read-only, the pool included", async () => {
    const parsed = claimOf(decode(await buildClaimFeesTransaction(input)));
    const roles = Object.fromEntries(
      Object.entries(parsed.accounts).map(([name, meta]) => [name, meta.role])
    );
    const writable = [
      "tokenVault",
      "saleVault",
      "pullWsol",
      "benchFees",
      "position",
      "dammTokenAVault",
      "dammTokenBVault",
    ];
    for (const [name, role] of Object.entries(roles)) {
      if (name === "payer" || name === "owner")
        expect(role).toBe(AccountRole.WRITABLE_SIGNER);
      else if (writable.includes(name)) expect(role).toBe(AccountRole.WRITABLE);
      else expect(role).toBe(AccountRole.READONLY);
    }
    // A fee claim doesn't write the pool: it can't move the price.
    expect(roles.pool).toBe(AccountRole.READONLY);
  });

  test("882 bytes, as the program's tests measured it", async () => {
    expect(getTransactionSize(await buildClaimFeesTransaction(input))).toBe(
      882
    );
  });

  test("the same bytes for the same owner, token, pool and blockhash, whatever the blockhash's last valid height", async () => {
    const built = await buildClaimFeesTransaction(input);
    const again = await buildClaimFeesTransaction({
      ...input,
      // Not part of the message: the relay rebuilds without knowing it.
      lifetime: { ...input.lifetime, lastValidBlockHeight: 0n },
    });
    expect(new Uint8Array(again.messageBytes)).toEqual(
      new Uint8Array(built.messageBytes)
    );
  });

  test("another blockhash changes the lifetime field and nothing else", async () => {
    const one = decode(await buildClaimFeesTransaction(input));
    const blockhash =
      "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" as Blockhash;
    const other = decode(
      await buildClaimFeesTransaction({
        ...input,
        lifetime: { blockhash, lastValidBlockHeight: 1000n },
      })
    );
    expect(other.compiled.lifetimeToken).toBe(blockhash);
    expect({ ...other.compiled, lifetimeToken: "" }).toEqual({
      ...one.compiled,
      lifetimeToken: "",
    });
  });

  test("for another program address, Bench's accounts move with it", async () => {
    const program = address("FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2");
    const decoded = decode(await buildClaimFeesTransaction(input, program));
    expect(decoded.instructions[0].programAddress).toBe(program);
    const a = await findPullAccounts(
      { owner, mint, pool },
      { programAddress: program }
    );
    const theirs = await findPullAccounts({ owner, mint, pool });
    const parsed = claimOf(decoded);
    expect(parsed.accounts.tokenState.address).toBe(a.tokenState);
    expect(parsed.accounts.saleVault.address).toBe(a.saleVault);
    expect(parsed.accounts.benchFees.address).toBe(a.benchFees);
    expect(a.tokenState).not.toBe(theirs.tokenState);
    // DAMM v2's own accounts stay where they are.
    expect(parsed.accounts.pool.address).toBe(pool);
    expect(parsed.accounts.dammTokenBVault.address).toBe(
      theirs.dammTokenBVault
    );
  });
});

describe("claim_fees as an instruction", () => {
  test("the transaction carries exactly the instruction built for bench_payer", async () => {
    const decoded = decode(await buildClaimFeesTransaction(input));
    const built = await buildClaimFeesInstruction({
      payer: benchPayer,
      owner,
      mint,
      pool,
    });
    const sent = decoded.instructions[0];
    expect(sent.programAddress).toBe(built.programAddress);
    expect(new Uint8Array(sent.data!)).toEqual(new Uint8Array(built.data!));
    expect(
      (sent.accounts ?? []).map(({ address, role }) => ({ address, role }))
    ).toEqual(
      (built.accounts ?? []).map(({ address, role }) => ({ address, role }))
    );
  });

  test("an owner who pays the fee themselves is the claim's only signer: it needs nothing of Bench's", async () => {
    const claim = await buildClaimFeesInstruction({
      payer: owner,
      owner,
      mint,
      pool,
    });
    expect(claim.accounts![0]).toMatchObject({
      address: owner,
      role: AccountRole.WRITABLE_SIGNER,
    });
    expect(claim.accounts![1]).toMatchObject({
      address: owner,
      role: AccountRole.WRITABLE_SIGNER,
    });
    const decoded = decode(
      await buildClaimFeesTransaction({ ...input, benchPayer: owner })
    );
    expect(Object.keys(decoded.transaction.signatures)).toEqual([owner]);
    expect(decoded.compiled.staticAccounts).not.toContain(benchPayer);
  });
});
