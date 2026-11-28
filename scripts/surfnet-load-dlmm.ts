/**
 * Loads what a DLMM Pro launch needs into a local Surfpool surfnet that
 * doesn't fork a cluster: Meteora DLMM Pro (the test fixture, mainnet's
 * build) at its program ID (scripts/lib/surfnet.ts: writeDlmmFixtures).
 * Bench's pools are launch pools, which DLMM Pro creates without a config,
 * so there is none to make. Then the admin can set the template
 * (scripts/set-dlmm-template.ts) and open launches
 * (scripts/open-launches.ts). Start the surfnet with mainnet's limit on
 * nested calls (`--disable-feature
 * 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj`). The cheatcodes it uses
 * don't exist on devnet or mainnet.
 *
 *   bun scripts/surfnet-load-dlmm.ts <rpc-url> <upgrade-authority-address>
 */
import { address } from "@solana/kit";
import { DLMM_PRO_PROGRAM, writeDlmmFixtures } from "./lib/surfnet";
import { requireSecureRpcUrl } from "./lib/rpc-url";

const [rpcUrl, authorityArg] = process.argv.slice(2);
if (!rpcUrl || !authorityArg) {
  console.error(
    "usage: bun scripts/surfnet-load-dlmm.ts <rpc-url> <upgrade-authority-address>"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const loaded = await writeDlmmFixtures(rpcUrl, address(authorityArg));
console.log(
  JSON.stringify(
    {
      dlmmProgram: DLMM_PRO_PROGRAM,
      dlmmProgramLoaded: loaded.program,
      memoProgramPresent: loaded.memo,
    },
    null,
    2
  )
);
if (!loaded.memo) {
  console.error(
    "SPL Memo isn't on this surfnet: DLMM Pro's instructions as Bench sends them name it"
  );
  process.exit(2);
}
