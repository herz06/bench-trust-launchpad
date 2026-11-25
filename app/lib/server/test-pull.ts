import {
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  signBytes,
  type Address,
  type Blockhash,
  type Transaction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import { hexToBytes, type SignedPasskeyApproval } from "../pull-keys/encoding";
import { DEFAULT_TIP_LAMPORTS, JITO_TIP_ACCOUNTS } from "../pull/jito";
import { testBlockhash } from "./test-token-chain";

/**
 * What the pull's and the claim's server tests share (pull-relay.test.ts,
 * pull-handler.test.ts, test-dlmm-pull.ts, test-dlmm-claim-fees.ts): a
 * member, their keys and signature, an approval, a transaction's lifetime
 * and tip, and how a transaction's wire reads back. A member with a live
 * token, their pull and the relay's dependencies are test-dlmm-pull.ts'.
 */

export const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
export const MEMBER = "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a11";
export const URI = `https://arweave.net/${"B".repeat(43)}`;
export const BLOCKHASH = testBlockhash(1) as Blockhash;
export const LIFETIME = { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
export const TIP = {
  tipAccount: JITO_TIP_ACCOUNTS[2],
  lamports: DEFAULT_TIP_LAMPORTS,
};

/** A passkey signature in transaction form (the fake RPC doesn't run the program, so the bytes needn't verify). */
export const APPROVAL: SignedPasskeyApproval = {
  signature: {
    publicKey: hexToBytes(vectors.passkey.publicKeyHex),
    signature: hexToBytes(vectors.assertion.signatureHex),
    message: hexToBytes(vectors.assertion.messageHex),
  },
  approval: {
    expiresAt: BigInt(vectors.pull.expiresAt),
    clientData: { __kind: "Standard" },
  },
};

export type Keys = { keyPair: CryptoKeyPair; address: Address };
export async function newKeys(): Promise<Keys> {
  const keyPair = await generateKeyPair();
  return { keyPair, address: await getAddressFromPublicKey(keyPair.publicKey) };
}

export function decode(wire: string): Transaction {
  return getTransactionDecoder().decode(getBase64Encoder().encode(wire));
}

/** A transaction's accounts, in its message's order: what a node's balances are indexed by. */
export function accountsOf(wire: string): readonly Address[] {
  return getCompiledTransactionMessageDecoder().decode(
    decode(wire).messageBytes
  ).staticAccounts;
}

/** What bench_payer holds on the fake chain. */
export const PAYER_LAMPORTS = 10_000_000_000n;

/** Adds `signer`'s signature, as the member's browser does (if the transaction asks for it at all). */
export async function signAs(signer: Keys, wire: string): Promise<string> {
  const transaction = decode(wire);
  if (!(signer.address in transaction.signatures)) return wire;
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: {
      ...transaction.signatures,
      [signer.address]: await signBytes(
        signer.keyPair.privateKey,
        new Uint8Array(transaction.messageBytes)
      ),
    },
  });
}
