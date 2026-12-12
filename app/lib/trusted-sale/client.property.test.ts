import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  findTokenStatePda,
  getPresaleDepositInstruction,
  getPresaleWithdrawInstruction,
} from "../../generated/bench";
import { propertyOptions } from "../property-testing";
import { harms, memberView, type Asked } from "../testing/member-harm";
import {
  anchorDiscriminator,
  createSurvey,
  PROPERTY_TIMEOUT_MS,
  remembered,
  SURVEY,
  testKey,
} from "../testing/relay-harness";
import {
  applyChange,
  CHANGE_CASES,
  describeChange,
  ED25519_PROGRAM,
  SECP256R1_PROGRAM,
  type ChangeContext,
} from "../testing/relay-mutations";
import {
  addressAt,
  bytesOf,
  messageAsKitSplitsIt,
  readMessage,
  readOlderMessage,
  sameBytes,
} from "../testing/v1-wire";
import { checkPrepared, TrustedSaleRequestError } from "./client";

/**
 * The browser's check of a deposit or withdrawal Bench prepared
 * (`checkPrepared`), against a wrong or compromised Bench server: Bench's
 * transaction for what the member asked, changed in any way the catalogue
 * knows, must be refused before the wallet is asked whenever signing it
 * could harm the member (testing/member-harm.ts), and every refusal is the
 * client's own error, never a crash.
 *
 * The slots a deposit or withdrawal leaves free (see `asked` below):
 * - the token state (slot 3): the program takes only the token state whose
 *   mint the sale's vault and the member's ticket are derived from, and the
 *   check pins those two to the asked mint;
 * - Bench's payer (slot 1): the program takes only the payer the global
 *   settings name. In a deposit it signs and pays the ticket's rent, so it
 *   may not be the member; in a withdrawal it only gets the ticket's rent
 *   back.
 *
 * Since step 15 a deposit's approval names the seal of the order's trust
 * level, which the program keeps in the ticket. So one more harm beside
 * testing/member-harm.ts's: a deposit that would land with an approval the
 * program takes (`sealKept`) whose seal isn't the one the member's browser
 * made. The order would then buy with a level the member didn't choose.
 *
 * Since the second review's H-11 a deposit opens the member's own token
 * account of the token first, paid by their wallet: the member asks for two
 * instructions, that creation (no slot free: another wallet's or token's
 * account would spend the member's SOL on it) and the deposit. Since
 * 2026-11-28 Bench leaves the creation out where the account exists (the
 * verification round's R-H-04-V1), and the deposit alone harms the member
 * no more: where the account is missing after all, the payout keeps their
 * tokens waiting for a claim. So a deposit is no harm in either shape
 * (`alsoAsked`).
 */

const SYSTEM = address("11111111111111111111111111111111");
const SYSVAR_INSTRUCTIONS = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = address(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);

let payer: Address;
let wallet: Address;
let otherWallet: Address;
let mints: Address[];
let owners: Address[];
let global: Address;
let context: ChangeContext;

/** Where things live, worked out once per address: program addresses take a while. */
const stateOf = remembered((owner: Address) => findTokenStatePda({ owner }));
const vaultOf = remembered((mint: Address) => findSaleVaultPda({ mint }));
const ataOf = remembered(async function ataOf(mint: Address, owner: Address) {
  return (
    await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM })
  )[0];
});
const ticketOf = remembered(async function ticketOf(
  mint: Address,
  depositor: Address
) {
  const encoder = getAddressEncoder();
  return (
    await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [
        new TextEncoder().encode("ticket"),
        encoder.encode(mint),
        encoder.encode(depositor),
      ],
    })
  )[0];
});

beforeAll(async () => {
  payer = (await testKey(1)).address;
  wallet = (await testKey(2)).address;
  otherWallet = (await testKey(3)).address;
  mints = [(await testKey(11)).address, (await testKey(12)).address];
  owners = [(await testKey(21)).address, (await testKey(22)).address];
  [global] = await findGlobalPda();
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
    TOKEN_PROGRAM,
    ASSOCIATED_TOKEN_PROGRAM,
  ];
  const addresses: Address[] = [
    payer,
    wallet,
    otherWallet,
    global,
    SYSVAR_INSTRUCTIONS,
    ...programs,
  ];
  for (const [i, mint] of mints.entries()) {
    addresses.push(
      mint,
      (await findSaleVaultPda({ mint }))[0],
      (await findTokenStatePda({ owner: owners[i] }))[0],
      await ticketOf(mint, wallet),
      await ticketOf(mint, otherWallet),
      await ataOf(mint, wallet),
      await ataOf(mint, otherWallet)
    );
  }
  context = {
    payer,
    member: wallet,
    caps: {
      computeUnitLimit: 100_000,
      loadedAccountsDataSizeLimit: 12 * 1024 * 1024,
      priorityFee: 20_000,
      heapSize: 256 * 1024,
    },
    pool: { addresses, programs },
  };
});

/** What Bench's prepare would build for what the member asked, unsigned. */
const preparedOne = fc.record({
  action: fc.constantFrom("deposit" as const, "withdraw" as const),
  mint: fc.nat({ max: 1 }),
  /** 0 is a level change. */
  lamports: fc.oneof(
    { weight: 1, arbitrary: fc.constant(0n) },
    { weight: 5, arbitrary: fc.bigInt({ min: 1_000_000n, max: 10n ** 12n }) }
  ),
  /** The approval key and its signature: the program's to check. */
  approvalKey: fc.uint8Array({ minLength: 32, maxLength: 32 }),
  approvalSignature: fc.uint8Array({ minLength: 64, maxLength: 64 }),
  expiresAt: fc.bigInt({ min: 0n, max: 2n ** 40n }),
  /** The seal the member's browser made, and the approval names. */
  seal: fc.uint8Array({ minLength: 32, maxLength: 32 }),
  blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
  /** Whom a wrong Bench names as Bench's payer in the deposit: its fee payer, the member, or someone else. */
  benchPayerSlot: fc.oneof(
    { weight: 6, arbitrary: fc.constant("fee payer" as const) },
    { weight: 1, arbitrary: fc.constant("member" as const) },
    { weight: 1, arbitrary: fc.constant("someone else" as const) }
  ),
});
type PreparedOne = typeof preparedOne extends fc.Arbitrary<infer T> ? T : never;

/** A u64, little-endian. */
function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

/** A deposit approval's 153 bytes (app/lib/server/approval-signer.ts). */
function approvalMessage(
  input: Pick<PreparedOne, "expiresAt" | "seal">,
  mint: Address
): Uint8Array {
  const encoder = getAddressEncoder();
  const message = new Uint8Array(153);
  message.set(new TextEncoder().encode("bench-approval-v2"));
  message.set(encoder.encode(BENCH_PROGRAM_ADDRESS), 17);
  message.set(encoder.encode(wallet), 49);
  message.set(encoder.encode(mint), 81);
  new DataView(message.buffer).setBigInt64(113, input.expiresAt, true);
  message.set(input.seal, 121);
  return message;
}

/** The Ed25519 check of it, in the layout Bench writes. */
function approvalCheck(input: PreparedOne, mint: Address): Instruction {
  const data = new Uint8Array(16 + 32 + 64 + 153);
  const view = new DataView(data.buffer);
  data[0] = 1;
  view.setUint16(2, 48, true);
  view.setUint16(4, 0xffff, true);
  view.setUint16(6, 16, true);
  view.setUint16(8, 0xffff, true);
  view.setUint16(10, 112, true);
  view.setUint16(12, 153, true);
  view.setUint16(14, 0xffff, true);
  data.set(input.approvalKey, 16);
  data.set(input.approvalSignature, 48);
  data.set(approvalMessage(input, mint), 112);
  return { programAddress: address(ED25519_PROGRAM), data };
}

const PRESALE_DEPOSIT = anchorDiscriminator("presale_deposit");

/**
 * The seal the program would keep in the member's ticket if `wire` landed:
 * the one in the approval of the Ed25519 instruction directly before the
 * member's `presale_deposit`, read as the program reads it (approval.rs,
 * precompile.rs: one signature, all of it inside the instruction, the
 * message where its offsets say), where that approval is one it takes for
 * the member and `mint`. Null where it would keep none: no deposit of the
 * member's, or one the program refuses for its approval. Written from the
 * program, not from the browser's own reader.
 */
function sealKept(wire: Uint8Array, mint: Address): Uint8Array | null {
  const message = messageAsKitSplitsIt(wire);
  if (!message) return null;
  const v1 = readMessage(message);
  const read = v1.ok ? v1 : readOlderMessage(message);
  if (!read.ok) return null;
  const { accounts, instructions } = read.tx;
  const is = (index: number | undefined, address: Address) =>
    index !== undefined &&
    accounts[index] !== undefined &&
    sameBytes(accounts[index], bytesOf(address));
  for (const [i, ix] of instructions.entries()) {
    if (
      !is(ix.program, BENCH_PROGRAM_ADDRESS) ||
      ix.data.length < 8 ||
      !sameBytes(ix.data.subarray(0, 8), PRESALE_DEPOSIT) ||
      !is(ix.accounts[0], wallet)
    )
      continue;
    const check = instructions[i - 1];
    if (!check || !is(check.program, address(ED25519_PROGRAM))) continue;
    const data = check.data;
    if (data.length < 16 || data[0] !== 1) continue;
    const u16 = (at: number) => data[at] + 256 * data[at + 1];
    if ([4, 8, 14].some((at) => u16(at) !== 0xffff)) continue;
    const [signatureAt, keyAt, messageAt, length] = [
      u16(2),
      u16(6),
      u16(10),
      u16(12),
    ];
    if (
      signatureAt + 64 > data.length ||
      keyAt + 32 > data.length ||
      messageAt + length > data.length ||
      length !== 153
    )
      continue;
    const approval = data.subarray(messageAt, messageAt + 153);
    const expected = approvalMessage(
      {
        expiresAt: new DataView(
          approval.buffer,
          approval.byteOffset + 113,
          8
        ).getBigInt64(0, true),
        seal: Uint8Array.from(approval.subarray(121)),
      },
      mint
    );
    if (!sameBytes(approval, expected)) continue;
    const seal = approval.subarray(121);
    // All zero, all 0xFF, or 24 bytes of 0xFE first (a state a payout
    // leaves): the program refuses it (BadSeal).
    if (
      seal.every((byte) => byte === 0) ||
      seal.every((byte) => byte === 255) ||
      seal.subarray(0, 24).every((byte) => byte === 0xfe)
    )
      continue;
    return seal;
  }
  return null;
}

/** The harm of an order sealed with another level than the member's own; null if none. */
function sealHarm(
  wire: Uint8Array,
  input: PreparedOne,
  mint: Address
): string | null {
  const kept = sealKept(wire, mint);
  return kept && !sameBytes(kept, input.seal)
    ? "the order is sealed with another trust level"
    : null;
}

async function prepare(input: PreparedOne) {
  const mint = mints[input.mint];
  const [tokenState] = await stateOf(owners[input.mint]);
  const [saleVault] = await vaultOf(mint);
  const ticket = await ticketOf(mint, wallet);
  const tokenAccount = await ataOf(mint, wallet);
  const instructions =
    input.action === "deposit"
      ? [
          // The member's own token account of the token, paid by their wallet (H-11).
          getCreateAssociatedTokenIdempotentInstruction({
            payer: createNoopSigner(wallet),
            ata: tokenAccount,
            owner: wallet,
            mint,
          }),
          approvalCheck(input, mint),
          getPresaleDepositInstruction({
            depositor: createNoopSigner(wallet),
            benchPayer: createNoopSigner(
              input.benchPayerSlot === "fee payer"
                ? payer
                : input.benchPayerSlot === "member"
                  ? wallet
                  : otherWallet
            ),
            global,
            tokenState,
            saleVault,
            ticket,
            amount: input.lamports,
          }),
        ]
      : [
          getPresaleWithdrawInstruction({
            depositor: createNoopSigner(wallet),
            benchPayer: payer,
            global,
            tokenState,
            saleVault,
            ticket,
          }),
        ];
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(payer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: addressAt(input.blockhash) as string as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          // The budgets Bench's prepare sets (../trusted-sale/budget.ts).
          computeUnitLimit: input.action === "deposit" ? 100_000 : 40_000,
          loadedAccountsDataSizeLimit: 12 * 1024 * 1024,
        },
        m
      )
  );
  const wire = Uint8Array.from(
    getBase64Encoder().encode(
      getBase64EncodedWireTransaction(compileTransaction(message))
    )
  );
  const deposit = input.action === "deposit";
  /** A deposit's first: the member's own token account of the mint, paid by them. */
  const opens: Asked = {
    program: ASSOCIATED_TOKEN_PROGRAM,
    data: Uint8Array.from([1]),
    accounts: [wallet, tokenAccount, wallet, mint, SYSTEM, TOKEN_PROGRAM],
    free: [],
    notMember: [],
  };
  const action: Asked = {
    program: BENCH_PROGRAM_ADDRESS,
    data: deposit
      ? Uint8Array.from([
          ...anchorDiscriminator("presale_deposit"),
          ...u64(input.lamports),
        ])
      : anchorDiscriminator("presale_withdraw"),
    accounts: deposit
      ? [
          wallet,
          payer,
          global,
          tokenState,
          saleVault,
          ticket,
          SYSVAR_INSTRUCTIONS,
          SYSTEM,
        ]
      : [wallet, payer, global, tokenState, saleVault, ticket, SYSTEM],
    free: deposit ? [3] : [1, 3],
    notMember: deposit ? [1] : [],
  };
  const asked: readonly Asked[] = deposit ? [opens, action] : [action];
  // The other shape the member's deposit may take: without the creation.
  const alsoAsked: readonly Asked[] | null = deposit ? [action] : null;
  return { wire, asked, alsoAsked, mint };
}

/**
 * The check as the member's page asks it since the second review's H-38:
 * for the member's own wallet, and Bench's payer as the program's settings
 * name it, which this browser reads from the chain.
 */
const check = (wire: Uint8Array, input: PreparedOne, mint: Address) =>
  checkPrepared(
    getBase64Decoder().decode(wire),
    input.action === "deposit"
      ? {
          action: "deposit",
          mint,
          lamports: input.lamports,
          seal: input.seal,
          wallet,
          benchPayer: payer,
        }
      : { action: "withdraw", mint, wallet, benchPayer: payer }
  ).then(
    (signer) => ({ kind: "accepted" as const, signer }),
    (error: unknown) =>
      error instanceof TrustedSaleRequestError
        ? { kind: "refused" as const, code: error.code }
        : { kind: "crashed" as const, error }
  );

const survey = createSurvey("checkPrepared");
afterAll(() => survey.print());

/** Cases of each kind of change, by default: 48 cases of change, 1440 in all. */
const RUNS_PER_KIND = 30;

describe("the browser's check of a prepared deposit or withdrawal, against a wrong Bench", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `whatever Bench sends instead (${kind}), the wallet is asked only for what can't harm the member, and every refusal is the check's own`,
      async () => {
        await fc.assert(
          fc.asyncProperty(preparedOne, arbitrary, async (input, change) => {
            const {
              wire: prepared,
              asked,
              alsoAsked,
              mint,
            } = await prepare(input);
            const wire = applyChange(prepared, change, context);
            const asAsked = harms(wire, wallet, asked);
            const harm =
              (asAsked && alsoAsked
                ? harms(wire, wallet, alsoAsked)
                : asAsked) ?? sealHarm(wire, input, mint);
            const outcome = await check(wire, input, mint);
            const changed = !sameBytes(wire, prepared);
            survey.count(
              outcome.kind === "accepted"
                ? changed
                  ? `accepted changed: ${change.kind}${harm ? ` (HARM: ${harm})` : ""}`
                  : "accepted as prepared"
                : outcome.kind === "refused"
                  ? `refused ${outcome.code}`
                  : "crashed"
            );
            const wrong =
              outcome.kind === "crashed"
                ? `crashed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
                : outcome.kind === "accepted" && harm
                  ? `the wallet would be asked to sign harm: ${harm}`
                  : outcome.kind === "accepted" &&
                      outcome.signer !== wallet &&
                      memberView(wire, wallet)?.signs
                    ? "accepted for another signer while the member signs too"
                    : !changed &&
                        input.benchPayerSlot === "fee payer" &&
                        outcome.kind !== "accepted"
                      ? "refused what Bench prepared"
                      : null;
            if (!wrong) return;
            const report = `${wrong}: ${input.action} ${describeChange(change)}`;
            if (!SURVEY) throw new Error(report);
            survey.note(`${wrong} | ${change.kind}`, report);
          }),
          propertyOptions(RUNS_PER_KIND)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }

  test(
    "what Bench prepared is taken, and its signer is the member",
    async () => {
      await fc.assert(
        fc.asyncProperty(preparedOne, async (generated) => {
          const input = { ...generated, benchPayerSlot: "fee payer" as const };
          const { wire, asked, mint } = await prepare(input);
          expect(harms(wire, wallet, asked)).toBeNull();
          expect(sealHarm(wire, input, mint)).toBeNull();
          expect(await check(wire, input, mint)).toEqual({
            kind: "accepted",
            signer: wallet,
          });
        }),
        propertyOptions(30)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "a deposit whose approval names another seal than the member's browser made is refused, whatever the seal",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          preparedOne,
          fc.uint8Array({ minLength: 32, maxLength: 32 }),
          async (generated, theirs) => {
            fc.pre(!sameBytes(theirs, generated.seal));
            const input = {
              ...generated,
              action: "deposit" as const,
              benchPayerSlot: "fee payer" as const,
            };
            // Bench seals `theirs`; the member's browser made `input.seal`.
            const { wire, mint } = await prepare({ ...input, seal: theirs });
            expect(sealHarm(wire, input, mint)).not.toBeNull();
            expect(await check(wire, input, mint)).toEqual({
              kind: "refused",
              code: "wrong_transaction",
            });
          }
        ),
        propertyOptions(30)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});
