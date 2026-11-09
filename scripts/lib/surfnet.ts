/**
 * Surfpool cheatcodes for local surfnets: loading a program at a fixed address,
 * as `solana-test-validator --upgradeable-program` did. Used by
 * `scripts/surfnet-load-program.ts` and the end-to-end tests. The cheatcodes
 * exist only on a surfnet, never on devnet or mainnet.
 */
import type { Address } from "@solana/kit";

/** Bytes per call: well under the surfnet's request size limit once hex-encoded. */
const CHUNK_BYTES = 512 * 1024;

/** Calls one surfnet JSON-RPC method; throws its error message. */
export async function surfnetCall(
  rpcUrl: string,
  method: string,
  params: unknown[]
): Promise<unknown> {
  const response = await fetch(rpcUrl, {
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

/**
 * Writes a program's ELF to `programId` with `surfnet_writeProgram`, upgradeable
 * with `upgradeAuthority`: no program keypair needed. For a fresh surfnet, where
 * no larger program sits at that address already.
 */
export async function writeProgram(
  rpcUrl: string,
  programId: Address,
  program: Uint8Array,
  upgradeAuthority: Address
): Promise<void> {
  for (let offset = 0; offset < program.length; offset += CHUNK_BYTES) {
    const chunk = Buffer.from(program.subarray(offset, offset + CHUNK_BYTES));
    await surfnetCall(rpcUrl, "surfnet_writeProgram", [
      programId,
      chunk.toString("hex"),
      offset,
      upgradeAuthority,
    ]);
  }
}
