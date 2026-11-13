/**
 * Whether mainnet's Meteora DAMM v2 is still the build Bench's tests run
 * (`creator-withdrawal-model.md`, Launch reliability, item 9). The program's
 * data on mainnet must be `anchor/programs/bench/tests/fixtures/cp_amm.so`
 * followed by nothing but zeros, as when the fixture was taken. Meteora can
 * upgrade the program at any time; then this exits 1 and says what changed.
 *
 *   bun scripts/ci/live-damm.ts [rpc-url]
 *
 * Reads two accounts (the program and its program data) from the RPC given,
 * by default the public mainnet endpoint. Sends nothing.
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

const DAMM_V2 = address("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
const UPGRADEABLE_LOADER = address(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);
const FIXTURE = path.join(
  import.meta.dir,
  "../../anchor/programs/bench/tests/fixtures/cp_amm.so"
);
/** UpgradeableLoaderState: a u32 tag, then the program's fields. */
const PROGRAM_TAG = 2;
const PROGRAM_DATA_TAG = 3;
/** ProgramData's header: tag, slot (u64), and an optional authority (1 + 32). */
const PROGRAM_DATA_HEADER = 4 + 8 + 1 + 32;

const rpcUrl = process.argv[2] ?? "https://api.mainnet-beta.solana.com";
const rpc = createSolanaRpc(rpcUrl);

async function accountData(account: Address): Promise<{
  owner: Address;
  data: Buffer;
}> {
  const { value } = await rpc
    .getAccountInfo(account, { encoding: "base64" })
    .send();
  if (!value) throw new Error(`${account} doesn't exist on this cluster`);
  return { owner: value.owner, data: Buffer.from(value.data[0], "base64") };
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const program = await accountData(DAMM_V2);
if (
  program.owner !== UPGRADEABLE_LOADER ||
  program.data.readUInt32LE(0) !== PROGRAM_TAG
)
  throw new Error("DAMM v2 isn't an upgradeable program any more");
const programDataAddress = getAddressDecoder().decode(
  program.data.subarray(4, 36)
);
const programData = await accountData(programDataAddress);
if (programData.data.readUInt32LE(0) !== PROGRAM_DATA_TAG)
  throw new Error(`${programDataAddress} isn't DAMM v2's program data`);
const deployedSlot = programData.data.readBigUInt64LE(4);
const hasAuthority = programData.data[12] === 1;
const authority = hasAuthority
  ? getAddressDecoder().decode(programData.data.subarray(13, 45))
  : null;
const live = programData.data.subarray(PROGRAM_DATA_HEADER);
const fixture = readFileSync(FIXTURE);

const sameBuild =
  live.length >= fixture.length &&
  live.subarray(0, fixture.length).equals(fixture) &&
  live.subarray(fixture.length).every((byte) => byte === 0);

console.log(
  JSON.stringify(
    {
      rpc: new URL(rpcUrl).host,
      program: DAMM_V2,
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
      "Mainnet's DAMM v2 is no longer the build Bench's tests run: Meteora has upgraded it",
      `(last deployed in slot ${deployedSlot}). Dump it again into the fixture`,
      "(anchor/programs/bench/tests/fixtures/README.md says how), run the program's tests",
      "and the end-to-end tests against it, and read what changed before a member's launch depends on it.",
    ].join("\n")
  );
  process.exit(1);
}
