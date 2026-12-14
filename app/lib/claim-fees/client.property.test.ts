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
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { buildClaimFeesTransactionFor } from "../amm/fees";
import {
  dlmmPoolAccountsOf,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { CLAIM_ACCOUNTS, expectedAccounts } from "../dlmm/test-instructions";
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
import { checkPreparedClaim, ClaimFeesRequestError } from "./client";

/**
 * The browser's check of a claim Bench prepared (`checkPreparedClaim`),
 * against a wrong or compromised Bench server: the claim Bench would build,
 * changed in any way the catalogue knows, must be refused before the wallet
 * is asked whenever signing it could harm the member
 * (testing/member-harm.ts), and every refusal is the check's own.
 *
 * The token is one the real program launched on DLMM Pro, with its pool's
 * accounts as its DLMM Pro record names them
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json). The claim asked
 * for is `dlmm_claim_fees`, its accounts in the order of the program's
 * account struct and derived from raw seeds (app/lib/dlmm/test-instructions.ts),
 * independent of the app's builders. It leaves one slot to Bench, its
 * first: whoever pays. It signs and lends the wrapped-SOL account's rent, so
 * it may be any address but the member's (the program doesn't ask who
 * pays).
 */

const SYSTEM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const RECORDED = vectors.tokens.find((token) => token.name === "life")!;

let payer: Address;
let wallet: Address;
let token: { mint: Address; pool: Address; dlmm: DlmmPoolAccounts };
let claim: Asked;
let context: ChangeContext;

beforeAll(async () => {
  payer = (await testKey(1)).address;
  wallet = (await testKey(2)).address;
  const otherWallet = (await testKey(3)).address;
  const mint = address(RECORDED.mint);
  const dlmm = await dlmmPoolAccountsOf({
    pool: address(RECORDED.pool),
    oracle: address(RECORDED.oracle),
    reserveX: address(RECORDED.reserveX),
    reserveY: address(RECORDED.reserveY),
    position: address(RECORDED.position),
    positionNftAccount: address(RECORDED.positionNftAccount),
    tickArrayLower: address(RECORDED.floorTickArray),
    tickArrayUpper: address(RECORDED.topTickArray),
  });
  token = { mint, pool: dlmm.pool, dlmm };
  const named = await expectedAccounts(
    RECORDED,
    { payer, owner: wallet },
    BENCH_PROGRAM_ADDRESS
  );
  claim = {
    program: BENCH_PROGRAM_ADDRESS,
    data: anchorDiscriminator("dlmm_claim_fees"),
    accounts: CLAIM_ACCOUNTS.map(([name]) => named[name]),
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
    DLMM_PRO_PROGRAM_ADDRESS,
  ];
  context = {
    payer,
    member: wallet,
    caps: {
      // DLMM Pro's claim states 150,000 compute units (app/lib/dlmm/claim.ts).
      computeUnitLimit: 150_000,
      loadedAccountsDataSizeLimit: 32 * 1024 * 1024,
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
        dlmm.pool,
        dlmm.position,
        dlmm.tickArrayLower,
        dlmm.tickArrayUpper,
        named.saleVault,
        named.tokenState,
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
        await buildClaimFeesTransactionFor({
          benchPayer: payer,
          owner: wallet,
          venue: { amm: "dlmm", mint: token.mint, pool: token.pool },
          dlmm: token.dlmm,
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
    // Bench's payer as the chain names it (the second review's H-37).
    benchPayer: payer,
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
