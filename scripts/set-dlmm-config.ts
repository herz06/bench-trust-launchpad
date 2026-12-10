/**
 * Names Bench's config on DLMM Pro in Bench's DLMM Pro settings
 * (`set_dlmm_config`, signed by the admin): the dynamic config every
 * token's pool is created through from then on (docs/dlmm-pro.md, section
 * 2, item 1). Meteora created it for Bench:
 * DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2, number 3031 of the
 * program's PDA `["dlmm_pool_creator"]`, at the same address on mainnet and
 * devnet; on a local surfnet scripts/surfnet-load-dlmm.ts creates it the way
 * Meteora did. It must be DLMM Pro's account, a dynamic config whose only
 * pool creator authority is that PDA, with no permission and no partner
 * share: the script makes the program's check before it sends or prints
 * anything (app/lib/dlmm/bench-settings.ts: dlmmConfigProblem), and the
 * program makes it again (`InvalidDlmmConfig`). The template is set first
 * (scripts/set-dlmm-template.ts): the config goes into the template's
 * account. Until a config is named, the program refuses every launch's
 * first step (`DlmmConfigNotSet`) and the launcher waits. The admin can run
 * it again, also after the template's freeze: a pool that exists keeps the
 * config it was created through.
 *
 *   bun scripts/set-dlmm-config.ts <rpc-url> <admin-keypair.json> <config address>
 *   bun scripts/set-dlmm-config.ts <rpc-url> --squads <vault address> <config address>
 *
 * The keypair file is the admin's; it is read, never printed. The admin
 * pays the fee. Where the settings name that config already, nothing is
 * sent or printed for the multisig.
 *
 * With `--squads` the admin is a multisig's vault. The script makes the
 * same checks with the vault in the admin's place, reads no key file and
 * sends nothing: it simulates the instruction and prints it as a
 * transaction for the Squads app (scripts/lib/squads-export.ts). Nothing is
 * stored until the multisig has sent it:
 * `scripts/checks/settings.ts --config <config address>` reads it back.
 */
import { createSolanaRpc, getBase64Encoder, isAddress } from "@solana/kit";
import { getSetDlmmConfigInstructionAsync } from "../app/generated/bench";
import { findDlmmPoolCreatorAddress } from "../app/lib/dlmm/bench-addresses";
import {
  dlmmConfigOf,
  dlmmConfigProblem,
} from "../app/lib/dlmm/bench-settings";
import {
  dlmmSettingsOutput,
  launchSettings,
  loadAdmin,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { printForSquads, requireAdminArgument } from "./lib/squads-export";

const USAGE =
  "usage: bun scripts/set-dlmm-config.ts <rpc-url> <admin-keypair.json> <config address>\n" +
  "       bun scripts/set-dlmm-config.ts <rpc-url> --squads <vault address> <config address>";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
const config = who?.rest[0];
if (!rpcUrl || !who || !config || who.rest.length !== 1) {
  console.error(USAGE);
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
if (!isAddress(config)) {
  console.error("the config must be a Solana address");
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
await readGlobalAsAdmin(rpc, admin.signer.address, admin.label);
const before = await readDlmmSettings(rpc);
if (!before)
  throw new Error(
    "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
  );

// The program's own check, in words, before anything is sent or printed.
const { value: account } = await rpc
  .getAccountInfo(config, { encoding: "base64" })
  .send();
const poolCreator = await findDlmmPoolCreatorAddress();
const problem = dlmmConfigProblem(
  account
    ? {
        owner: account.owner,
        data: new Uint8Array(getBase64Encoder().encode(account.data[0])),
      }
    : null,
  poolCreator
);
if (problem)
  throw new Error(
    `${config} isn't a config Bench's pools can be created through: ${problem}`
  );

const previous = dlmmConfigOf(before);
if (previous === config) {
  console.log(
    JSON.stringify(
      {
        action: "set_dlmm_config",
        config,
        unchanged:
          "Bench's DLMM Pro settings name this config already: nothing to send",
      },
      null,
      2
    )
  );
  process.exit(0);
}

const instruction = await getSetDlmmConfigInstructionAsync({
  admin: admin.signer,
  dlmmConfig: config,
});

if (admin.mode === "squads") {
  await printForSquads(rpc, {
    action: "set_dlmm_config",
    vault: admin.vault,
    instructions: [instruction],
  });
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);

  const stored = await readDlmmSettings(rpc);
  if (dlmmConfigOf(stored) !== config)
    throw new Error(
      `the settings name ${dlmmConfigOf(stored) ?? "no config"} after the transaction, not ${config}`
    );
  console.log(
    JSON.stringify(
      {
        action: "set_dlmm_config",
        signature,
        poolCreator,
        previousConfig: previous ?? "not set",
        ...launchSettings(await readGlobal(rpc)),
        dlmm: dlmmSettingsOutput(stored),
      },
      null,
      2
    )
  );
}
