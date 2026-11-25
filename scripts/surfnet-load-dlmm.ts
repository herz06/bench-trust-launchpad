/**
 * Loads what a DLMM Pro launch needs into a local Surfpool surfnet that
 * doesn't fork a cluster: Meteora DLMM Pro (the test fixture, mainnet's
 * build) at its program ID (scripts/lib/surfnet.ts: writeDlmmFixtures).
 * Bench's pools are launch pools, which DLMM Pro creates without a config,
 * so there is none to make. Then the admin can set the DLMM Pro template
 * (scripts/set-dlmm-template.ts) and send new launches there
 * (scripts/set-launch-amm.ts).
 *
 * Until the program's next release, opening launches needs one more
 * setting of the old program's, which the end-to-end tests' world writes
 * (tests/dlmm-e2e/helpers.ts). Start the surfnet with mainnet's limit on
 * nested calls (`--disable-feature
 * 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj`). The cheatcodes it uses
 * don't exist on devnet or mainnet.
 *
 *   bun scripts/surfnet-load-dlmm.ts <rpc-url> <upgrade-authority-address>
 */
import { address } from "@solana/kit";
import { DLMM_PRO_PROGRAM, writeDlmmFixtures } from "./lib/surfnet";

const [rpcUrl, authorityArg] = process.argv.slice(2);
if (!rpcUrl || !authorityArg) {
  console.error(
    "usage: bun scripts/surfnet-load-dlmm.ts <rpc-url> <upgrade-authority-address>"
  );
  process.exit(1);
}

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
