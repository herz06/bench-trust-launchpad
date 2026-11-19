import fs from "fs";
import path from "path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
} from "@solana/web3.js";

export const SPIKE_DIR = path.resolve(__dirname, "..");
export const KEYS_DIR = path.join(SPIKE_DIR, ".keys");
export const RESULTS_DIR = path.join(SPIKE_DIR, "results");

export const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";

/**
 * Whether an RPC URL may be written out as it is: Solana's own public
 * endpoints and a local chain, and nothing else. A provider's URL can carry
 * its key in the query string, in the path or in the host name, so no
 * pattern tells a keyed one apart.
 */
export function isPublicRpcUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    return false;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return false;
  return [
    "127.0.0.1",
    "localhost",
    "api.devnet.solana.com",
    "api.testnet.solana.com",
    "api.mainnet-beta.solana.com",
  ].includes(parsed.hostname);
}
/**
 * How results files and messages name an RPC (since 2026-11-19): a public
 * one or a local chain by its URL, any other by its provider's domain alone,
 * the last two labels of its host. So a provider's RPC with its key, such as
 * Bench's Helius RPC in `.env.local`, can be used here: its key is never
 * written down or printed.
 */
export function rpcLabel(url: string): string {
  if (isPublicRpcUrl(url)) return url;
  try {
    const labels = new URL(url).hostname.split(".");
    return `a provider's RPC (${labels.slice(-2).join(".")})`;
  } catch {
    return "an RPC";
  }
}

export const MAINNET_RPC_URL =
  process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";

export const DEVNET_GENESIS_HASH =
  "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

/** DAMM v2 program, same address on devnet and mainnet (docs/damm-v2.md). */
export const DAMM_V2_PROGRAM_ID = new PublicKey(
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"
);

/**
 * Test wallets. Only `payer` needs funding; scripts top up the others from it.
 * The stand-ins exist until Bench's program does.
 */
export const ROLES = ["payer", "owner", "holder", "outsider", "bench"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_INFO: Record<Role, string> = {
  payer:
    "pays rent and fees (stands in for bench_payer); the only wallet to fund",
  owner:
    "owns the position and holds the vault tokens (stands in for the program PDA)",
  holder: "trader who buys and sells",
  outsider: "adds outside liquidity",
  bench: "Bench treasury and referral receiver",
};

/** Connects to RPC_URL and refuses to continue unless it is devnet. */
export async function connectDevnet(): Promise<Connection> {
  const connection = new Connection(RPC_URL, "confirmed");
  const genesis = await connection.getGenesisHash();
  if (genesis !== DEVNET_GENESIS_HASH) {
    throw new Error(
      `RPC_URL (${rpcLabel(RPC_URL)}) is not devnet (genesis ${genesis}). These scripts only run on devnet.`
    );
  }
  return connection;
}

export const MAINNET_GENESIS_HASH =
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Where a script that may also run on a local fork is running. */
export type Cluster = "devnet" | "mainnet-fork";

/** Whether an RPC URL is this machine's own (a local chain or fork). */
export function isLocalRpcUrl(url: string): boolean {
  try {
    return ["127.0.0.1", "localhost"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Connects to RPC_URL and says which of the two it is: devnet, or a local
 * fork of mainnet (Surfpool reports the genesis hash of the cluster it
 * forks). Mainnet itself, any other cluster and a fork that isn't on this
 * machine are refused: a script that sends transactions must never reach
 * real mainnet.
 */
export async function connectDevnetOrLocalFork(): Promise<{
  connection: Connection;
  cluster: Cluster;
}> {
  const connection = new Connection(RPC_URL, "confirmed");
  const genesis = await connection.getGenesisHash();
  if (genesis === DEVNET_GENESIS_HASH) return { connection, cluster: "devnet" };
  if (genesis === MAINNET_GENESIS_HASH && isLocalRpcUrl(RPC_URL)) {
    return { connection, cluster: "mainnet-fork" };
  }
  throw new Error(
    `RPC_URL (${rpcLabel(RPC_URL)}) is neither devnet nor a local fork of mainnet (genesis ${genesis}).`
  );
}

export function keypairPath(role: Role): string {
  return path.join(KEYS_DIR, `${role}-keypair.json`);
}

/** Loads a role's keypair, creating it if missing. Never prints the secret key. */
export function loadOrCreateKeypair(role: Role): {
  keypair: Keypair;
  created: boolean;
} {
  const file = keypairPath(role);
  if (fs.existsSync(file)) {
    return { keypair: readKeypair(file), created: false };
  }
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const keypair = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(keypair.secretKey)), {
    mode: 0o600,
    flag: "wx",
  });
  return { keypair, created: true };
}

/** Loads a role's keypair; fails if 00-setup hasn't created it yet. */
export function loadKeypair(role: Role): Keypair {
  const file = keypairPath(role);
  if (!fs.existsSync(file)) {
    throw new Error(`Missing ${file}. Run scripts/00-setup.ts first.`);
  }
  return readKeypair(file);
}

export function loadWallets(): Record<Role, Keypair> {
  return Object.fromEntries(ROLES.map((r) => [r, loadKeypair(r)])) as Record<
    Role,
    Keypair
  >;
}

function readKeypair(file: string): Keypair {
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")));
  return Keypair.fromSecretKey(secret);
}

export const toSol = (lamports: number | bigint): number =>
  Number(lamports) / LAMPORTS_PER_SOL;

export const solscanTx = (signature: string): string =>
  `https://solscan.io/tx/${signature}?cluster=devnet`;

export const solscanAccount = (address: PublicKey | string): string =>
  `https://solscan.io/account/${address.toString()}?cluster=devnet`;

/** Requests a devnet airdrop and waits for confirmation. Faucet limits make failures common. */
export async function tryAirdrop(
  connection: Connection,
  to: PublicKey,
  sol: number
): Promise<{ ok: true; signature: string } | { ok: false; error: string }> {
  try {
    const signature = await connection.requestAirdrop(
      to,
      Math.round(sol * LAMPORTS_PER_SOL)
    );
    const latest = await connection.getLatestBlockhash("confirmed");
    const result = await connection.confirmTransaction(
      { signature, ...latest },
      "confirmed"
    );
    if (result.value.err) {
      return { ok: false, error: JSON.stringify(result.value.err) };
    }
    return { ok: true, signature };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
