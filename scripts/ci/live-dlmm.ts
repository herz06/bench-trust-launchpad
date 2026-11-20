/**
 * Whether mainnet's Meteora DLMM Pro is still the build Bench's tests run
 * (`dlmm-pro.md`, section 2, item 5). The program's data on mainnet must be
 * `anchor/programs/bench/tests/fixtures/dlmm_pro.so` followed by nothing but
 * zeros, as when the fixture was taken. Meteora can upgrade the program at
 * any time; then this exits 1 and says what changed.
 *
 *   bun scripts/ci/live-dlmm.ts [rpc-url]
 *
 * Reads two accounts (the program and its program data) from the RPC given,
 * by default the public mainnet endpoint. Sends nothing. The program data is
 * read in pieces: the public endpoint refuses an account of this size whole.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  address,
  createSolanaRpc,
  getAddressDecoder,
  type Address,
} from "@solana/kit";

const DLMM_PRO = address("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");
const UPGRADEABLE_LOADER = address(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);
const FIXTURE = path.join(
  import.meta.dir,
  "../../anchor/programs/bench/tests/fixtures/dlmm_pro.so"
);
/** UpgradeableLoaderState: a u32 tag, then the program's fields. */
const PROGRAM_TAG = 2;
const PROGRAM_DATA_TAG = 3;
/** ProgramData's header: tag, slot (u64), and an optional authority (1 + 32). */
const PROGRAM_DATA_HEADER = 4 + 8 + 1 + 32;
/** Bytes per read of the program data. */
const PIECE = 48 * 1024;

const rpcUrl = process.argv[2] ?? "https://api.mainnet-beta.solana.com";
const rpc = createSolanaRpc(rpcUrl);

/** `length` bytes of an account from `offset`, fewer at its end; its owner and whole size with them. */
async function piece(
  account: Address,
  offset: number,
  length: number
): Promise<{ owner: Address; size: number; data: Buffer }> {
  const { value } = await rpc
    .getAccountInfo(account, {
      encoding: "base64",
      dataSlice: { offset, length },
    })
    .send();
  if (!value) throw new Error(`${account} doesn't exist on this cluster`);
  return {
    owner: value.owner,
    size: Number(value.space),
    data: Buffer.from(value.data[0], "base64"),
  };
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const program = await piece(DLMM_PRO, 0, 36);
if (
  program.owner !== UPGRADEABLE_LOADER ||
  program.data.readUInt32LE(0) !== PROGRAM_TAG
)
  throw new Error("DLMM Pro isn't an upgradeable program any more");
const programDataAddress = getAddressDecoder().decode(
  program.data.subarray(4, 36)
);
const header = await piece(programDataAddress, 0, PROGRAM_DATA_HEADER);
if (header.data.readUInt32LE(0) !== PROGRAM_DATA_TAG)
  throw new Error(`${programDataAddress} isn't DLMM Pro's program data`);
const deployedSlot = header.data.readBigUInt64LE(4);
const hasAuthority = header.data[12] === 1;
const authority = hasAuthority
  ? getAddressDecoder().decode(header.data.subarray(13, 45))
  : null;

const pieces: Buffer[] = [];
for (let offset = PROGRAM_DATA_HEADER; offset < header.size; offset += PIECE) {
  const next = await piece(programDataAddress, offset, PIECE);
  // An upgrade between two reads would mix two builds.
  if (next.size !== header.size)
    throw new Error("DLMM Pro's program data changed size while it was read");
  pieces.push(next.data);
}
const live = Buffer.concat(pieces);
const again = await piece(programDataAddress, 0, PROGRAM_DATA_HEADER);
if (!again.data.equals(header.data))
  throw new Error("DLMM Pro was upgraded while it was read: run this again");
const fixture = readFileSync(FIXTURE);

const sameBuild =
  live.length === header.size - PROGRAM_DATA_HEADER &&
  live.length >= fixture.length &&
  live.subarray(0, fixture.length).equals(fixture) &&
  live.subarray(fixture.length).every((byte) => byte === 0);

console.log(
  JSON.stringify(
    {
      rpc: new URL(rpcUrl).host,
      program: DLMM_PRO,
      programData: programDataAddress,
      lastDeployedSlot: Number(deployedSlot),
      upgradeAuthority: authority,
      liveBytes: live.length,
      liveSha256: sha256(live),
      fixtureBytes: fixture.length,
      fixtureSha256: sha256(fixture),
      sameBuild,
    },
    null,
    2
  )
);

if (!sameBuild) {
  console.error(
    [
      "Mainnet's DLMM Pro is no longer the build Bench's tests run: Meteora has upgraded it",
      `(last deployed in slot ${deployedSlot}). Dump it again into the fixture`,
      "(anchor/programs/bench/tests/fixtures/README.md says how), check for a newer SDK and",
      "interface file, run the program's tests against it (the recorded vectors and the",
      "wrong-account outcomes will say what changed), and read what changed before a member's",
      "launch or pull depends on it.",
    ].join("\n")
  );
  process.exit(1);
}
