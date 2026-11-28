/**
 * Hands Bench's admin over to another key, in two steps (step 10, part 6;
 * docs/creator-withdrawal-model.md, Access guarantees): the admin names the
 * new admin (`set_admin`), and the new admin's own key confirms
 * (`accept_admin`). Until then the old admin stays, so a mistyped address
 * can't lock the settings. Prints the stored settings afterwards.
 *
 *   bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> <new-admin-keypair.json>
 *   bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> --name <new admin address>
 *   bun scripts/set-admin.ts <rpc-url> --confirm <new-admin-keypair.json>
 *
 * The first form makes both steps. The second only names the new admin: a
 * multisig confirms through its own program, not with a keypair file. The
 * third only confirms a key the admin has already named. Naming the current
 * admin again withdraws a proposal. Keypair files are read, never printed;
 * each step's signer pays its fee.
 */
import { createSolanaRpc, isAddress, type Address } from "@solana/kit";
import {
  findGlobalPda,
  getAcceptAdminInstructionAsync,
  getSetAdminInstructionAsync,
} from "../app/generated/bench";
import {
  loadKeypair,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";

const USAGE =
  "usage: bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> <new-admin-keypair.json>\n" +
  "       bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> --name <new admin address>\n" +
  "       bun scripts/set-admin.ts <rpc-url> --confirm <new-admin-keypair.json>";

const [rpcUrl, first, second, third] = process.argv.slice(2);
if (!rpcUrl || !first || !second) {
  console.error(USAGE);
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
const confirmOnly = first === "--confirm";
const nameOnly = second === "--name";
if (nameOnly && (!third || !isAddress(third))) {
  console.error(USAGE);
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const before = await readGlobal(rpc);

// The new admin's key, where it is a keypair file (not with --name).
const newAdminSigner = nameOnly ? null : await loadKeypair(second);
const newAdmin: Address = newAdminSigner
  ? newAdminSigner.address
  : (third as Address);

let named: string | null = null;
if (!confirmOnly) {
  const admin = await loadKeypair(first);
  await readGlobalAsAdmin(rpc, admin.address);
  named = await sendAdminInstruction(
    rpc,
    admin,
    await getSetAdminInstructionAsync({ admin, newAdmin })
  );
}

let confirmed: string | null = null;
if (newAdminSigner) {
  const pending = await readGlobal(rpc);
  if (pending.pendingAdmin !== newAdmin) {
    throw new Error(
      "the admin hasn't named this key as the new admin: no confirmation sent"
    );
  }
  confirmed = await sendAdminInstruction(
    rpc,
    newAdminSigner,
    await getAcceptAdminInstructionAsync({ newAdmin: newAdminSigner })
  );
}

const after = await readGlobal(rpc);
const [global] = await findGlobalPda();
console.log(
  JSON.stringify(
    {
      action: [named && "set_admin", confirmed && "accept_admin"]
        .filter(Boolean)
        .join(", "),
      named,
      confirmed,
      global,
      admin: after.admin,
      pendingAdmin: after.pendingAdmin,
      previousAdmin: before.admin,
    },
    null,
    2
  )
);
