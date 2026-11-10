/**
 * Surfpool cheatcodes for local surfnets: loading a program at a fixed address,
 * as `solana-test-validator --upgradeable-program` did, and writing an account.
 * Used by `scripts/surfnet-load-program.ts`, `scripts/surfnet-load-damm.ts` and
 * the end-to-end tests. The cheatcodes exist only on a surfnet, never on devnet
 * or mainnet.
 */
import { readFileSync } from "node:fs";
import { address, type Address } from "@solana/kit";

/** Meteora DAMM v2 (the same address on mainnet and devnet). */
export const DAMM_V2_PROGRAM = address(
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"
);
/**
 * Bench's dedicated DAMM v2 config on devnet. Its pool creator authority is
 * the PDA `["damm_pool_creator"]` of Bench's devnet program ID, which is also
 * the ID a local surfnet runs the program at.
 */
export const BENCH_DEVNET_DAMM_CONFIG = address(
  "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu"
);
/** The test fixtures (anchor/programs/bench/tests/fixtures/README.md). */
export const DAMM_V2_FIXTURE = "anchor/programs/bench/tests/fixtures/cp_amm.so";
export const DAMM_CONFIG_FIXTURE =
  "anchor/programs/bench/tests/fixtures/damm_config_devnet.bin";
/** Rent per byte of account data, plus 128 bytes of overhead per account. */
const LAMPORTS_PER_BYTE = 5_080n;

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

/** Writes an account's lamports, owner and data with `surfnet_setAccount`. */
export async function writeAccount(
  rpcUrl: string,
  account: Address,
  contents: { owner: Address; data: Uint8Array; lamports?: bigint }
): Promise<void> {
  const lamports =
    contents.lamports ?? BigInt(contents.data.length + 128) * LAMPORTS_PER_BYTE;
  await surfnetCall(rpcUrl, "surfnet_setAccount", [
    account,
    {
      lamports: Number(lamports),
      data: Buffer.from(contents.data).toString("hex"),
      owner: contents.owner,
      executable: false,
    },
  ]);
}

/**
 * What a launch needs besides Bench's program, on a surfnet that doesn't fork
 * a cluster: Meteora DAMM v2 (the fixture, mainnet's build) at its program ID,
 * and Bench's devnet config account at its devnet address. Wrapped SOL's mint,
 * the Token programs and the associated token account program are part of
 * every surfnet. Skips what is there already; returns what it loaded.
 */
export async function writeDammFixtures(
  rpcUrl: string,
  upgradeAuthority: Address
): Promise<{ program: boolean; config: boolean }> {
  const exists = async (account: Address) =>
    (
      (await surfnetCall(rpcUrl, "getAccountInfo", [
        account,
        { encoding: "base64", dataSlice: { offset: 0, length: 0 } },
      ])) as { value: unknown }
    ).value !== null;
  const loaded = { program: false, config: false };
  if (!(await exists(DAMM_V2_PROGRAM))) {
    await writeProgram(
      rpcUrl,
      DAMM_V2_PROGRAM,
      readFileSync(DAMM_V2_FIXTURE),
      upgradeAuthority
    );
    loaded.program = true;
  }
  if (!(await exists(BENCH_DEVNET_DAMM_CONFIG))) {
    await writeAccount(rpcUrl, BENCH_DEVNET_DAMM_CONFIG, {
      owner: DAMM_V2_PROGRAM,
      data: readFileSync(DAMM_CONFIG_FIXTURE),
    });
    loaded.config = true;
  }
  return loaded;
}
