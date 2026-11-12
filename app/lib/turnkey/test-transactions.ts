/**
 * Test helper: real version 1 pull-key transactions for any owner, as the dev
 * page builds them, with a stand-in budget measurement and the golden-vector
 * passkey signature (structure only; the bytes needn't verify off-chain).
 */
import { getBase64Encoder, type Address, type Blockhash } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { hexToBytes, type SignedPasskeyApproval } from "../pull-keys/encoding";
import {
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  type EstimateResourceLimits,
} from "../pull-keys/transactions";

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
        })
      : kind === "replace"
        ? await buildStartPullKeyRecoveryTransaction(context, {
            newKey: key,
            proof: approval(key),
          })
        : await buildCancelPullKeyRecoveryTransaction(context, {
            approval: approval(key),
          });
  return new Uint8Array(getBase64Encoder().encode(wire));
}
