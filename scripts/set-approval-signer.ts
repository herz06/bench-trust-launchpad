/**
 * Sets Bench's approval key in the global settings (`set_approval_signer`,
 * signed by the admin): the key whose Ed25519 approval every trusted-sale
 * deposit needs (docs/creator-withdrawal-model.md, Connections). The admin can
 * run it again to rotate the key. Prints the stored settings afterwards.
 *
 *   bun scripts/set-approval-signer.ts <rpc-url> <admin-keypair.json> <approval key address>
 *   bun scripts/set-approval-signer.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-approval-keypair.json)"
 *   bun scripts/set-approval-signer.ts <rpc-url> --squads <vault address> <approval key address>
 *
 * The keypair file is the admin's (the upgrade authority that ran
 * init-global.ts); it is read, never printed. The admin pays the fee. Only the
 * approval key's address goes on-chain: its private key stays with the
 * backend (APPROVAL_SIGNER_KEYPAIR_PATH on local and devnet; a key-management
 * service in production).
 *
 * With `--squads` the admin is a multisig's vault. The script makes the same
 * checks with the vault in the admin's place, reads no key file and sends
 * nothing: it simulates the instruction and prints it as a transaction for
 * the Squads app (scripts/lib/squads-export.ts). Afterwards
 * scripts/checks/settings.ts reads the key back.
 */
import { createSolanaRpc, isAddress } from "@solana/kit";
import {
  fetchMaybeGlobal,
  findGlobalPda,
  getSetApprovalSignerInstructionAsync,
} from "../app/generated/bench";
import { PUBLIC_TEST_KEYS } from "../app/lib/chain/public-test-keys";
import { loadAdmin, sendAdminInstruction } from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { printForSquads, requireAdminArgument } from "./lib/squads-export";

const ZERO_ADDRESS = "11111111111111111111111111111111";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
const approvalSigner = who?.rest[0];
if (!rpcUrl || !who || !approvalSigner) {
  console.error(
    "usage: bun scripts/set-approval-signer.ts <rpc-url> <admin-keypair.json> <approval key address>\n" +
      "       bun scripts/set-approval-signer.ts <rpc-url> --squads <vault address> <approval key address>"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
if (!isAddress(approvalSigner) || approvalSigner === ZERO_ADDRESS) {
  console.error(
    "the approval key must be a Solana address, not the all-zero key"
  );
  process.exit(1);
}
// Never a key whose secret is public (the second review's H-26).
if (PUBLIC_TEST_KEYS.has(approvalSigner)) {
  console.error(
    `the approval key must not be ${PUBLIC_TEST_KEYS.get(approvalSigner)}: its secret is public`
  );
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
const [global] = await findGlobalPda();
const before = await fetchMaybeGlobal(rpc, global);
if (!before.exists) {
  throw new Error("no global settings yet: run scripts/init-global.ts first");
}
if (before.data.admin !== admin.signer.address) {
  throw new Error(`${admin.label} isn't the global settings' admin`);
}
// Two keys, never one: the approval key isn't Bench's payer (H-26).
if (before.data.benchPayer === approvalSigner) {
  console.error(
    "the approval key must not be Bench's payer: the two are kept apart"
  );
  process.exit(1);
}

const instruction = await getSetApprovalSignerInstructionAsync({
  admin: admin.signer,
  approvalSigner,
});

if (admin.mode === "squads") {
  await printForSquads(rpc, {
    action: "set_approval_signer",
    vault: admin.vault,
    instructions: [instruction],
  });
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);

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
}
