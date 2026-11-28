/**
 * Loads a program into a local Surfpool surfnet at its program ID, upgradeable, with the given
 * upgrade authority: the surfnet's `surfnet_writeProgram` cheatcode, the local equivalent of
 * `solana-test-validator --upgradeable-program`. Needs no program keypair. Only for a fresh local
 * surfnet: the cheatcode doesn't exist on devnet or mainnet.
 *
 * The program ID defaults to Bench's. Token creation also needs Metaplex Token Metadata, which an
 * offline surfnet doesn't have: load the test fixture (mainnet's build) at Metaplex's ID.
 *
 *   bun scripts/surfnet-load-program.ts <rpc-url> <program.so> <upgrade-authority-address> [program-id]
 *   bun scripts/surfnet-load-program.ts http://127.0.0.1:8899 anchor/target/deploy/bench.so \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
 *   bun scripts/surfnet-load-program.ts http://127.0.0.1:8899 \
 *     anchor/programs/bench/tests/fixtures/mpl_token_metadata.so \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)" \
 *     metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s
 */
import { readFileSync } from "node:fs";
import { address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../app/generated/bench";
import { writeProgram } from "./lib/surfnet";
import { requireSecureRpcUrl } from "./lib/rpc-url";

const [rpcUrl, programPath, authorityArg, programIdArg] = process.argv.slice(2);
if (!rpcUrl || !programPath || !authorityArg) {
  console.error(
    "usage: bun scripts/surfnet-load-program.ts <rpc-url> <program.so> <upgrade-authority-address> [program-id]"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
const authority = address(authorityArg);
const programId = programIdArg ? address(programIdArg) : BENCH_PROGRAM_ADDRESS;
const program = readFileSync(programPath);

await writeProgram(rpcUrl, programId, program, authority);
console.log(
  JSON.stringify(
    {
      program: programId,
      bytes: program.length,
      upgradeAuthority: authority,
    },
    null,
    2
  )
);
