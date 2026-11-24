/**
 * Whether mainnet still runs the builds of the programs Bench's tests depend
 * on (creator-withdrawal-model.md, Launch reliability, item 9; dlmm-pro.md,
 * section 2, item 6). The weekly workflow (.github/workflows/live-programs.yml)
 * runs this first, and runs the end-to-end tests on a copy of mainnet only
 * when it says something changed.
 *
 * - **Meteora DAMM v2 and DLMM Pro** can be upgraded by Meteora at any time,
 *   and every launch, trade, claim and pull calls one of them. The program's
 *   data on mainnet must be the tests' fixture followed by nothing but zeros,
 *   as when the fixture was taken: the program's LiteSVM tests and CI's
 *   offline end-to-end tests run those fixtures as mainnet's builds.
 * - **Token-2022** can be upgraded by its authority: DLMM Pro holds its
 *   position and order NFTs in it. Its last deploy must be the one recorded
 *   here (the tests run whatever build the cluster has).
 * - Not watched, because they can't change: SPL Token and Metaplex Token
 *   Metadata (upgradeable programs without an upgrade authority), the
 *   associated-token-account and memo programs (the old loader, which has no
 *   upgrades).
 *
 *   bun scripts/ci/live-programs.ts [rpc-url]
 *
 * Exits 0 when every program is as recorded, 1 when one changed, 2 when the
 * cluster couldn't be read. Prints one JSON report. Reads each program and
 * its program data, the latter in pieces (the public endpoint refuses an
 * account this size whole). Sends nothing.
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

type Watched = {
  name: string;
  program: Address;
  /** The build the tests run, under anchor/programs/bench/tests/fixtures/. */
  fixture?: string;
  /** Without a fixture: the slot of its last deploy when it was recorded here. */
  lastDeployedSlot?: bigint;
  /** What to do once it changed. */
  next: string;
};

const FIXTURES = path.join(
  import.meta.dir,
  "../../anchor/programs/bench/tests/fixtures"
);

const WATCHED: readonly Watched[] = [
  {
    name: "Meteora DAMM v2",
    program: address("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"),
    fixture: "cp_amm.so",
    next: "Dump it again into the fixture (anchor/programs/bench/tests/fixtures/README.md says how), run the program's tests and the end-to-end tests against it, and read what changed before a member's launch or pull depends on it.",
  },
  {
    name: "Meteora DLMM Pro",
    program: address("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n"),
    fixture: "dlmm_pro.so",
    next: "Dump it again into the fixture (anchor/programs/bench/tests/fixtures/README.md says how), check for a newer SDK and interface file, run the program's tests against it (the recorded vectors and the wrong-account outcomes will say what changed), and read what changed before a member's launch or pull depends on it. Read the new interface file in particular for any way to create a launch pool, or any pool at a launch pool's address, without holding both tokens. Nobody but Bench's program can create a token's pool only because DLMM Pro asks whoever creates a launch pool to hold some of both tokens, and Bench's vault holds the whole supply until the launch: the rule is Meteora's (docs/creator-withdrawal-model.md, Known limits on DLMM Pro). The tests try the one instruction that creates a launch pool today (tests/dlmm-e2e, nobody else can create a token's pool). No test can see an instruction that doesn't exist yet.",
  },
  {
    name: "Token-2022",
    program: address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
    lastDeployedSlot: 460_497_271n,
    next: "DLMM Pro keeps its position and order NFTs in Token-2022: run the DLMM Pro end-to-end tests on a copy of mainnet, then record the new slot here.",
  },
];

const UPGRADEABLE_LOADER = address(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);
/** UpgradeableLoaderState: a u32 tag, then the program's fields. */
const PROGRAM_TAG = 2;
const PROGRAM_DATA_TAG = 3;
/** ProgramData's header: tag, slot (u64), and an optional authority (1 + 32). */
const PROGRAM_DATA_HEADER = 4 + 8 + 1 + 32;
const PIECE = 48 * 1024;

const EXIT_CHANGED = 1;
const EXIT_UNREADABLE = 2;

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

/** A program's data account, its header read twice around the rest so that an upgrade in between is noticed. */
async function readProgram(watched: Watched) {
  const program = await piece(watched.program, 0, 36);
  if (
    program.owner !== UPGRADEABLE_LOADER ||
    program.data.readUInt32LE(0) !== PROGRAM_TAG
  )
    throw new Error(`${watched.name} isn't an upgradeable program any more`);
  const programData = getAddressDecoder().decode(program.data.subarray(4, 36));
  const header = await piece(programData, 0, PROGRAM_DATA_HEADER);
  if (header.data.readUInt32LE(0) !== PROGRAM_DATA_TAG)
    throw new Error(`${programData} isn't ${watched.name}'s program data`);
  const lastDeployedSlot = header.data.readBigUInt64LE(4);
  const upgradeAuthority =
    header.data[12] === 1
      ? getAddressDecoder().decode(header.data.subarray(13, 45))
      : null;
  if (!watched.fixture)
    return { programData, lastDeployedSlot, upgradeAuthority, live: null };

  const pieces: Buffer[] = [];
  for (
    let offset = PROGRAM_DATA_HEADER;
    offset < header.size;
    offset += PIECE
  ) {
    const next = await piece(programData, offset, PIECE);
    if (next.size !== header.size)
      throw new Error(
        `${watched.name}'s program data changed size while it was read`
      );
    pieces.push(next.data);
  }
  const again = await piece(programData, 0, PROGRAM_DATA_HEADER);
  if (!again.data.equals(header.data))
    throw new Error(
      `${watched.name} was upgraded while it was read: run this again`
    );
  const live = Buffer.concat(pieces);
  if (live.length !== header.size - PROGRAM_DATA_HEADER)
    throw new Error(`${watched.name}'s program data came back short`);
  return { programData, lastDeployedSlot, upgradeAuthority, live };
}

async function check(watched: Watched) {
  const read = await readProgram(watched);
  const report = {
    name: watched.name,
    program: watched.program,
    programData: read.programData,
    lastDeployedSlot: Number(read.lastDeployedSlot),
    upgradeAuthority: read.upgradeAuthority,
  };
  if (!watched.fixture || !read.live) {
    const recorded = watched.lastDeployedSlot;
    return {
      ...report,
      recordedSlot: recorded === undefined ? null : Number(recorded),
      same: recorded === read.lastDeployedSlot,
    };
  }
  const fixture = readFileSync(path.join(FIXTURES, watched.fixture));
  const same =
    read.live.length >= fixture.length &&
    read.live.subarray(0, fixture.length).equals(fixture) &&
    read.live.subarray(fixture.length).every((byte) => byte === 0);
  return {
    ...report,
    liveBytes: read.live.length,
    liveSha256: sha256(read.live),
    fixture: watched.fixture,
    fixtureBytes: fixture.length,
    fixtureSha256: sha256(fixture),
    same,
  };
}

let results: Awaited<ReturnType<typeof check>>[];
try {
  results = [];
  for (const watched of WATCHED) results.push(await check(watched));
} catch (error) {
  console.error(
    `Couldn't read the programs from ${new URL(rpcUrl).host}: ${
      error instanceof Error ? error.message : String(error)
    }`
  );
  process.exit(EXIT_UNREADABLE);
}

console.log(
  JSON.stringify({ rpc: new URL(rpcUrl).host, programs: results }, null, 2)
);

const changed = WATCHED.filter((_, index) => !results[index].same);
if (changed.length > 0) {
  for (const watched of changed)
    console.error(
      `${watched.name} (${watched.program}) is no longer the build Bench's tests run. ${watched.next}`
    );
  process.exit(EXIT_CHANGED);
}
