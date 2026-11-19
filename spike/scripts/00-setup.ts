/**
 * 00-setup: wallets, funding and a sanity check of the DAMM v2 deployment the
 * other scripts run against. No checklist item; everything else depends on it.
 *
 * Run: npx ts-node scripts/00-setup.ts
 */
import { execFileSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  CP_AMM_PROGRAM_ID,
  CpAmmIdl,
  MAX_SQRT_PRICE,
} from "@meteora-ag/cp-amm-sdk";
import {
  DAMM_V2_PROGRAM_ID,
  MAINNET_RPC_URL,
  ROLES,
  ROLE_INFO,
  RPC_URL,
  rpcLabel,
  SPIKE_DIR,
  Role,
  connectDevnet,
  keypairPath,
  loadOrCreateKeypair,
  solscanTx,
  toSol,
  tryAirdrop,
} from "../lib/env";
import { Report, run } from "../lib/report";

const BPF_UPGRADEABLE_LOADER = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);
/** MAX_SQRT_PRICE in the program's constants.rs (cp_amm 0.2.6). */
const PROGRAM_MAX_SQRT_PRICE = "79226673521066979257578248091";
/** Enough for scripts 01 to 03. */
const MIN_PAYER_SOL = 0.5;
/** About what the whole run needs (plan). */
const TARGET_PAYER_SOL = 5;
const AIRDROP_SOL = 2;
const AIRDROP_ATTEMPTS = 3;

interface ProgramInfo {
  executable: boolean;
  owner: PublicKey;
  programData: PublicKey;
  lastDeploySlot: bigint;
  upgradeAuthority: PublicKey | null;
  elfBytes: number;
  elfSha256: string;
}

/** Reads an upgradeable program and hashes its ELF (program data minus header and zero padding). */
async function readProgram(
  connection: Connection,
  programId: PublicKey
): Promise<ProgramInfo | null> {
  const program = await connection.getAccountInfo(programId);
  if (!program) return null;
  // UpgradeableLoaderState::Program: u32 tag, then the program data address.
  const programData = new PublicKey(program.data.subarray(4, 36));
  const data = await connection.getAccountInfo(programData);
  if (!data) return null;
  // UpgradeableLoaderState::ProgramData: u32 tag, u64 slot, Option<Pubkey> authority, then the ELF.
  const lastDeploySlot = data.data.readBigUInt64LE(4);
  const upgradeAuthority =
    data.data[12] === 1 ? new PublicKey(data.data.subarray(13, 45)) : null;
  let end = data.data.length;
  while (end > 45 && data.data[end - 1] === 0) end--;
  const elf = data.data.subarray(45, end);
  return {
    executable: program.executable,
    owner: program.owner,
    programData,
    lastDeploySlot,
    upgradeAuthority,
    elfBytes: elf.length,
    elfSha256: crypto.createHash("sha256").update(elf).digest("hex"),
  };
}

/** Reads the Anchor IDL account, if the program publishes one. */
async function readOnchainIdlVersion(
  connection: Connection,
  programId: PublicKey
) {
  const [base] = PublicKey.findProgramAddressSync([], programId);
  const address = await PublicKey.createWithSeed(base, "anchor:idl", programId);
  const account = await connection.getAccountInfo(address);
  if (!account) return { address, version: null as string | null };
  // IdlAccount: 8-byte discriminator, authority, u32 length, zlib-compressed JSON.
  const length = account.data.readUInt32LE(40);
  const idl = JSON.parse(
    zlib.inflateSync(account.data.subarray(44, 44 + length)).toString("utf8")
  );
  return {
    address,
    version: (idl.metadata?.version ?? idl.version ?? null) as string | null,
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} timed out after ${ms / 1000}s`)),
        ms
      )
    ),
  ]);
}

function isGitIgnored(file: string): boolean | null {
  try {
    execFileSync("git", ["check-ignore", "-q", file], {
      cwd: SPIKE_DIR,
      stdio: "ignore",
    });
    return true;
  } catch (e) {
    // Exit code 1 means "not ignored"; anything else means git isn't usable here.
    return (e as { status?: number }).status === 1 ? false : null;
  }
}

function sdkVersion(): string {
  const entry = require.resolve("@meteora-ag/cp-amm-sdk");
  const pkg = JSON.parse(
    fs.readFileSync(
      path.join(path.dirname(entry), "..", "package.json"),
      "utf8"
    )
  );
  return pkg.version;
}

run(async () => {
  const report = new Report("00-setup");

  // 1. Cluster
  const connection = await connectDevnet();
  report.check(
    "setup",
    "RPC is devnet",
    true,
    `${rpcLabel(RPC_URL)} (genesis hash is devnet's)`
  );

  // 2. Wallets
  const wallets = {} as Record<Role, PublicKey>;
  for (const role of ROLES) {
    const { keypair, created } = loadOrCreateKeypair(role);
    wallets[role] = keypair.publicKey;
    report.info(
      "setup",
      `${role} wallet`,
      `${keypair.publicKey.toBase58()} (${created ? "created" : "loaded"}): ${ROLE_INFO[role]}`
    );
  }
  const ignored = ROLES.map((role) => isGitIgnored(keypairPath(role)));
  if (ignored.includes(null)) {
    report.info(
      "setup",
      "keypair files gitignored",
      "couldn't run git check-ignore; check by hand"
    );
  } else {
    report.check(
      "setup",
      "keypair files gitignored",
      ignored.every(Boolean),
      `spike/.keys/*-keypair.json ${ignored.every(Boolean) ? "are ignored" : "are NOT all ignored"}`
    );
  }

  // 3. Funding (only the payer needs SOL)
  let balance = await connection.getBalance(wallets.payer);
  for (
    let i = 0;
    i < AIRDROP_ATTEMPTS && balance < TARGET_PAYER_SOL * LAMPORTS_PER_SOL;
    i++
  ) {
    const result = await tryAirdrop(connection, wallets.payer, AIRDROP_SOL);
    if (!result.ok) {
      const closed = result.error.includes("410");
      report.info(
        "setup",
        "airdrop",
        closed
          ? "the devnet RPC faucet is closed (410); fund the payer at faucet.solana.com"
          : `${AIRDROP_SOL} SOL failed: ${result.error.slice(0, 160)}`
      );
      break;
    }
    report.info(
      "setup",
      "airdrop",
      `${AIRDROP_SOL} SOL to payer: ${solscanTx(result.signature)}`
    );
    balance = await connection.getBalance(wallets.payer);
  }
  const funded = report.check(
    "setup",
    "payer funded",
    balance >= MIN_PAYER_SOL * LAMPORTS_PER_SOL,
    `${toSol(balance)} SOL (need ≥ ${MIN_PAYER_SOL} to start script 01, about ${TARGET_PAYER_SOL} for the whole run)`
  );
  if (!funded) {
    console.log(
      `\nFund the payer at https://faucet.solana.com (network: devnet) with this address, then re-run 00-setup:\n  ${wallets.payer.toBase58()}\n`
    );
  }

  // 4. DAMM v2 deployment and SDK
  const version = sdkVersion();
  report.check(
    "setup",
    "SDK program id",
    CP_AMM_PROGRAM_ID.equals(DAMM_V2_PROGRAM_ID),
    `@meteora-ag/cp-amm-sdk ${version} targets ${CP_AMM_PROGRAM_ID.toBase58()}`
  );
  report.check(
    "setup",
    "SDK MAX_SQRT_PRICE",
    MAX_SQRT_PRICE.toString() === PROGRAM_MAX_SQRT_PRICE,
    `${MAX_SQRT_PRICE.toString()} (program source: ${PROGRAM_MAX_SQRT_PRICE})`
  );

  const devnet = await readProgram(connection, DAMM_V2_PROGRAM_ID);
  const deployed =
    devnet !== null &&
    devnet.executable &&
    devnet.owner.equals(BPF_UPGRADEABLE_LOADER);
  report.check(
    "setup",
    "DAMM v2 deployed on devnet",
    deployed,
    deployed
      ? "executable, upgradeable loader"
      : "program or program data missing"
  );
  if (devnet) {
    const time = await connection
      .getBlockTime(Number(devnet.lastDeploySlot))
      .catch(() => null);
    report.info(
      "setup",
      "devnet deployment",
      `last deployed at slot ${devnet.lastDeploySlot}${time ? ` (${new Date(time * 1000).toISOString().slice(0, 10)})` : ""}, ELF ${devnet.elfBytes} bytes, sha256 ${devnet.elfSha256.slice(0, 16)}…`
    );
  }

  const idl = await readOnchainIdlVersion(connection, DAMM_V2_PROGRAM_ID).catch(
    () => ({ address: null, version: null })
  );
  report.info(
    "setup",
    "IDL versions",
    `SDK bundles cp_amm ${CpAmmIdl.metadata.version}; devnet on-chain IDL: ${idl.version ?? "not published"}` +
      (idl.version && idl.version !== CpAmmIdl.metadata.version
        ? " (the IDL account is often not updated on deploys; the changelog lists no layout change for the instructions these scripts use)"
        : "")
  );

  // Devnet results only carry over if devnet runs the mainnet binary.
  let mainnet: ProgramInfo | null = null;
  try {
    mainnet = await withTimeout(
      readProgram(
        new Connection(MAINNET_RPC_URL, "confirmed"),
        DAMM_V2_PROGRAM_ID
      ),
      90_000,
      "mainnet read"
    );
  } catch (e) {
    report.info(
      "setup",
      "devnet vs mainnet binary",
      `couldn't read mainnet: ${e instanceof Error ? e.message : e}`
    );
  }
  if (devnet && mainnet) {
    if (devnet.elfSha256 === mainnet.elfSha256) {
      report.check(
        "setup",
        "devnet vs mainnet binary",
        true,
        "same ELF hash: devnet results apply to mainnet"
      );
    } else {
      const time = await new Connection(MAINNET_RPC_URL)
        .getBlockTime(Number(mainnet.lastDeploySlot))
        .catch(() => null);
      report.info(
        "setup",
        "devnet vs mainnet binary",
        `DIFFERENT builds (mainnet last deployed at slot ${mainnet.lastDeploySlot}${time ? `, ${new Date(time * 1000).toISOString().slice(0, 10)}` : ""}, sha256 ${mainnet.elfSha256.slice(0, 16)}…). Re-check key results on a mainnet fork before relying on them.`
      );
    }
  }

  const wsol = await connection.getAccountInfo(NATIVE_MINT);
  report.check(
    "setup",
    "WSOL mint",
    wsol !== null && wsol.owner.equals(TOKEN_PROGRAM_ID),
    `${NATIVE_MINT.toBase58()} (classic SPL Token)`
  );

  report.finish({
    wallets,
    sdk: { version, idlVersion: CpAmmIdl.metadata.version },
    devnetProgram: devnet,
    mainnetProgram: mainnet,
    onchainIdl: idl,
  });
});
