/**
 * Loads Bench's program into a local Surfpool surfnet at its program ID, upgradeable, with the
 * given upgrade authority: the surfnet's `surfnet_writeProgram` cheatcode, the local equivalent
 * of `solana-test-validator --upgradeable-program`. Needs no program keypair. Only for a fresh
 * local surfnet: the cheatcode doesn't exist on devnet or mainnet.
 *
 *   bun scripts/surfnet-load-program.ts <rpc-url> <program.so> <upgrade-authority-address>
 *   bun scripts/surfnet-load-program.ts http://127.0.0.1:8899 anchor/target/deploy/bench.so \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
 */
import { readFileSync } from "node:fs";
import { address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../app/generated/bench";

/** Bytes per call: well under the surfnet's request size limit once hex-encoded. */
const CHUNK_BYTES = 512 * 1024;

const [rpcUrl, programPath, authorityArg] = process.argv.slice(2);
if (!rpcUrl || !programPath || !authorityArg) {
  console.error(
    "usage: bun scripts/surfnet-load-program.ts <rpc-url> <program.so> <upgrade-authority-address>"
  );
  process.exit(1);
}
const authority = address(authorityArg);
const program = readFileSync(programPath);

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as {
    result?: unknown;
    error?: { message: string };
  };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

for (let offset = 0; offset < program.length; offset += CHUNK_BYTES) {
  const chunk = program.subarray(offset, offset + CHUNK_BYTES);
  await rpc("surfnet_writeProgram", [
    BENCH_PROGRAM_ADDRESS,
    chunk.toString("hex"),
    offset,
    authority,
  ]);
}
console.log(
  JSON.stringify(
    {
      program: BENCH_PROGRAM_ADDRESS,
      bytes: program.length,
      upgradeAuthority: authority,
    },
    null,
    2
  )
);
