import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  type Address,
  type Nonce,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
} from "../../generated/bench";
import { propertyOptions } from "../property-testing";
import { harms, memberView, type Asked } from "../testing/member-harm";
import {
  anchorDiscriminator,
  createSurvey,
  PROPERTY_TIMEOUT_MS,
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
import { checkPreparedClose, CloseSaleRequestError } from "./client";
import { closeNonceAddresses } from "./nonce-accounts";
import { buildCloseSaleTransaction, CLOSE_SALE_BUDGET } from "./transactions";

/**
 * The browser's check of a close Bench prepared (`checkPreparedClose`),
 * against a wrong or compromised Bench server: the close Bench would build,
 * changed in any way the catalogue knows, must be refused before the wallet
 * is asked whenever signing it could harm the member
 * (testing/member-harm.ts), and every refusal is the check's own.
 *
 * `close_sale` leaves no slot free: every account follows from the member's
 * wallet. A close runs on a durable nonce, so who may send it is material:
 * the nonce's authority can land it whenever they like while the nonce is
 * unused. Bench's payer is that authority by design, on its own nonce
 * accounts, so a close signed on one of them gives Bench nothing it doesn't
 * have. The check takes the payer from the chain's settings (here `payer`),
 * never from Bench's answer, and only that payer's own nonce accounts: so
 * that holds for a wrong answer too. What Bench still chooses (which of its
 * nonce accounts, and the value) doesn't name the member's wallet.
 */

const SYSTEM = address("11111111111111111111111111111111");

let payer: Address;
let wallet: Address;
let otherWallet: Address;
/** All of Bench's payer's nonce accounts, and another key's. */
let benchNonceAccounts: Address[];
let otherNonceAccounts: Address[];
/** The two of Bench's that its prepare picks here. */
let nonceAccounts: Address[];
let close: Asked;
let context: ChangeContext;

beforeAll(async () => {
  payer = (await testKey(1)).address;
  wallet = (await testKey(2)).address;
  otherWallet = (await testKey(3)).address;
  benchNonceAccounts = await closeNonceAddresses(payer);
  otherNonceAccounts = await closeNonceAddresses(otherWallet);
  nonceAccounts = [benchNonceAccounts[0], benchNonceAccounts[31]];
  const [global] = await findGlobalPda();
  const [tokenState] = await findTokenStatePda({ owner: wallet });
  const [pullKeys] = await findPullKeysPda({ owner: wallet });
  close = {
    program: BENCH_PROGRAM_ADDRESS,
    data: anchorDiscriminator("close_sale"),
    accounts: [wallet, global, tokenState, pullKeys],
    free: [],
    notMember: [],
    nonce: { accounts: benchNonceAccounts, authority: payer },
  };
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
  ];
  context = {
    payer,
    member: wallet,
    caps: {
      computeUnitLimit: 30_000,
      loadedAccountsDataSizeLimit: 2 * 1024 * 1024,
      priorityFee: 20_000,
      heapSize: 256 * 1024,
    },
    pool: {
      addresses: [
        payer,
        wallet,
        otherWallet,
        global,
        tokenState,
        pullKeys,
        (await findTokenStatePda({ owner: otherWallet }))[0],
        (await findPullKeysPda({ owner: otherWallet }))[0],
        address("SysvarRecentB1ockHashes11111111111111111111"),
        ...nonceAccounts,
        // Another of Bench's, and another key's own: what a wrong Bench
        // could put in the nonce account's place.
        benchNonceAccounts[7],
        otherNonceAccounts[0],
        ...programs,
      ],
      programs,
    },
  };
});

const preparedClose = fc.record({
  nonceAccount: fc.nat({ max: 1 }),
  nonce: fc.uint8Array({ minLength: 32, maxLength: 32 }),
});
type PreparedClose =
  typeof preparedClose extends fc.Arbitrary<infer T> ? T : never;

async function prepare(input: PreparedClose): Promise<Uint8Array> {
  const transaction = await buildCloseSaleTransaction({
    benchPayer: payer,
    owner: wallet,
    nonceAccount: nonceAccounts[input.nonceAccount],
    nonce: addressAt(input.nonce) as string as Nonce,
    config: CLOSE_SALE_BUDGET,
  });
  return Uint8Array.from(
    getBase64Encoder().encode(getBase64EncodedWireTransaction(transaction))
  );
}

const check = (wire: Uint8Array) =>
  checkPreparedClose(getBase64Decoder().decode(wire), {
    wallet,
    benchPayer: payer,
  }).then(
    (signer) => ({ kind: "accepted" as const, signer }),
    (error: unknown) =>
      error instanceof CloseSaleRequestError
        ? { kind: "refused" as const, code: error.code }
        : { kind: "crashed" as const, error }
  );

const survey = createSurvey("checkPreparedClose");
afterAll(() => survey.print());

/** Cases of each kind of change, by default: 48 cases of change, 720 in all. */
const RUNS_PER_KIND = 15;

describe("the browser's check of a prepared close, against a wrong Bench", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `whatever Bench sends instead (${kind}), the wallet is asked only for what can't harm the member, and every refusal is the check's own`,
      async () => {
        await fc.assert(
          fc.asyncProperty(preparedClose, arbitrary, async (input, change) => {
            const prepared = await prepare(input);
            const wire = applyChange(prepared, change, context);
            const harm = harms(wire, wallet, close);
            const outcome = await check(wire);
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
                      !memberView(wire, wallet)?.signs
                    ? "accepted, yet the member doesn't sign"
                    : !changed && outcome.kind !== "accepted"
                      ? "refused what Bench prepared"
                      : null;
            if (!wrong) return;
            const report = `${wrong}: ${describeChange(change)}`;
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
    "whatever payer and nonce account Bench's answer names, the wallet is asked only for a close Bench's payer alone can send",
    async () => {
      const who = { bench: () => payer, other: () => otherWallet };
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            payer: fc.constantFrom<keyof typeof who>("bench", "other"),
            nonceAccount: fc.record({
              of: fc.constantFrom<keyof typeof who | "nobody">(
                "bench",
                "other",
                "nobody"
              ),
              index: fc.nat({ max: 31 }),
              bytes: fc.uint8Array({ minLength: 32, maxLength: 32 }),
            }),
            nonce: fc.uint8Array({ minLength: 32, maxLength: 32 }),
          }),
          async (input) => {
            const feePayer = who[input.payer]();
            const { of, index, bytes } = input.nonceAccount;
            const nonceAccount =
              of === "nobody"
                ? addressAt(bytes)
                : (of === "bench" ? benchNonceAccounts : otherNonceAccounts)[
                    index
                  ];
            const wire = Uint8Array.from(
              getBase64Encoder().encode(
                getBase64EncodedWireTransaction(
                  await buildCloseSaleTransaction({
                    benchPayer: feePayer,
                    owner: wallet,
                    nonceAccount,
                    nonce: addressAt(input.nonce) as string as Nonce,
                    config: CLOSE_SALE_BUDGET,
                  })
                )
              )
            );
            const outcome = await check(wire);
            const harm = harms(wire, wallet, close);
            if (outcome.kind === "accepted") expect(harm).toBeNull();
            // Bench's own close, and nothing else, is taken.
            expect(outcome).toEqual(
              feePayer === payer && benchNonceAccounts.includes(nonceAccount)
                ? { kind: "accepted", signer: wallet }
                : { kind: "refused", code: "wrong_transaction" }
            );
          }
        ),
        propertyOptions(60)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "what Bench prepared is taken, and its signer is the member",
    async () => {
      await fc.assert(
        fc.asyncProperty(preparedClose, async (input) => {
          const wire = await prepare(input);
          expect(harms(wire, wallet, close)).toBeNull();
          expect(await check(wire)).toEqual({
            kind: "accepted",
            signer: wallet,
          });
        }),
        propertyOptions(10)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});
