/**
 * Sets Bench's payer in the global settings (`set_bench_payer`, signed by the
 * admin): the signer `create_token` requires, so no token can appear any other
 * way. The admin can run it again to rotate the payer. Prints the stored
 * settings afterwards.
 *
 *   bun scripts/set-bench-payer.ts <rpc-url> <admin-keypair.json> <bench_payer address>
 *   bun scripts/set-bench-payer.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json <address>
 *
 * The keypair file is the admin's (the upgrade authority that ran
 * init-global.ts); it is read, never printed. The admin pays the fee.
 */
import { readFileSync } from "node:fs";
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
  isAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import {
  fetchMaybeGlobal,
  findGlobalPda,
  getSetBenchPayerInstructionAsync,
} from "../app/generated/bench";

const ZERO_ADDRESS = "11111111111111111111111111111111";

const [rpcUrl, keypairPath, benchPayer] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !benchPayer) {
  console.error(
    "usage: bun scripts/set-bench-payer.ts <rpc-url> <admin-keypair.json> <bench_payer address>"
  );
  process.exit(1);
}
if (!isAddress(benchPayer) || benchPayer === ZERO_ADDRESS) {
  console.error("bench_payer must be a Solana address, not the all-zero key");
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await createKeyPairSignerFromBytes(
  new Uint8Array(JSON.parse(readFileSync(keypairPath, "utf8")) as number[])
);
const [global] = await findGlobalPda();
const before = await fetchMaybeGlobal(rpc, global);
if (!before.exists) {
  throw new Error("no global settings yet: run scripts/init-global.ts first");
}
if (before.data.admin !== admin.address) {
  throw new Error("the keypair isn't the global settings' admin");
}

const instruction = await getSetBenchPayerInstructionAsync({
  admin,
  benchPayer,
});
const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
// Version 1: both resource limits go in the message config, measured by
// simulation (on v1 an unset limit is zero, not a default).
const message = await estimateAndSetResourceLimitsFactory(
  estimateResourceLimitsFactory({ rpc })
)(
  pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(admin, m),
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

let confirmed = false;
for (let attempt = 0; attempt < 60 && !confirmed; attempt++) {
  const {
    value: [status],
  } = await rpc.getSignatureStatuses([signature]).send();
  if (status?.err) {
    throw new Error(`transaction failed: ${JSON.stringify(status.err)}`);
  }
  confirmed =
    status?.confirmationStatus === "confirmed" ||
    status?.confirmationStatus === "finalized";
  if (!confirmed) await new Promise((resolve) => setTimeout(resolve, 1000));
}
if (!confirmed) throw new Error(`transaction ${signature} not confirmed`);

const after = await fetchMaybeGlobal(rpc, global);
if (!after.exists)
  throw new Error("global settings not found after the transaction");
console.log(
  JSON.stringify(
    {
      action: "set_bench_payer",
      signature,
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
