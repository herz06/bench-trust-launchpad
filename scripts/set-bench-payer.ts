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
 *   bun scripts/set-bench-payer.ts <rpc-url> --squads <vault address> <bench_payer address>
 *
 * The first form makes both steps; the second only confirms a payer the admin
 * has already named. The keypair files are read, never printed. Each step's
 * signer pays its fee.
 *
 * The third form is for an admin that is a multisig's vault (on mainnet): it
 * only names the payer, by its address and not its keypair file. The script
 * makes the same checks with the vault in the admin's place, reads no key
 * file and sends nothing: it simulates the instruction and prints it as a
 * transaction for the Squads app (scripts/lib/squads-export.ts). Once the
 * multisig has sent it, the payer confirms with the second form, which stays
 * as it is: only the payer's own key can sign `accept_bench_payer`.
 */
import {
  createNoopSigner,
  createSolanaRpc,
  isAddress,
  type Address,
} from "@solana/kit";
import {
  fetchMaybeGlobal,
  findGlobalPda,
  getAcceptBenchPayerInstructionAsync,
  getSetBenchPayerInstructionAsync,
} from "../app/generated/bench";
import { PUBLIC_TEST_KEYS } from "../app/lib/chain/public-test-keys";
import { loadKeypair, sendAdminInstruction } from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import {
  printForSquads,
  requireAdminArgument,
  SQUADS_FLAG,
} from "./lib/squads-export";

const ZERO_ADDRESS = "11111111111111111111111111111111";
const USAGE =
  "usage: bun scripts/set-bench-payer.ts <rpc-url> <admin-keypair.json> <bench_payer-keypair.json>\n" +
  "       bun scripts/set-bench-payer.ts <rpc-url> --confirm <bench_payer-keypair.json>\n" +
  "       bun scripts/set-bench-payer.ts <rpc-url> --squads <vault address> <bench_payer address>";

const args = process.argv.slice(2);
const [rpcUrl, adminOrFlag, payerPath] = args;
const confirmOnly = adminOrFlag === "--confirm";
// With --squads a vault stands in the admin's place, and the payer is given
// by its address. Not after --confirm: that step is the payer's own.
const who = confirmOnly ? null : requireAdminArgument(args.slice(1));
const squads = who?.mode === "squads" ? who : null;
const payerGiven = squads ? squads.rest[0] : payerPath;
if (!rpcUrl || !adminOrFlag || !payerGiven) {
  console.error(USAGE);
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
if (confirmOnly && payerGiven === SQUADS_FLAG) {
  console.error(
    "only the payer's own key can confirm (accept_bench_payer): --confirm takes its keypair file, and a multisig has no part in it"
  );
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const [global] = await findGlobalPda();

/**
 * The settings before anything is sent or printed. Ends the script for a
 * payer that may never be named: a key whose secret is public, or the
 * approval key (the second review's H-26).
 */
async function settingsFor(payer: Address) {
  const before = await fetchMaybeGlobal(rpc, global);
  if (!before.exists) {
    throw new Error("no global settings yet: run scripts/init-global.ts first");
  }
  if (PUBLIC_TEST_KEYS.has(payer)) {
    console.error(
      `Bench's payer must not be ${PUBLIC_TEST_KEYS.get(payer)}: its secret is public`
    );
    process.exit(1);
  }
  if (before.data.approvalSigner === payer) {
    console.error(
      "Bench's payer must not be the approval key: the two are kept apart"
    );
    process.exit(1);
  }
  return before;
}

if (squads) {
  if (!isAddress(payerGiven) || payerGiven === ZERO_ADDRESS) {
    console.error(
      "with --squads Bench's payer is given by its address (not its keypair file), and not the all-zero key"
    );
    process.exit(1);
  }
  const before = await settingsFor(payerGiven);
  if (before.data.admin !== squads.vault) {
    throw new Error("the vault isn't the global settings' admin");
  }
  await printForSquads(rpc, {
    action: "set_bench_payer",
    vault: squads.vault,
    instructions: [
      await getSetBenchPayerInstructionAsync({
        admin: createNoopSigner(squads.vault),
        benchPayer: payerGiven,
      }),
    ],
  });
} else {
  const payer = await loadKeypair(payerGiven);
  const before = await settingsFor(payer.address);

  let named: string | null = null;
  if (!confirmOnly) {
    const admin = await loadKeypair(adminOrFlag);
    if (before.data.admin !== admin.address) {
      throw new Error("the keypair isn't the global settings' admin");
    }
    named = await sendAdminInstruction(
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
  const confirmed = await sendAdminInstruction(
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
          before.data.benchPayer === ZERO_ADDRESS
            ? null
            : before.data.benchPayer,
      },
      null,
      2
    )
  );
}
