import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  type Address,
  type Blockhash,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
} from "../launch-addresses";
import { propertyOptions } from "../property-testing";
import { findPullAccounts } from "../pull/accounts";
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
import { checkPreparedClaim, ClaimFeesRequestError } from "./client";
import { buildClaimFeesTransaction } from "./transactions";

/**
 * The browser's check of a claim Bench prepared (`checkPreparedClaim`),
 * against a wrong or compromised Bench server: the claim Bench would build,
 * changed in any way the catalogue knows, must be refused before the wallet
 * is asked whenever signing it could harm the member
 * (testing/member-harm.ts), and every refusal is the check's own.
 *
 * `claim_fees` leaves one slot to Bench, its first: whoever pays. It signs
 * and lends the wrapped-SOL account's rent, so it may be any address but the
 * member's (the program doesn't ask who pays).
 */

const SYSTEM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const WSOL = address("So11111111111111111111111111111111111111112");
const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");

let payer: Address;
let wallet: Address;
let token: { mint: Address; pool: Address };
let claim: Asked;
let context: ChangeContext;

beforeAll(async () => {
  payer = (await testKey(1)).address;
  wallet = (await testKey(2)).address;
  const otherWallet = (await testKey(3)).address;
  const mint = (await testKey(41)).address;
  const { pool } = await findLaunchAddresses({ mint, dammConfig: CONFIG });
  token = { mint, pool };
  const a = await findPullAccounts({ owner: wallet, mint, pool });
  claim = {
    program: BENCH_PROGRAM_ADDRESS,
    data: anchorDiscriminator("claim_fees"),
    accounts: [
      payer,
      wallet,
      a.tokenState,
      a.launchRecord,
      mint,
      WSOL,
      a.tokenVault,
      a.saleVault,
      a.pullWsol,
      a.benchFees,
      a.poolAuthority,
      pool,
      a.position,
      a.positionNftAccount,
      a.dammTokenAVault,
      a.dammTokenBVault,
      TOKEN_PROGRAM,
      SYSTEM,
      a.dammEventAuthority,
      DAMM_V2_PROGRAM_ADDRESS,
    ],
    free: [],
    notMember: [0],
  };
  const otherMint = (await testKey(42)).address;
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    TOKEN_PROGRAM,
    DAMM_V2_PROGRAM_ADDRESS,
  ];
  context = {
    payer,
    member: wallet,
    caps: {
      computeUnitLimit: 120_000,
      loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
      priorityFee: 20_000,
      heapSize: 256 * 1024,
    },
    pool: {
      addresses: [
        payer,
        wallet,
        otherWallet,
        otherMint,
        mint,
        pool,
        a.position,
        a.saleVault,
        a.tokenState,
        ...programs,
      ],
      programs,
    },
  };
});

const preparedClaim = fc.record({
  blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
});
type PreparedClaim =
  typeof preparedClaim extends fc.Arbitrary<infer T> ? T : never;

/** The claim's instruction is the same for every blockhash: built once, its lifetime set per case. */
let template: Uint8Array | undefined;
async function prepare(input: PreparedClaim): Promise<Uint8Array> {
  template ??= Uint8Array.from(
    getBase64Encoder().encode(
      getBase64EncodedWireTransaction(
        await buildClaimFeesTransaction({
          benchPayer: payer,
          owner: wallet,
          ...token,
          lifetime: {
            blockhash: addressAt(new Uint8Array(32)) as string as Blockhash,
            lastValidBlockHeight: 1_000n,
          },
        })
      )
    )
  );
  // The lifetime sits after the version, header and config mask.
  const wire = Uint8Array.from(template);
  wire.set(input.blockhash, 8);
  return wire;
}

const check = (wire: Uint8Array) =>
  checkPreparedClaim(getBase64Decoder().decode(wire), {
    wallet,
    ...token,
  }).then(
    (signer) => ({ kind: "accepted" as const, signer }),
    (error: unknown) =>
      error instanceof ClaimFeesRequestError
        ? { kind: "refused" as const, code: error.code }
        : { kind: "crashed" as const, error }
  );

const survey = createSurvey("checkPreparedClaim");
afterAll(() => survey.print());

/** Cases of each kind of change, by default: 48 cases of change, 384 in all (the check builds the claim again, which takes a while). */
const RUNS_PER_KIND = 8;

describe("the browser's check of a prepared claim, against a wrong Bench", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `whatever Bench sends instead (${kind}), the wallet is asked only for what can't harm the member, and every refusal is the check's own`,
      async () => {
        await fc.assert(
          fc.asyncProperty(preparedClaim, arbitrary, async (input, change) => {
            const prepared = await prepare(input);
            const wire = applyChange(prepared, change, context);
            const harm = harms(wire, wallet, claim);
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
    "what Bench prepared is taken, and its signer is the member",
    async () => {
      await fc.assert(
        fc.asyncProperty(preparedClaim, async (input) => {
          const wire = await prepare(input);
          expect(harms(wire, wallet, claim)).toBeNull();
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
