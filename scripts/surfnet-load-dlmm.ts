/**
 * Loads what a DLMM Pro launch needs into a local Surfpool surfnet that
 * doesn't fork a cluster: Meteora DLMM Pro (the test fixture, mainnet's
 * build) at its program ID, and a DLMM Pro config whose only pool creator
 * is Bench's program, made the way Meteora will make one: a stand-in for
 * their operator account, then their real `create_dynamic_config`
 * (scripts/lib/surfnet.ts: writeDlmmFixtures). Then the admin can run
 * scripts/set-dlmm-config.ts with that config's address.
 *
 * Opening launches still needs Bench's DAMM v2 config too
 * (scripts/surfnet-load-damm.ts). Start the surfnet with mainnet's limit on
 * nested calls (`--disable-feature
 * 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj`). The cheatcodes it uses
 * don't exist on devnet or mainnet.
 *
 *   bun scripts/surfnet-load-dlmm.ts <rpc-url> <upgrade-authority-address> [bench-program]
 */
import { address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../app/generated/bench";
import { DLMM_PRO_PROGRAM, writeDlmmFixtures } from "./lib/surfnet";

const [rpcUrl, authorityArg, programArg] = process.argv.slice(2);
if (!rpcUrl || !authorityArg) {
  console.error(
    "usage: bun scripts/surfnet-load-dlmm.ts <rpc-url> <upgrade-authority-address> [bench-program]"
  );
  process.exit(1);
}

const loaded = await writeDlmmFixtures(
  rpcUrl,
  address(authorityArg),
  programArg ? address(programArg) : BENCH_PROGRAM_ADDRESS
);
console.log(
  JSON.stringify(
    {
      dlmmProgram: DLMM_PRO_PROGRAM,
      dlmmProgramLoaded: loaded.program,
      dlmmConfig: loaded.config,
      dlmmConfigCreated: loaded.configCreated,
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
