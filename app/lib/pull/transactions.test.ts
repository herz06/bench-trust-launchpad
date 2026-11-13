/**
 * The pull's transaction decodes back to exactly the shape the relay accepts:
 * a version 1 message with a fixed budget in its config, fee payer the
 * owner's wallet, the passkey check, `withdraw_all` directly after it with
 * bench_payer as its payer, the owner's tip where there is one, and empty
 * signatures. The builder asks nobody anything:
 *   bun test app/lib/pull
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  parseWithdrawAllInstruction,
} from "../../generated/bench";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
} from "../launch-addresses";
import {
  hexToBytes,
  SECP256R1_PROGRAM_ADDRESS,
  secp256r1InstructionData,
  type SignedPasskeyApproval,
} from "../pull-keys/encoding";
import { TransactionTooLargeError } from "../pull-keys/transactions";
import { findPullAccounts } from "./accounts";
import {
  DEFAULT_TIP_LAMPORTS,
  JITO_DONT_FRONT_ADDRESS,
  JITO_TIP_ACCOUNTS,
  parseTipInstruction,
} from "./jito";
import {
  buildPullTransaction,
  buildWithdrawAllInstruction,
  LAMPORTS_PER_SIGNATURE,
  PULL_COMPUTE_UNIT_LIMIT,
  PULL_FEE_LAMPORTS,
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  pullWalletNeeds,
  type PullTransactionContext,
} from "./transactions";

const INSTRUCTIONS_SYSVAR = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const benchPayer = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const owner = address(vectors.owner);
/** TT 10 on devnet and its pool through Bench's devnet config. */
const mint: Address = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const pool: Address = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");
const expiresAt = BigInt(vectors.pull.expiresAt);
const key = hexToBytes(vectors.passkey.publicKeyHex);

const context: PullTransactionContext = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer,
  owner,
  mint,
  pool,
  lifetime: {
    blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
    lastValidBlockHeight: 1000n,
  },
  tip: null,
};
const tip = {
  tipAccount: JITO_TIP_ACCOUNTS[5],
  lamports: DEFAULT_TIP_LAMPORTS,
};

/** A passkey signature in transaction form (the bytes needn't verify for these structural tests). */
function signed(
  clientData: SignedPasskeyApproval["approval"]["clientData"] = {
    __kind: "Standard",
  }
): SignedPasskeyApproval {
  return {
    signature: {
      publicKey: key,
      signature: hexToBytes(vectors.assertion.signatureHex),
      message: hexToBytes(vectors.assertion.messageHex),
    },
    approval: { expiresAt, clientData },
  };
}

function decode(wire: string) {
  const bytes = getBase64Encoder().encode(wire);
  const transaction = getTransactionDecoder().decode(bytes);
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    throw new Error(`expected a version 1 message, got ${compiled.version}`);
  const message = decompileTransactionMessage(compiled);
  return {
    size: bytes.length,
    transaction,
    compiled,
    message,
    instructions: message.instructions as readonly Instruction[],
  };
}

describe("the pull's transaction", () => {
  test("a version 1 message paid by the owner's wallet, with the pull's fixed budget, no priority fee and empty signatures", async () => {
    const decoded = decode(await buildPullTransaction(context, signed()));
    expect(decoded.message.config).toEqual({
      computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    expect(decoded.compiled.staticAccounts[0]).toBe(owner);
    expect(decoded.message.feePayer.address).toBe(owner);
    expect(decoded.compiled.lifetimeToken).toBe(context.lifetime.blockhash);
    // The owner signs next, in their browser, as the fee payer; bench_payer
    // last, in the relay.
    expect(Object.keys(decoded.transaction.signatures)).toEqual([
      owner,
      benchPayer,
    ]);
    expect(
      Object.values(decoded.transaction.signatures).every(
        (signature) => signature === null
      )
    ).toBe(true);
  });

  test("the passkey check, then withdraw_all directly after it, and nothing else", async () => {
    const approval = signed();
    const decoded = decode(await buildPullTransaction(context, approval));
    expect(decoded.instructions).toHaveLength(2);
    const [check, pull] = decoded.instructions;
    expect(check.programAddress).toBe(SECP256R1_PROGRAM_ADDRESS);
    expect(check.accounts ?? []).toHaveLength(0);
    expect(new Uint8Array(check.data!)).toEqual(
      secp256r1InstructionData(approval.signature)
    );
    expect(pull.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const parsed = parseWithdrawAllInstruction(
      pull as Parameters<typeof parseWithdrawAllInstruction>[0]
    );
    expect(parsed.data.approval).toEqual({
      expiresAt,
      clientData: { __kind: "Standard" },
    });
  });

  test("withdraw_all names the owner's token's accounts, the pool's and DAMM v2's", async () => {
    const decoded = decode(await buildPullTransaction(context, signed()));
    const parsed = parseWithdrawAllInstruction(
      decoded.instructions[1] as Parameters<
        typeof parseWithdrawAllInstruction
      >[0]
    );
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
      global: a.global,
      pullKeys: a.pullKeys,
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
      instructions: INSTRUCTIONS_SYSVAR,
    });
    // The pool on devnet is the one launch-addresses derives for this config.
    const launch = await findLaunchAddresses({
      mint,
      dammConfig: address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu"),
    });
    expect(pool).toBe(launch.pool);
    expect(got.position).toBe(launch.position);
  });

  test("only bench_payer, as withdraw_all's payer, and the owner sign; what the pull writes to is writable, the rest read-only", async () => {
    const decoded = decode(await buildPullTransaction(context, signed()));
    const parsed = parseWithdrawAllInstruction(
      decoded.instructions[1] as Parameters<
        typeof parseWithdrawAllInstruction
      >[0]
    );
    const roles = Object.fromEntries(
      Object.entries(parsed.accounts).map(([name, meta]) => [name, meta.role])
    );
    const writable = [
      "pullKeys",
      "launchRecord",
      "tokenVault",
      "saleVault",
      "pullWsol",
      "benchFees",
      "pool",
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
  });

  test("with a tip: a transfer from the owner's wallet to Jito, last, after the pull, naming the marker", async () => {
    const decoded = decode(
      await buildPullTransaction({ ...context, tip }, signed())
    );
    expect(decoded.instructions).toHaveLength(3);
    expect(decoded.instructions[0].programAddress).toBe(
      SECP256R1_PROGRAM_ADDRESS
    );
    expect(decoded.instructions[1].programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(parseTipInstruction(decoded.instructions[2])).toEqual({
      payer: owner,
      tipAccount: tip.tipAccount,
      lamports: tip.lamports,
    });
    expect(decoded.compiled.staticAccounts).toContain(JITO_DONT_FRONT_ADDRESS);
    // The tip adds no signer.
    expect(Object.keys(decoded.transaction.signatures)).toEqual([
      owner,
      benchPayer,
    ]);
  });

  test("bench_payer is named by withdraw_all alone, as its payer", async () => {
    const decoded = decode(
      await buildPullTransaction({ ...context, tip }, signed())
    );
    const naming = decoded.instructions
      .map((instruction, index) => ({
        index,
        at: (instruction.accounts ?? []).flatMap((account, slot) =>
          account.address === benchPayer ? [slot] : []
        ),
      }))
      .filter(({ at }) => at.length > 0);
    expect(naming).toEqual([{ index: 1, at: [0] }]);
  });

  test("the same size whatever Chrome adds to the client data", async () => {
    const standard = decode(
      await buildPullTransaction({ ...context, tip }, signed())
    );
    const chrome = decode(
      await buildPullTransaction(
        { ...context, tip },
        signed({ __kind: "ChromeExtra" })
      )
    );
    expect(chrome.size).toBe(standard.size);
    // Far inside a version 1 transaction's 4,096 bytes.
    expect(standard.size).toBeLessThan(1_500);
  });

  test("client data no format code covers is sent in full, up to the size limit", async () => {
    const raw = (length: number) =>
      signed({ __kind: "Raw", fields: [new Uint8Array(length).fill(0x61)] });
    const fits = decode(await buildPullTransaction(context, raw(500)));
    expect(fits.size).toBeGreaterThan(1_500);
    expect(buildPullTransaction(context, raw(4_000))).rejects.toBeInstanceOf(
      TransactionTooLargeError
    );
  });

  test("refuses to build for another program than the one this client was generated for", async () => {
    expect(
      buildPullTransaction(
        { ...context, programId: address("11111111111111111111111111111111") },
        signed()
      )
    ).rejects.toThrow("this client was generated for");
  });

  test("a tip outside Jito's accounts or the limits isn't built", async () => {
    expect(
      buildPullTransaction(
        { ...context, tip: { tipAccount: owner, lamports: 5_000n } },
        signed()
      )
    ).rejects.toThrow("Not one of Jito's tip accounts");
    expect(
      buildPullTransaction(
        { ...context, tip: { ...tip, lamports: 10n ** 9n } },
        signed()
      )
    ).rejects.toThrow("A tip is between");
  });
});

describe("withdraw_all as the relay rebuilds it", () => {
  test("the same instruction for the same owner, token, pool and approval", async () => {
    const approval = signed();
    const decoded = decode(await buildPullTransaction(context, approval));
    const rebuilt = await buildWithdrawAllInstruction({
      payer: benchPayer,
      owner,
      mint,
      pool,
      approval: approval.approval,
    });
    const sent = decoded.instructions[1];
    expect(sent.programAddress).toBe(rebuilt.programAddress);
    expect(new Uint8Array(sent.data!)).toEqual(new Uint8Array(rebuilt.data!));
    expect(
      (sent.accounts ?? []).map(({ address, role }) => ({ address, role }))
    ).toEqual(
      (rebuilt.accounts ?? []).map(({ address, role }) => ({ address, role }))
    );
  });
});

describe("what a pull costs the owner's wallet", () => {
  test("the fee: three signatures at 5,000 lamports, the owner's, bench_payer's and the passkey check's", () => {
    expect(LAMPORTS_PER_SIGNATURE).toBe(5_000n);
    expect(PULL_FEE_LAMPORTS).toBe(15_000n);
  });

  test("what the wallet must hold: its minimum, the fee and the tip", () => {
    expect(pullWalletNeeds({ walletMinimum: 650_240n, tipLamports: 0n })).toBe(
      665_240n
    );
    expect(
      pullWalletNeeds({
        walletMinimum: 650_240n,
        tipLamports: DEFAULT_TIP_LAMPORTS,
      })
    ).toBe(765_240n);
    expect(
      pullWalletNeeds({ walletMinimum: 890_880n, tipLamports: 1_000n })
    ).toBe(906_880n);
  });
});
