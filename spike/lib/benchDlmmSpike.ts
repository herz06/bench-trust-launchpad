/**
 * The DLMM Pro test program (`spike/dlmm-program`, scripts/21-dlmm-pro-program.ts)
 * from TypeScript: its addresses and its instructions.
 *
 * Instructions are put together from the IDL that `anchor build` writes
 * (`spike/dlmm-program/target/idl/bench_dlmm_spike.json`): the accounts in
 * its order with its writable and signer flags, the data as Anchor encodes
 * it (discriminator, then Borsh). The DLMM Pro addresses come from Meteora's
 * SDK.
 */
import fs from "fs";
import path from "path";
import {
  derivePosition,
  findNftAccount,
  deriveLimitOrder,
} from "@meteora-ag/dlmm-pro-sdk";
import {
  AccountMeta,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import { ClientData, encodeClientData } from "./passkey";

export const DLMM_PROGRAM_DIR = path.resolve(__dirname, "..", "dlmm-program");
const IDL_PATH = path.join(
  DLMM_PROGRAM_DIR,
  "target",
  "idl",
  "bench_dlmm_spike.json"
);
export const PROGRAM_SO = path.join(
  DLMM_PROGRAM_DIR,
  "target",
  "deploy",
  "bench_dlmm_spike.so"
);

interface IdlAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
}
interface IdlInstruction {
  name: string;
  discriminator: number[];
  accounts: IdlAccount[];
}
interface Idl {
  address: string;
  instructions: IdlInstruction[];
}

let idlCache: Idl | null = null;
/** The test program's IDL, as `anchor build` wrote it. */
export function idl(): Idl {
  if (!idlCache) idlCache = JSON.parse(fs.readFileSync(IDL_PATH, "utf8"));
  return idlCache!;
}

/** The test program's address: the IDL's (its keypair in target/deploy). */
export function programId(): PublicKey {
  return new PublicKey(idl().address);
}

const seed = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[], program: PublicKey) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

/** The program's own addresses for a token (`owner`'s, with `mint`). */
export interface SpikeAddresses {
  tokenState: PublicKey;
  tokenVault: PublicKey;
  saleVault: PublicKey;
  launchRecord: PublicKey;
  launchPayer: PublicKey;
  launchWsol: PublicKey;
  launchTokens: PublicKey;
  payoutVault: PublicKey;
  pullWsol: PublicKey;
  pullKeys: PublicKey;
  benchFees: PublicKey;
  poolCreator: PublicKey;
  /** The NFT mints at program addresses (used when no one-time key is given). */
  positionNftMint: PublicKey;
  orderNftMint: PublicKey;
}

export function spikeAddresses(
  program: PublicKey,
  mint: PublicKey,
  owner: PublicKey
): SpikeAddresses {
  const m = mint.toBuffer();
  return {
    tokenState: pda([seed("token_state"), owner.toBuffer()], program),
    tokenVault: pda([seed("token_vault"), m], program),
    saleVault: pda([seed("sale_vault"), m], program),
    launchRecord: pda([seed("launch"), m], program),
    launchPayer: pda([seed("launch_payer"), m], program),
    launchWsol: pda([seed("launch_wsol"), m], program),
    launchTokens: pda([seed("launch_tokens"), m], program),
    payoutVault: pda([seed("payout_vault"), m], program),
    pullWsol: pda([seed("pull_wsol"), m], program),
    pullKeys: pda([seed("pull_keys"), owner.toBuffer()], program),
    benchFees: pda([seed("bench_fees")], program),
    poolCreator: pda([seed("dlmm_pool_creator")], program),
    positionNftMint: pda([seed("position_nft_mint"), m], program),
    orderNftMint: pda([seed("order_nft_mint"), m], program),
  };
}

/** The position's accounts for an NFT mint owned by `tokenState`. */
export function positionAccounts(nftMint: PublicKey, tokenState: PublicKey) {
  return {
    position: derivePosition(nftMint),
    nftAccount: findNftAccount(nftMint, tokenState),
  };
}

/** The buy order's accounts for an NFT mint owned by `tokenState`. */
export function orderAccounts(nftMint: PublicKey, tokenState: PublicKey) {
  return {
    limitOrder: deriveLimitOrder(nftMint),
    nftAccount: findNftAccount(nftMint, tokenState),
  };
}

/**
 * An instruction of the test program: `accounts` by their IDL names, in the
 * IDL's order and with its flags. `signers` names accounts that sign although
 * the IDL doesn't say so (an NFT mint given as a one-time key).
 */
export function spikeInstruction(
  name: string,
  accounts: Record<string, PublicKey>,
  args: Buffer,
  options: { signers?: string[]; remaining?: AccountMeta[] } = {}
): TransactionInstruction {
  const ix = idl().instructions.find((i) => i.name === name);
  if (!ix) throw new Error(`The test program has no instruction ${name}`);
  const keys: AccountMeta[] = ix.accounts.map((a) => {
    const pubkey = accounts[a.name];
    if (!pubkey) throw new Error(`${name}: account ${a.name} is missing`);
    return {
      pubkey,
      isWritable: !!a.writable,
      isSigner: !!a.signer || (options.signers ?? []).includes(a.name),
    };
  });
  return new TransactionInstruction({
    programId: programId(),
    keys: [...keys, ...(options.remaining ?? [])],
    data: Buffer.concat([Buffer.from(ix.discriminator), args]),
  });
}

// ------------------------------------------------------------- argument data

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const i64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(v);
  return b;
};
const i32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v);
  return b;
};
const bytes = (v: Buffer) =>
  Buffer.concat([u64(BigInt(v.length)).subarray(0, 4), v]);

export enum LaunchStage {
  All = 0,
  CreatePool = 1,
  FillAndBuy = 2,
}
export enum PoolKind {
  LaunchPool = 0,
  Config = 1,
}

export interface LaunchArgs {
  stage: LaunchStage;
  kind: PoolKind;
  rentBudget: bigint;
  presaleTotal: bigint;
  /** DLMM Pro's `InitializePoolWithDynamicParameters`, Borsh-encoded by the SDK's coder. */
  poolParameters: Buffer;
  tickLower: number;
  tickUpper: number;
  orderLamports: bigint;
}

export function launchArgs(a: LaunchArgs): Buffer {
  return Buffer.concat([
    Buffer.from([a.stage, a.kind]),
    u64(a.rentBudget),
    u64(a.presaleTotal),
    bytes(a.poolParameters),
    i32(a.tickLower),
    i32(a.tickUpper),
    u64(a.orderLamports),
  ]);
}

export function registerPullKeyArgs(
  key: Buffer,
  expiresAt: bigint,
  clientData: ClientData
): Buffer {
  if (key.length !== 33) throw new Error("A pull key is 33 bytes");
  return Buffer.concat([key, i64(expiresAt), encodeClientData(clientData)]);
}

export function pullArgs(expiresAt: bigint, clientData: ClientData): Buffer {
  return Buffer.concat([i64(expiresAt), encodeClientData(clientData)]);
}

export { SYSVAR_INSTRUCTIONS_PUBKEY };
