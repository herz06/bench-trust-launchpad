/**
 * The member signs in the browser with their Turnkey wallet, as bench-network's
 * `signTurnkeySolanaTransaction` does: the active session must hold the
 * member's own wallet (the address Bench sent their browser), and Turnkey
 * signs the whole wire transaction, sent as hex.
 *
 * Added: Turnkey's answer is checked before anything else sees it. The message
 * must be byte for byte the one sent, the member's signature must be there and
 * valid, and every other signature slot must be as it was (bench_payer's still
 * empty, for Bench's relay to fill). The client is a parameter, so tests and
 * the end-to-end test use a fake one.
 */
import {
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  verifySignature,
  type Address,
  type ReadonlyUint8Array,
  type Transaction,
} from "@solana/kit";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export type TurnkeyAccount = { address: string; addressFormat: string };

/** The parts of @turnkey/core's client that signing uses. */
export type TurnkeySigningClient<A extends TurnkeyAccount = TurnkeyAccount> = {
  getSession(): Promise<{ organizationId: string; expiry: number } | undefined>;
  fetchWallets(): Promise<{ accounts: A[] }[]>;
  signTransaction(params: {
    walletAccount: A;
    unsignedTransaction: string;
    transactionType: "TRANSACTION_TYPE_SOLANA";
  }): Promise<string>;
};

export type TurnkeySigningErrorCode =
  "no_session" | "wrong_wallet" | "bad_signature" | "changed_transaction";

export class TurnkeySigningError extends Error {
  constructor(
    readonly code: TurnkeySigningErrorCode,
    message: string
  ) {
    super(message);
    this.name = "TurnkeySigningError";
  }
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

function decode(bytes: ReadonlyUint8Array, what: string): Transaction {
  try {
    return getTransactionDecoder().decode(bytes);
  } catch {
    throw new TurnkeySigningError(
      "changed_transaction",
      `${what} can't be read`
    );
  }
}

/**
 * Checks Turnkey's signed transaction against the one sent: same message, the
 * member's valid signature added, nothing else changed. Returns its bytes.
 */
export async function checkSignedTransaction(
  sent: ReadonlyUint8Array,
  returned: ReadonlyUint8Array,
  signer: Address
): Promise<Uint8Array> {
  const before = decode(sent, "The transaction");
  const after = decode(returned, "Turnkey's signed transaction");
  if (!sameBytes(before.messageBytes, after.messageBytes)) {
    throw new TurnkeySigningError(
      "changed_transaction",
      "Turnkey returned a different transaction"
    );
  }
  const slots = Object.keys(before.signatures) as Address[];
  const returnedSlots = Object.keys(after.signatures) as Address[];
  if (
    slots.length !== returnedSlots.length ||
    !slots.every((slot) => returnedSlots.includes(slot)) ||
    !slots.includes(signer)
  ) {
    throw new TurnkeySigningError(
      "changed_transaction",
      "Turnkey returned other signers"
    );
  }
  for (const slot of slots) {
    if (slot === signer) continue;
    const was = before.signatures[slot];
    const is = after.signatures[slot];
    if (was === null ? is !== null : is === null || !sameBytes(was, is)) {
      throw new TurnkeySigningError(
        "changed_transaction",
        "Turnkey changed another signer's slot"
      );
    }
  }
  const signature = after.signatures[signer];
  if (
    !signature ||
    !(await verifySignature(
      await getPublicKeyFromAddress(signer),
      signature,
      after.messageBytes
    ))
  ) {
    throw new TurnkeySigningError(
      "bad_signature",
      "Turnkey's signature for the wallet is missing or invalid"
    );
  }
  const bytes = new Uint8Array(getTransactionEncoder().encode(after));
  if (!sameBytes(bytes, returned)) {
    throw new TurnkeySigningError(
      "changed_transaction",
      "Turnkey's signed transaction has unexpected bytes"
    );
  }
  return bytes;
}

/** Signs a wire transaction with the member's Turnkey wallet, then checks the result. */
export async function signTurnkeySolanaTransaction<A extends TurnkeyAccount>(
  client: TurnkeySigningClient<A>,
  {
    expectedAddress,
    transaction,
  }: { expectedAddress: Address; transaction: ReadonlyUint8Array },
  now = Date.now()
): Promise<Uint8Array> {
  const session = await client.getSession();
  if (!session || session.expiry * 1000 <= now) {
    throw new TurnkeySigningError("no_session", "Sign in with X again to sign");
  }
  const wallets = await client.fetchWallets();
  const walletAccount = wallets
    .flatMap((wallet) => wallet.accounts)
    .find(
      (account) =>
        account.addressFormat === "ADDRESS_FORMAT_SOLANA" &&
        account.address === expectedAddress
    );
  if (!walletAccount) {
    throw new TurnkeySigningError(
      "wrong_wallet",
      "This browser's Turnkey session doesn't hold your Bench wallet. Sign in with X again."
    );
  }
  const signedHex = await client.signTransaction({
    walletAccount,
    unsignedTransaction: bytesToHex(new Uint8Array(transaction)),
    transactionType: "TRANSACTION_TYPE_SOLANA",
  });
  let returned: Uint8Array;
  try {
    if (typeof signedHex !== "string" || !/^([0-9a-f]{2})+$/i.test(signedHex))
      throw new Error("not hex");
    returned = hexToBytes(signedHex.toLowerCase());
  } catch {
    throw new TurnkeySigningError(
      "changed_transaction",
      "Turnkey returned no signed transaction"
    );
  }
  return checkSignedTransaction(transaction, returned, expectedAddress);
}
