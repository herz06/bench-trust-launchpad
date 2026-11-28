/**
 * Sets Bench's payer in the global settings: the signer `create_token`
 * requires, so no token can appear any other way. Two steps (step 10): the
 * admin names the payer (`set_bench_payer`), and the payer's own key confirms
 * (`accept_bench_payer`), so only a wallet someone holds a key for can become
 * Bench's payer. The admin can run it again to rotate the payer; the old one
 * stays until the new one confirms. Prints the stored settings afterwards.
 *
 *   bun scripts/set-bench-payer.ts <rpc-url> <admin-keypair.json> <bench_payer-keypair.json>
 *   bun scripts/set-bench-payer.ts <rpc-url> --confirm <bench_payer-keypair.json>
 *
 * The first form makes both steps; the second only confirms a payer the admin
 * has already named (on mainnet the admin is a multisig, which names it
 * itself). The keypair files are read, never printed. Each step's signer pays
 * its fee.
 */
import {
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  fetchMaybeGlobal,
  findGlobalPda,
  getAcceptBenchPayerInstructionAsync,
  getSetBenchPayerInstructionAsync,
} from "../app/generated/bench";
import { PUBLIC_TEST_KEYS } from "../app/lib/chain/public-test-keys";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { readKeypairFileBytes } from "./lib/keypair-file";

const ZERO_ADDRESS = "11111111111111111111111111111111";
const USAGE =
  "usage: bun scripts/set-bench-payer.ts <rpc-url> <admin-keypair.json> <bench_payer-keypair.json>\n" +
  "       bun scripts/set-bench-payer.ts <rpc-url> --confirm <bench_payer-keypair.json>";

const [rpcUrl, adminOrFlag, payerPath] = process.argv.slice(2);
if (!rpcUrl || !adminOrFlag || !payerPath) {
  console.error(USAGE);
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
const confirmOnly = adminOrFlag === "--confirm";

async function signerFrom(path: string): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(readKeypairFileBytes(path));
}

/** Sends `instruction` as a version 1 transaction paid by `signer` and waits for it. */
async function send(
  rpc: Rpc<SolanaRpcApi>,
  signer: KeyPairSigner,
  instruction: Instruction
): Promise<string> {
  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
  // Version 1: both resource limits go in the message config, measured by
  // simulation (on v1 an unset limit is zero, not a default).
  const message = await estimateAndSetResourceLimitsFactory(
    estimateResourceLimitsFactory({ rpc })
  )(
    pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstruction(instruction, m),
      (m) => fillTransactionMessageProvisoryResourceLimits(m)
    )
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(transaction);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(transaction), {
      encoding: "base64",
    })
    .send();
  for (let attempt = 0; attempt < 60; attempt++) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err) {
      throw new Error(`transaction failed: ${JSON.stringify(status.err)}`);
    }
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      return signature;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`transaction ${signature} not confirmed`);
}

const rpc = createSolanaRpc(rpcUrl);
const payer = await signerFrom(payerPath);
const [global] = await findGlobalPda();
const before = await fetchMaybeGlobal(rpc, global);
if (!before.exists) {
  throw new Error("no global settings yet: run scripts/init-global.ts first");
}
// Never a key whose secret is public, nor the approval key (the second
// review's H-26).
if (PUBLIC_TEST_KEYS.has(payer.address)) {
  console.error(
    `Bench's payer must not be ${PUBLIC_TEST_KEYS.get(payer.address)}: its secret is public`
  );
  process.exit(1);
}
if (before.data.approvalSigner === payer.address) {
  console.error(
    "Bench's payer must not be the approval key: the two are kept apart"
  );
  process.exit(1);
}

let named: string | null = null;
if (!confirmOnly) {
  const admin = await signerFrom(adminOrFlag);
  if (before.data.admin !== admin.address) {
    throw new Error("the keypair isn't the global settings' admin");
  }
  named = await send(
    rpc,
    admin,
    await getSetBenchPayerInstructionAsync({
      admin,
      benchPayer: payer.address,
    })
  );
}
const pending = await fetchMaybeGlobal(rpc, global);
if (!pending.exists || pending.data.pendingBenchPayer !== payer.address) {
  throw new Error(
    "the admin hasn't named this key as Bench's payer: no confirmation sent"
  );
}
const confirmed = await send(
  rpc,
  payer,
  await getAcceptBenchPayerInstructionAsync({ benchPayer: payer })
);

const after = await fetchMaybeGlobal(rpc, global);
if (!after.exists)
  throw new Error("global settings not found after the transaction");
console.log(
  JSON.stringify(
    {
      action: confirmOnly
        ? "accept_bench_payer"
        : "set_bench_payer, accept_bench_payer",
      named,
      confirmed,
      global,
      admin: after.data.admin,
      benchPayer: after.data.benchPayer,
      previousBenchPayer:
        before.data.benchPayer === ZERO_ADDRESS ? null : before.data.benchPayer,
    },
    null,
    2
  )
);
