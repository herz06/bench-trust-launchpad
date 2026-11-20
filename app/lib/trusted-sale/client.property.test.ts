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
import { addressAt, sameBytes } from "../testing/v1-wire";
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
 */

const SYSTEM = address("11111111111111111111111111111111");
const SYSVAR_INSTRUCTIONS = address(
  "Sysvar1nstructions1111111111111111111111111"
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
    address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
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
      await ticketOf(mint, otherWallet)
    );
  }
  context = {
    payer,
    member: wallet,
    caps: {
      computeUnitLimit: 60_000,
      loadedAccountsDataSizeLimit: 2 * 1024 * 1024,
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
  lamports: fc.bigInt({ min: 1_000_000n, max: 10n ** 12n }),
  approval: fc.uint8Array({ minLength: 121 + 64, maxLength: 121 + 64 }),
  blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
  pageKnowsWallet: fc.boolean(),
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

/** An Ed25519 check in the layout Bench writes (the browser reads none of it). */
function approvalCheck(bytes: Uint8Array): Instruction {
  const data = new Uint8Array(16 + 32 + 64 + 121);
  const view = new DataView(data.buffer);
  data[0] = 1;
  view.setUint16(2, 48, true);
  view.setUint16(4, 0xffff, true);
  view.setUint16(6, 16, true);
  view.setUint16(8, 0xffff, true);
  view.setUint16(10, 112, true);
  view.setUint16(12, 121, true);
  view.setUint16(14, 0xffff, true);
  data.set(bytes.subarray(0, 64), 48);
  data.set(bytes.subarray(64), 112);
  return { programAddress: address(ED25519_PROGRAM), data };
}

async function prepare(input: PreparedOne) {
  const mint = mints[input.mint];
  const [tokenState] = await stateOf(owners[input.mint]);
  const [saleVault] = await vaultOf(mint);
  const ticket = await ticketOf(mint, wallet);
  const instructions =
    input.action === "deposit"
      ? [
          approvalCheck(input.approval),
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
          computeUnitLimit: 60_000,
          loadedAccountsDataSizeLimit: 2 * 1024 * 1024,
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
  const asked: Asked = {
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
  return { wire, asked, mint };
}

const check = (wire: Uint8Array, input: PreparedOne, mint: Address) =>
  checkPrepared(
    getBase64Decoder().decode(wire),
    input.action === "deposit"
      ? {
          action: "deposit",
          mint,
          lamports: input.lamports,
          ...(input.pageKnowsWallet ? { wallet } : {}),
        }
      : {
          action: "withdraw",
          mint,
          ...(input.pageKnowsWallet ? { wallet } : {}),
        }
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
            const { wire: prepared, asked, mint } = await prepare(input);
            const wire = applyChange(prepared, change, context);
            const harm = harms(wire, wallet, asked);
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
            const report = `${wrong}: ${input.action} pageKnowsWallet=${input.pageKnowsWallet} ${describeChange(change)}`;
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
});
