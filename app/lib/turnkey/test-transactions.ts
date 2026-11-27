/**
 * Test helper: real version 1 pull-key transactions for any owner, as the dev
 * page builds them, with a stand-in budget measurement and the golden-vector
 * passkey signature (structure only; the bytes needn't verify off-chain).
 * A register and a replace carry Bench's approval of the key first, as the
 * program requires since 2026-11-26: signed, for that owner, by the golden
 * vectors' test approval key (`TEST_APPROVAL_KEY`), so a relay that takes
 * that key as Bench's, with a clock up to 300 seconds before
 * `TEST_APPROVAL_EXPIRES_AT`, takes it.
 */
import {
  address,
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase64Encoder,
  signBytes,
  type Address,
  type Blockhash,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  hexToBytes,
  KeyApprovalStep,
  type SignedPasskeyApproval,
} from "../pull-keys/encoding";
import {
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  type BenchKeyApproval,
  type EstimateResourceLimits,
} from "../pull-keys/transactions";
import {
  approvalInstruction,
  signKeyApproval,
} from "../server/approval-signer";

/** The approval key these transactions' approvals are signed with: the golden vectors' test key. */
export const TEST_APPROVAL_KEY = address(
  vectors.depositApproval.approvalPublicKey
);
/** When those approvals expire (Unix seconds): the golden vectors' key approval's expiry. */
export const TEST_APPROVAL_EXPIRES_AT = BigInt(vectors.keyApproval.expiresAt);

const estimateResourceLimits = (async () => ({
  computeUnitLimit: 40_000,
  loadedAccountsDataSizeLimit: 300_000,
})) as unknown as EstimateResourceLimits;

function approval(publicKey: Uint8Array): SignedPasskeyApproval {
  return {
    signature: {
      publicKey,
      signature: hexToBytes(vectors.assertion.signatureHex),
      message: hexToBytes(vectors.assertion.messageHex),
    },
    approval: {
      expiresAt: BigInt(vectors.pullKeyProof.expiresAt),
      clientData: { __kind: "Standard" },
    },
  };
}

/** Bench's approval of `key` as `owner`'s key for `step`, signed by TEST_APPROVAL_KEY. */
async function benchApproval(
  owner: Address,
  key: Uint8Array,
  step: KeyApprovalStep
): Promise<BenchKeyApproval> {
  const keys = await createKeyPairFromPrivateKeyBytes(
    hexToBytes(vectors.depositApproval.testApprovalSecretHex)
  );
  const signed = await signKeyApproval(
    {
      programId: BENCH_PROGRAM_ADDRESS,
      owner,
      key,
      step,
      expiresAt: TEST_APPROVAL_EXPIRES_AT,
    },
    {
      address: await getAddressFromPublicKey(keys.publicKey),
      sign: (message) => signBytes(keys.privateKey, message),
    }
  );
  return {
    instructionData: Uint8Array.from(approvalInstruction(signed).data!),
  };
}

/** Wire bytes of a register or replace (the owner signs) or cancel (only bench_payer signs) transaction. */
export async function pullKeyTransaction(
  kind: "register" | "replace" | "cancel",
  owner: Address,
  benchPayer: Address
): Promise<Uint8Array> {
  const context = {
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer,
    owner,
    lifetime: {
      blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
      lastValidBlockHeight: 1000n,
    },
    estimateResourceLimits,
  };
  const key = hexToBytes(vectors.passkey.publicKeyHex);
  const wire =
    kind === "register"
      ? await buildRegisterPullKeyTransaction(context, {
          key,
          proof: approval(key),
          benchApproval: await benchApproval(
            owner,
            key,
            KeyApprovalStep.FirstKey
          ),
        })
      : kind === "replace"
        ? await buildStartPullKeyRecoveryTransaction(context, {
            newKey: key,
            proof: approval(key),
            benchApproval: await benchApproval(
              owner,
              key,
              KeyApprovalStep.Replacement
            ),
          })
        : await buildCancelPullKeyRecoveryTransaction(context, {
            approval: approval(key),
          });
  return new Uint8Array(getBase64Encoder().encode(wire));
}
