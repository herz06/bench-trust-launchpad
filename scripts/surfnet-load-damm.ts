/**
 * Loads what a launch needs into a local Surfpool surfnet that doesn't fork a
 * cluster: Meteora DAMM v2 (the test fixture, mainnet's build) at its program
 * ID, and Bench's devnet DAMM v2 config account at its devnet address
 * (anchor/programs/bench/tests/fixtures/README.md). Then the admin can run
 * scripts/set-damm-config.ts with that config's address.
 *
 * A surfnet that forks devnet has both already. The cheatcodes it uses don't
 * exist on devnet or mainnet.
 *
 *   bun scripts/surfnet-load-damm.ts <rpc-url> <upgrade-authority-address>
 *   bun scripts/surfnet-load-damm.ts http://127.0.0.1:8899 \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
 */
import { address } from "@solana/kit";
import {
  BENCH_DEVNET_DAMM_CONFIG,
  DAMM_V2_PROGRAM,
  writeDammFixtures,
} from "./lib/surfnet";

const [rpcUrl, authorityArg] = process.argv.slice(2);
if (!rpcUrl || !authorityArg) {
  console.error(
    "usage: bun scripts/surfnet-load-damm.ts <rpc-url> <upgrade-authority-address>"
  );
  process.exit(1);
}

const loaded = await writeDammFixtures(rpcUrl, address(authorityArg));
console.log(
  JSON.stringify(
    {
      dammProgram: DAMM_V2_PROGRAM,
      dammProgramLoaded: loaded.program,
      dammConfig: BENCH_DEVNET_DAMM_CONFIG,
      dammConfigLoaded: loaded.config,
    },
    null,
    2
  )
);
