/**
 * Sets Bench's DLMM Pro config (`set_dlmm_config`, signed by the admin): the
 * config every DLMM Pro launch creates its pool through (docs/dlmm-pro.md,
 * section 2, item 1). It must be DLMM Pro's account, a dynamic config, and
 * name this program's PDA `["dlmm_pool_creator"]` as the only address that
 * may create pools through it. Meteora creates it on request; on a local
 * surfnet scripts/surfnet-load-dlmm.ts makes one the way they do. The
 * script makes the program's checks before sending, and the program makes
 * them again.
 *
 *   bun scripts/set-dlmm-config.ts <rpc-url> <admin-keypair.json> <config address>
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee (and the rent of the DLMM Pro settings account, the first time).
 * Prints the launch settings afterwards.
 */
import {
  createSolanaRpc,
  getBase64Encoder,
  isAddress,
  type Address,
} from "@solana/kit";
import {
  findDlmmPoolCreatorPda,
  getSetDlmmConfigInstructionAsync,
} from "../app/generated/bench";
import { dlmmConfigProblem } from "../app/lib/dlmm/bench-settings";
import {
  dlmmSettingsOutput,
  launchSettings,
  loadKeypair,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";

const [rpcUrl, keypairPath, config] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !config) {
  console.error(
    "usage: bun scripts/set-dlmm-config.ts <rpc-url> <admin-keypair.json> <config address>"
  );
  process.exit(1);
}
if (!isAddress(config)) {
  console.error("the config must be a Solana address");
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);

// The program's own checks, for a clear message up front.
const { value: account } = await rpc
  .getAccountInfo(config, { encoding: "base64" })
  .send();
const [poolCreator] = await findDlmmPoolCreatorPda();
const problem = dlmmConfigProblem(
  account
    ? {
        owner: account.owner as Address,
        data: new Uint8Array(getBase64Encoder().encode(account.data[0])),
      }
    : null,
  poolCreator
);
if (problem) throw new Error(`${problem} (${poolCreator})`);

const previous = await readDlmmSettings(rpc);
const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getSetDlmmConfigInstructionAsync({ admin, dlmmConfig: config })
);
const after = await readGlobal(rpc);
console.log(
  JSON.stringify(
    {
      action: "set_dlmm_config",
      signature,
      global: before.address,
      poolCreator,
      previousDlmmConfig: dlmmSettingsOutput(previous, after).config,
      ...launchSettings(after),
      dlmm: dlmmSettingsOutput(await readDlmmSettings(rpc), after),
    },
    null,
    2
  )
);
