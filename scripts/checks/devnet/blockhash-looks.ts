/**
 * Runnable check D4 of the second security review (2026-11-27; the plan's
 * group E; for H-17: "expired" decided from lagging looks).
 *
 * Part A reads only: after `getLatestBlockhash`, every 250 ms for 10 s, it
 * asks `isBlockhashValid` at "confirmed" and records each answer's context
 * slot. A slot lower than an earlier answer's means the requests reached a
 * node that lags, which is what can make a relay call a blockhash run out
 * while a transaction on it can still land.
 * Part B, with `--send <keypair file>`: one memo transaction from that key,
 * sent once with no retries by the RPC, then followed for 60 s: whether and
 * when it lands. It costs the key 5,000 lamports on devnet.
 *
 *   node … scripts/checks/devnet/blockhash-looks.ts [--send <keypair file>]
 *
 * The RPC comes from SOLANA_RPC_URL (devnet's, in .env.local) and is never
 * printed, nor is the key. The stub RPC that lags on purpose is a unit test
 * of the relays (H-17's tests), not this script.
 */
import { readFileSync } from "node:fs";
import {
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const url = process.env.SOLANA_RPC_URL;
if (!url) {
  console.error("SOLANA_RPC_URL isn't set.");
  process.exit(2);
}
const rpc = createSolanaRpc(url);
const args = process.argv.slice(2);
const sendAt = args.indexOf("--send");
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function partA() {
  const latest = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const start = Date.now();
  let highest = latest.context.slot;
  let answers = 0;
  let behind = 0;
  let worst = 0n;
  let invalid = 0;
  while (Date.now() - start < 10_000) {
    const answer = await rpc
      .isBlockhashValid(latest.value.blockhash, { commitment: "confirmed" })
      .send();
    answers += 1;
    if (!answer.value) invalid += 1;
    if (answer.context.slot < highest) {
      behind += 1;
      if (highest - answer.context.slot > worst)
        worst = highest - answer.context.slot;
    } else highest = answer.context.slot;
    await pause(250);
  }
  console.log(
    `A: ${answers} looks in 10 s from slot ${latest.context.slot}: ${behind} answered from a slot below an earlier answer's (by up to ${worst} slots); ${invalid} called the fresh blockhash invalid`
  );
}

async function partB(file: string) {
  const bytes = new Uint8Array(
    JSON.parse(readFileSync(file, "utf8")) as number[]
  );
  const payer = await createKeyPairSignerFromBytes(bytes);
  const latest = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest.value, m),
    (m) =>
      appendTransactionMessageInstruction(
        {
          programAddress: MEMO_PROGRAM,
          data: new TextEncoder().encode(
            `bench D4 ${new Date().toISOString()}`
          ),
        },
        m
      )
  );
  const signed = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(signed);
  const sentAt = Date.now();
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), {
      encoding: "base64",
      maxRetries: 0n,
      preflightCommitment: "confirmed",
    })
    .send();
  while (Date.now() - sentAt < 60_000) {
    const status = await rpc.getSignatureStatuses([signature]).send();
    const value = status.value[0];
    if (value && value.confirmationStatus !== "processed") {
      console.log(
        `B: sent once, no retries: ${value.err ? "failed" : "landed"} (${value.confirmationStatus}) ${((Date.now() - sentAt) / 1000).toFixed(1)} s after the send, in slot ${value.slot}`
      );
      return;
    }
    await pause(500);
  }
  console.log("B: sent once, no retries: not landed within 60 s");
}

async function main() {
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS_HASH) {
    console.error("Not devnet: stopping.");
    process.exit(2);
  }
  await partA();
  if (sendAt >= 0) await partB(args[sendAt + 1]);
}

main().catch((error: unknown) => {
  console.error(`stopped: ${error instanceof Error ? error.name : "error"}`);
  process.exit(1);
});
