/**
 * 18-check-claim
 *
 * What a claim of a position's trading fees would bring, by Meteora's SDK.
 * Bench's app works that number out itself, from the bytes of the pool and
 * of the position (app/lib/damm-pool.ts, app/lib/claim-fees/claimable.ts).
 * This script is the second opinion: it uses none of that, only the SDK and
 * the bytes of Bench's launch record.
 *
 * On a chain, for each mint:
 * 1. Bench's launch record names the pool and Bench's position; the SDK
 *    derives the same two addresses.
 * 2. Every position of the pool, as the SDK decodes it, with its unclaimed
 *    fees (`getUnClaimLpFee`): what the position holds as pending, plus what
 *    its liquidity earned since its checkpoint. Bench's position is marked.
 * 3. On request, what Bench's position must hold:
 *    - `--expect-none`: nothing, for use right after a claim;
 *    - `--expect <lamports>`: exactly that many lamports and no tokens, for
 *      use right before one. It takes one mint.
 *
 * From a file, with `--from-dump`: the same numbers for accounts that were
 * read earlier, written as test vectors for the app
 * (app/lib/claim-fees/claimable.test.ts requires its own numbers to equal
 * them). A dump holds pool and position accounts as base64, each pair read at
 * one slot. The vectors file is a dump with the SDK's numbers added, so it
 * can be read back in: to add vectors, pass it along with the new dump. This
 * mode connects to nothing.
 *
 * Read-only: it sends nothing.
 * Run: RPC_URL=<rpc> npx ts-node scripts/18-check-claim.ts <mint> [<mint> …]
 *        [--expect-none | --expect <lamports>]
 *      npx ts-node scripts/18-check-claim.ts --from-dump <path>
 *        [--from-dump <path> …] --write-vectors <path>
 */
import fs from "fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import {
  CpAmm,
  derivePoolAddress,
  derivePositionAddress,
  getUnClaimLpFee,
  type PoolState,
  type PositionState,
} from "@meteora-ag/cp-amm-sdk";
import sdkPackage from "@meteora-ag/cp-amm-sdk/package.json";
import { BENCH_DEVNET_CONFIG, BENCH_SPIKE_PROGRAM_ID } from "../lib/benchSpike";
import { DAMM_V2_PROGRAM_ID, isPublicRpcUrl, RPC_URL } from "../lib/env";
import { Report, run } from "../lib/report";
import { big } from "../lib/template";

/** Bench's program lives at the ID the spike's test program had (devnet). */
const BENCH_PROGRAM_ID = BENCH_SPIKE_PROGRAM_ID;
/** Bench's launch record: pool at 40, position at 72. */
const RECORD_POOL_OFFSET = 40;
const RECORD_POSITION_OFFSET = 72;

const USAGE = `usage: RPC_URL=<rpc> npx ts-node scripts/18-check-claim.ts <mint> [<mint> …] [--expect-none | --expect <lamports>]
       npx ts-node scripts/18-check-claim.ts --from-dump <path> [--from-dump <path> …] --write-vectors <path>`;

const key = (data: Buffer, at: number) =>
  new PublicKey(data.subarray(at, at + 32));

/** A position's unclaimed fees by the SDK, and how much of them is pending. */
type Unclaimed = {
  lamports: bigint;
  tokens: bigint;
  pendingLamports: bigint;
  pendingTokens: bigint;
};

function unclaimedBySdk(pool: PoolState, position: PositionState): Unclaimed {
  const { feeTokenA, feeTokenB } = getUnClaimLpFee(pool, position);
  return {
    lamports: big(feeTokenB),
    tokens: big(feeTokenA),
    pendingLamports: big(position.feeBPending),
    pendingTokens: big(position.feeAPending),
  };
}

/** Whether the position earned fees since its checkpoint: more than pending. */
const earnedSince = (fees: Unclaimed) =>
  fees.lamports > fees.pendingLamports || fees.tokens > fees.pendingTokens;

/** Lamports as SOL with all nine decimals: unclaimed fees are often dust. */
const sol = (lamports: bigint) =>
  `${lamports / 1_000_000_000n}.${(lamports % 1_000_000_000n).toString().padStart(9, "0")} SOL`;

const describe = (fees: Unclaimed) =>
  `${fees.lamports} lamports (${sol(fees.lamports)}) and ${fees.tokens} base units of the token; of the lamports, ${fees.pendingLamports} pending and ${fees.lamports - fees.pendingLamports} earned since the checkpoint`;

// ---- On a chain

async function checkMint(
  connection: Connection,
  cpAmm: CpAmm,
  report: Report,
  mint: PublicKey,
  expected: bigint | undefined
): Promise<void> {
  const item = mint.toBase58().slice(0, 6);

  // 1. Bench's launch record, read as bytes, and the SDK's addresses.
  const [recordAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from("launch"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const record = await connection.getAccountInfo(recordAddress, "confirmed");
  if (!record) {
    report.check(item, "launched by Bench", false, "no launch record");
    return;
  }
  const [nftMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("position_nft_mint"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const pool = derivePoolAddress(BENCH_DEVNET_CONFIG, mint, NATIVE_MINT);
  const benchPosition = derivePositionAddress(nftMint);
  const addressesMatch = report.check(
    item,
    "the SDK's addresses are the launch record's",
    pool.equals(key(record.data, RECORD_POOL_OFFSET)) &&
      benchPosition.equals(key(record.data, RECORD_POSITION_OFFSET)),
    `pool ${pool.toBase58()}, Bench's position ${benchPosition.toBase58()}`
  );
  if (!addressesMatch) return;

  // 2. Every position of the pool, with its unclaimed fees. Bench's first.
  const state = await cpAmm.fetchPoolState(pool);
  const positions = (await cpAmm.getAllPositionsByPool(pool)).sort(
    (a, b) =>
      Number(b.publicKey.equals(benchPosition)) -
        Number(a.publicKey.equals(benchPosition)) ||
      a.publicKey.toBase58().localeCompare(b.publicKey.toBase58())
  );
  let benchFees: Unclaimed | undefined;
  for (const { publicKey, account } of positions) {
    const bench = publicKey.equals(benchPosition);
    const fees = unclaimedBySdk(state, account);
    if (bench) benchFees = fees;
    report.measure(
      item,
      `${bench ? "Bench's position" : "an outside position"} ${publicKey.toBase58()}: unclaimed fees`,
      describe(fees),
      {
        position: publicKey,
        bench,
        unclaimedLamports: fees.lamports,
        unclaimedTokens: fees.tokens,
        pendingLamports: fees.pendingLamports,
        pendingTokens: fees.pendingTokens,
        unlockedLiquidity: account.unlockedLiquidity,
        vestedLiquidity: account.vestedLiquidity,
        permanentLockedLiquidity: account.permanentLockedLiquidity,
      }
    );
  }
  report.check(
    item,
    "Bench's position is one of the pool's",
    benchFees !== undefined,
    `${positions.length} position(s) in the pool`
  );

  // 3. What Bench's position must hold, if the caller said.
  if (benchFees === undefined || expected === undefined) return;
  report.check(
    item,
    expected === 0n
      ? "nothing is unclaimed in Bench's position"
      : "Bench's position holds exactly the expected fees",
    benchFees.lamports === expected && benchFees.tokens === 0n,
    `expected ${expected} lamports and no tokens; the SDK says ${benchFees.lamports} lamports and ${benchFees.tokens} base units of the token`
  );
}

// ---- From a file

/** A pool and a position as raw bytes (base64), both read at `slot`. */
type DumpEntry = {
  cluster?: string;
  mint: string;
  pool: string;
  position: string;
  slot: number;
  poolOwner?: string;
  poolData: string;
  positionOwner?: string;
  positionData: string;
};
/** A dump has `accounts`; a vectors file written here has `vectors`. */
type Dump = { cluster?: string; accounts?: DumpEntry[]; vectors?: DumpEntry[] };

/** A dump entry and the SDK's numbers for it, as decimal strings. */
type Vector = {
  cluster: string;
  mint: string;
  pool: string;
  position: string;
  slot: number;
  feeTokenA: string;
  feeTokenB: string;
  poolData: string;
  positionData: string;
};

function writeVectors(dumpPaths: string[], vectorsPath: string): void {
  // The SDK's own account coder, the one its fetches decode with. Its
  // connection can't send: nothing here may reach a chain.
  const cpAmm = new CpAmm(
    new Connection("http://offline.invalid", {
      fetch: () => Promise.reject(new Error("the offline mode sends nothing")),
    })
  );
  const coder = cpAmm._program.coder.accounts;
  // Printed like a check's results; saved as vectors, not as results.
  const report = new Report("18-check-claim");

  const vectors: Vector[] = [];
  const seen = new Set<string>();
  let earned = 0;
  for (const dumpPath of dumpPaths) {
    const dump = JSON.parse(fs.readFileSync(dumpPath, "utf8")) as Dump;
    const entries = dump.accounts ?? dump.vectors;
    if (!Array.isArray(entries) || entries.length === 0)
      throw new Error(`${dumpPath} holds no accounts`);
    for (const entry of entries) {
      const where = `${dumpPath}, position ${entry.position}`;
      const cluster = entry.cluster ?? dump.cluster;
      if (typeof cluster !== "string" || !Number.isSafeInteger(entry.slot))
        throw new Error(`${where}: no cluster or no slot`);
      for (const owner of [entry.poolOwner, entry.positionOwner])
        if (owner !== undefined && owner !== DAMM_V2_PROGRAM_ID.toBase58())
          throw new Error(`${where}: an account isn't DAMM v2's`);
      const id = `${cluster} ${entry.position} ${entry.slot}`;
      if (seen.has(id))
        throw new Error(`${where}: twice at slot ${entry.slot}`);
      seen.add(id);

      const poolData = Buffer.from(entry.poolData, "base64");
      const positionData = Buffer.from(entry.positionData, "base64");
      const pool = coder.decode<PoolState>("pool", poolData);
      const position = coder.decode<PositionState>("position", positionData);
      if (
        !position.pool.equals(new PublicKey(entry.pool)) ||
        !pool.tokenAMint.equals(new PublicKey(entry.mint))
      )
        throw new Error(`${where}: not a position of this mint's pool`);

      const fees = unclaimedBySdk(pool, position);
      if (earnedSince(fees)) earned += 1;
      report.info(
        entry.mint.slice(0, 6),
        `position ${entry.position} at slot ${entry.slot}: unclaimed fees`,
        describe(fees)
      );
      vectors.push({
        cluster,
        mint: entry.mint,
        pool: entry.pool,
        position: entry.position,
        slot: entry.slot,
        feeTokenA: fees.tokens.toString(),
        feeTokenB: fees.lamports.toString(),
        poolData: poolData.toString("base64"),
        positionData: positionData.toString("base64"),
      });
    }
  }

  fs.writeFileSync(
    vectorsPath,
    JSON.stringify(
      {
        about:
          "Golden vectors for the unclaimed fees of a DAMM v2 position (app/lib/claim-fees/claimable.ts). Each holds a pool and a position account as they were on a chain (base64, both read at one slot) and the fees Meteora's SDK computes for the position (getUnClaimLpFee): feeTokenA in the token's base units, feeTokenB in lamports. Generated by spike/scripts/18-check-claim.ts; to regenerate, run it in spike/ with --from-dump <this file> --write-vectors <this file>.",
        sdk: `${sdkPackage.name} ${sdkPackage.version}`,
        vectors,
      },
      null,
      2
    ) + "\n"
  );
  console.log(
    `Saved ${vectorsPath}: ${vectors.length} vector(s), ${earned} with fees earned since the checkpoint`
  );
  if (earned === 0)
    console.log(
      "None has fees earned since its checkpoint: these vectors only check pending fees."
    );
}

// ---- The command line

type Args =
  | { mode: "chain"; mints: string[]; expected: bigint | undefined }
  | { mode: "file"; dumps: string[]; vectors: string };

/** The arguments, or undefined if they don't make a run. */
function parseArgs(argv: string[]): Args | undefined {
  const mints: string[] = [];
  const dumps: string[] = [];
  const vectors: string[] = [];
  const expected: bigint[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--expect-none") expected.push(0n);
    else if (
      arg === "--expect" ||
      arg === "--from-dump" ||
      arg === "--write-vectors"
    ) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) return undefined;
      if (arg === "--from-dump") dumps.push(value);
      else if (arg === "--write-vectors") vectors.push(value);
      else if (/^\d+$/.test(value)) expected.push(BigInt(value));
      else return undefined;
    } else if (arg.startsWith("--")) return undefined;
    else mints.push(arg);
  }
  if (dumps.length > 0 || vectors.length > 0)
    return dumps.length > 0 &&
      vectors.length === 1 &&
      mints.length === 0 &&
      expected.length === 0
      ? { mode: "file", dumps, vectors: vectors[0] }
      : undefined;
  // An expected amount is one position's: with it, one mint.
  if (mints.length === 0 || expected.length > 1) return undefined;
  if (expected.length === 1 && expected[0] !== 0n && mints.length > 1)
    return undefined;
  return { mode: "chain", mints, expected: expected[0] };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (args.mode === "file") {
    writeVectors(args.dumps, args.vectors);
    return;
  }
  // The results file records the RPC URL: never one that could carry a key.
  if (!isPublicRpcUrl(RPC_URL)) {
    console.error(
      "RPC_URL isn't Solana's public RPC or a local chain: a provider's URL can carry a key, and the results file records it"
    );
    process.exitCode = 1;
    return;
  }
  const connection = new Connection(RPC_URL, "confirmed");
  const cpAmm = new CpAmm(connection);
  const report = new Report("18-check-claim");
  for (const mint of args.mints)
    await checkMint(
      connection,
      cpAmm,
      report,
      new PublicKey(mint),
      args.expected
    );
  report.finish({ mints: args.mints, expected: args.expected });
}

run(main);
