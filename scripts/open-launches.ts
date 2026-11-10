/**
 * Opens launches (`open_launches`, signed by the admin): from then on every
 * owner can close their trusted sale, and each close is followed by a launch
 * (docs/creator-withdrawal-model.md, Closing the trusted sale, rule 6).
 *
 * THIS CAN'T BE UNDONE. No instruction turns the switch off again, on any
 * cluster, so the script refuses to run without `--irreversible`. It needs
 * the DAMM v2 config (set-damm-config.ts), the template (set-template.ts) and
 * the treasury (set-treasury.ts): setting the treasury creates the account
 * Bench's half of the fees collects in, which must exist before a token can
 * go live.
 *
 *   bun scripts/open-launches.ts <rpc-url> <admin-keypair.json> --irreversible
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 */
import { createSolanaRpc } from "@solana/kit";
import { getOpenLaunchesInstructionAsync } from "../app/generated/bench";
import {
  launchSettings,
  loadKeypair,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
  ZERO_ADDRESS,
} from "./lib/admin-transaction";

const [rpcUrl, keypairPath, flag] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || flag !== "--irreversible") {
  console.error(
    "usage: bun scripts/open-launches.ts <rpc-url> <admin-keypair.json> --irreversible\n" +
      "Opening launches can't be undone: pass --irreversible to confirm."
  );
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);
if (before.data.launchesOpen) throw new Error("launches are already open");
if (before.data.dammConfig === ZERO_ADDRESS)
  throw new Error(
    "the DAMM v2 config isn't set: run scripts/set-damm-config.ts first"
  );
if (before.data.startingMarketCap === 0n)
  throw new Error("the template isn't set: run scripts/set-template.ts first");
if (before.data.treasury === ZERO_ADDRESS)
  throw new Error("the treasury isn't set: run scripts/set-treasury.ts first");

const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getOpenLaunchesInstructionAsync({ admin })
);
console.log(
  JSON.stringify(
    {
      action: "open_launches",
      signature,
      global: before.address,
      ...launchSettings(await readGlobal(rpc)),
    },
    null,
    2
  )
);
