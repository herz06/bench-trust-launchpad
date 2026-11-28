/**
 * Creates Bench's global settings on a cluster (`initialize_global`, signed by the program's
 * upgrade authority), or, if they exist, changes their passkey origin (`set_passkey_origin`,
 * signed by the admin). Prints the stored settings afterwards.
 *
 *   bun scripts/init-global.ts <rpc-url> <keypair.json> <origin>
 *   bun scripts/init-global.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json http://localhost:3002
 *
 * The keypair file is the upgrade authority's (first run) or the admin's; it is read, never printed.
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
} from "@solana/kit";
import {
  fetchMaybeGlobal,
  findGlobalPda,
  getInitializeGlobalInstructionAsync,
  getSetPasskeyOriginInstruction,
} from "../app/generated/bench";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { readKeypairFileBytes } from "./lib/keypair-file";

const [rpcUrl, keypairPath, origin] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !origin) {
  console.error(
    "usage: bun scripts/init-global.ts <rpc-url> <keypair.json> <origin>"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const rpc = createSolanaRpc(rpcUrl);
const signer = await createKeyPairSignerFromBytes(
  readKeypairFileBytes(keypairPath)
);
const [global] = await findGlobalPda();
const passkeyOrigin = new TextEncoder().encode(origin);
const existing = await fetchMaybeGlobal(rpc, global);
const instruction = existing.exists
  ? getSetPasskeyOriginInstruction({ admin: signer, global, passkeyOrigin })
  : await getInitializeGlobalInstructionAsync({
      authority: signer,
      passkeyOrigin,
    });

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
      action: existing.exists ? "set_passkey_origin" : "initialize_global",
      signature,
      global,
      admin: after.data.admin,
      passkeyOrigin: new TextDecoder().decode(
        after.data.passkeyOrigin.slice(0, after.data.passkeyOriginLen)
      ),
    },
    null,
    2
  )
);
