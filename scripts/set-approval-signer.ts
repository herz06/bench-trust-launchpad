/**
 * Sets Bench's approval key in the global settings (`set_approval_signer`,
 * signed by the admin): the key whose Ed25519 approval every trusted-sale
 * deposit needs (docs/creator-withdrawal-model.md, Connections). The admin can
 * run it again to rotate the key. Prints the stored settings afterwards.
 *
 *   bun scripts/set-approval-signer.ts <rpc-url> <admin-keypair.json> <approval key address>
 *   bun scripts/set-approval-signer.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-approval-keypair.json)"
 *
 * The keypair file is the admin's (the upgrade authority that ran
 * init-global.ts); it is read, never printed. The admin pays the fee. Only the
 * approval key's address goes on-chain: its private key stays with the
 * backend (APPROVAL_SIGNER_KEYPAIR_PATH on local and devnet; a key-management
 * service in production).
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
  getSetApprovalSignerInstructionAsync,
} from "../app/generated/bench";

const ZERO_ADDRESS = "11111111111111111111111111111111";

const [rpcUrl, keypairPath, approvalSigner] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !approvalSigner) {
  console.error(
    "usage: bun scripts/set-approval-signer.ts <rpc-url> <admin-keypair.json> <approval key address>"
  );
  process.exit(1);
}
if (!isAddress(approvalSigner) || approvalSigner === ZERO_ADDRESS) {
  console.error(
    "the approval key must be a Solana address, not the all-zero key"
  );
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

const instruction = await getSetApprovalSignerInstructionAsync({
  admin,
  approvalSigner,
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
      action: "set_approval_signer",
      signature,
      global,
      admin: after.data.admin,
      approvalSigner: after.data.approvalSigner,
      previousApprovalSigner:
        before.data.approvalSigner === ZERO_ADDRESS
          ? null
          : before.data.approvalSigner,
    },
    null,
    2
  )
);
