/**
 * Runnable check D8, its T2 half (the second security review, 2026-11-27;
 * H-23): a generated member's wallet made a durable-nonce account under a
 * throwaway key, as someone with a copy of the member's session could, so
 * that the page's trade (app/lib/trade/) must refuse that wallet before
 * anything is signed (`npm run trade:devnet -- --run <handle>:0.001:<owner>`
 * in between). Then it is made a plain wallet again.
 *
 *   node … scripts/checks/devnet/nonce-wallet.ts make <handle> <payer handle> <authority file>
 *       the wallet becomes a nonce account (Allocate 80 bytes, signed by the
 *       wallet; InitializeNonceAccount under a fresh key, whose 32-byte seed
 *       is written to <authority file>, outside the repo); <payer handle>'s
 *       wallet pays the fee.
 *   node … scripts/checks/devnet/nonce-wallet.ts undo <handle> <payer handle> <authority file>
 *       the key withdraws every lamport to the payer's wallet, which closes
 *       the nonce account; then, in a transaction of its own, the payer
 *       sends the same lamports back to the address, a plain wallet again.
 *
 * Generated members only, on devnet only (scripts/lib/generated-members.ts).
 * The RPC comes from SOLANA_RPC_URL and is never printed, nor is the key.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  getAllocateInstruction,
  getInitializeNonceAccountInstruction,
  getTransferSolInstruction,
  getWithdrawNonceAccountInstruction,
} from "@solana-program/system";
import { fakeTurnkeyWalletSigner } from "../../../app/lib/server/fake-turnkey.dev";
import {
  generatedMembers,
  generatedMembersOnlyRefusal,
} from "../../lib/generated-members";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const NONCE_BYTES = 80n;
const USAGE =
  "usage: node … scripts/checks/devnet/nonce-wallet.ts <make|undo> <handle> <payer handle> <authority file>";

const url = process.env.SOLANA_RPC_URL;
if (!url) {
  console.error("SOLANA_RPC_URL isn't set.");
  process.exit(2);
}
const rpc = createSolanaRpc(url);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The wallet's lamports, owner and size, or null where no account is there. */
async function accountOf(at: Address) {
  const { value } = await rpc
    .getAccountInfo(at, { commitment: "confirmed", encoding: "base64" })
    .send();
  return value
    ? {
        lamports: value.lamports,
        owner: value.owner,
        bytes: Buffer.from(value.data[0], "base64").length,
      }
    : null;
}

function describe(account: Awaited<ReturnType<typeof accountOf>>): string {
  if (!account) return "no account";
  const kind =
    account.owner === SYSTEM_PROGRAM && account.bytes === 0
      ? "a plain wallet"
      : account.owner === SYSTEM_PROGRAM &&
          BigInt(account.bytes) === NONCE_BYTES
        ? "a nonce account"
        : `owned by ${account.owner}, ${account.bytes} bytes`;
  return `${kind}, ${account.lamports} lamports`;
}

/** Sends `instructions` paid by `payer`; waits until it is confirmed. */
async function send(payer: KeyPairSigner, instructions: Instruction[]) {
  const latest = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest.value, m),
      (m) => appendTransactionMessageInstructions(instructions, m)
    )
  );
  const signature = getSignatureFromTransaction(signed);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), {
      encoding: "base64",
      preflightCommitment: "confirmed",
    })
    .send();
  for (let look = 0; look < 120; look++) {
    const [status] = (await rpc.getSignatureStatuses([signature]).send()).value;
    if (status && status.confirmationStatus !== "processed") {
      if (status.err) throw new Error(`${signature} failed on-chain`);
      return signature;
    }
    await pause(500);
  }
  throw new Error(`${signature} not confirmed within 60 s`);
}

async function main() {
  const [command, handle, payerHandle, file] = process.argv.slice(2);
  if (!command || !handle || !payerHandle || !file) {
    console.error(USAGE);
    process.exit(2);
  }
  const refusal = generatedMembersOnlyRefusal();
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS_HASH) {
    console.error("Not devnet: stopping.");
    process.exit(2);
  }
  const members = await generatedMembers();
  const find = (name: string) => {
    const found = members.find((each) => each.handle === name);
    if (!found) throw new Error(`${name} isn't a generated member here`);
    return fakeTurnkeyWalletSigner(found.xUserId);
  };
  const wallet = await find(handle);
  const payer = await find(payerHandle);
  console.log(
    `${handle}'s wallet ${wallet.address}: ${describe(await accountOf(wallet.address))}`
  );

  if (command === "make") {
    const before = await accountOf(wallet.address);
    if (!before || before.owner !== SYSTEM_PROGRAM || before.bytes !== 0) {
      console.error("Not a plain wallet: stopping.");
      process.exit(1);
    }
    if (existsSync(file)) {
      console.error(`${file} exists already: stopping.`);
      process.exit(1);
    }
    const seed = new Uint8Array(randomBytes(32));
    const authority = await createKeyPairSignerFromPrivateKeyBytes(seed);
    writeFileSync(file, JSON.stringify([...seed]), { mode: 0o600 });
    const signature = await send(payer, [
      getAllocateInstruction({ newAccount: wallet, space: NONCE_BYTES }),
      getInitializeNonceAccountInstruction({
        nonceAccount: wallet.address,
        nonceAuthority: authority.address,
      }),
    ]);
    console.log(
      `made a nonce account under ${authority.address}: ${signature}; now ${describe(await accountOf(wallet.address))}`
    );
    return;
  }
  if (command === "undo") {
    const seed = new Uint8Array(JSON.parse(readFileSync(file, "utf8")));
    const authority = await createKeyPairSignerFromPrivateKeyBytes(seed);
    const held = await accountOf(wallet.address);
    if (!held || BigInt(held.bytes) !== NONCE_BYTES) {
      console.error("Not a nonce account: stopping.");
      process.exit(1);
    }
    const withdrawn = await send(payer, [
      getWithdrawNonceAccountInstruction({
        nonceAccount: wallet.address,
        recipientAccount: payer.address,
        nonceAuthority: authority,
        withdrawAmount: held.lamports,
      }),
    ]);
    console.log(
      `withdrew ${held.lamports} lamports to ${payerHandle}: ${withdrawn}; now ${describe(await accountOf(wallet.address))}`
    );
    const back = await send(payer, [
      getTransferSolInstruction({
        source: payer,
        destination: wallet.address,
        amount: held.lamports,
      }),
    ]);
    console.log(
      `sent them back: ${back}; now ${describe(await accountOf(wallet.address))}`
    );
    return;
  }
  console.error(USAGE);
  process.exit(2);
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(
      `stopped: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
);
