/**
 * 24-dlmm-surfnet
 *
 * What Bench's program did on a local chain, held against Meteora's SDK
 * (`@meteora-ag/dlmm-pro-sdk`, pinned in spike/).
 *
 * The chain is a local Surfpool (RPC_URL, by default http://127.0.0.1:8897;
 * any address but this machine's is refused) running mainnet's DLMM Pro
 * build (the program tests' fixture, held to it byte for byte) and Bench's
 * program, on which the DLMM Pro end-to-end tests (tests/dlmm-e2e/) ran:
 * launches in one transaction and in two, strangers' first steps and a
 * stranger's bitmap extension, buys, fee claims, pulls. Script 23 holds a
 * record made in LiteSVM against the SDK; this one reads the chain as it is
 * when it runs:
 *
 * 1. the calls: every transaction of Bench's program, and in it every call
 *    one of its DLMM Pro instructions (dlmm_create_pool, dlmm_launch,
 *    dlmm_withdraw_all, dlmm_claim_fees, dlmm_collect_fees) made into DLMM
 *    Pro: (a) decoded and named by the SDK's interface, in the order script
 *    23 expects for the instruction, its arguments read in full; (b) every
 *    account the SDK derives or the interface file fixes in its place,
 *    every other one Bench's own (its seeds) or the token's; (c) the SDK's
 *    own instruction built for the call and compared byte for byte;
 * 2. the pools: every pool Bench's DLMM Pro records name decodes with the
 *    SDK's decoders as a pool Bench creates and stands where its history on
 *    the chain says; and for buys and sales of several sizes on its state
 *    now, the SDK's own quote is what DLMM Pro does when the same swap is
 *    simulated.
 *
 * What a call should be depends on where the pool stood before the
 * instruction: a pull on the floor only claims, and a pull's sale is the
 * lesser of the template's and half the vault. The chain keeps no old
 * accounts, so the script replays each pool's history: every transaction
 * that touched the pool, oldest first, read through DLMM Pro's own events
 * (each swap says where it began and ended; each deposit, removal and claim
 * the price it saw and the liquidity it moved) and the creation of its
 * bitmap extension. The history has to link up and to end where the pool
 * is now. The pool before each of Bench's instructions is taken from it,
 * and the vault's tokens before a pull from the transaction's own record of
 * its token balances.
 *
 * What the chain doesn't say, and what stands in for it:
 * - the pool's static facts for the SDK's builders (tick spacing, mints,
 *   reserves, token flags): the pool as it is now, which nothing changes;
 *   whether it had a bitmap extension then: its history;
 * - a pool's fee step, which Bench's record of the pool doesn't keep: the
 *   settings' step, for a pool on the settings' floor (Bench's rule allows
 *   one step per floor, `is_fee_step`); a pool on another floor is counted
 *   apart;
 * - the amounts and tick arrays that only an instruction's own run decides
 *   (the tick arrays of a swap inside an instruction, the tokens a pull puts
 *   back): the SDK's instruction is built with the call's own, and counted
 *   apart from the ones built from the chain alone.
 *
 * Nothing is sent. The trades are simulated (signatures not checked, the
 * blockhash replaced) as a wallet of the tests that holds SOL, and the
 * token for a sale: one transaction that creates its token and wrapped-SOL
 * accounts, wraps the SOL and swaps with the SDK's own instruction, as any
 * wallet would. What the swap did is read from DLMM Pro's swap event among
 * the simulation's calls and from the accounts the simulation returns. No
 * key is read.
 *
 * It prints one line for each group of checks and writes the counts to
 * spike/results/24-dlmm-surfnet.json: no address, time, path or URL, so the
 * same on every run over the same chain. Any failed check ends it with exit
 * code 1. Two differences are known and explained; they are printed in full
 * under DIFFERENCES and don't fail the run, each told by its exact shape
 * (anything else fails):
 * - script 23's: Bench names a pool's bitmap extension in every call that
 *   takes one once a stranger has created it, where the SDK's builders for
 *   liquidity and orders name it only for a tick array outside the pool's
 *   own bitmap (told to name it, the SDK builds the same instruction);
 * - a pool whose access rule a test marked as reached by hand (a surfnet
 *   cheat code, tests/dlmm-e2e/pull.e2e.test.ts), which no swap in its
 *   history came near. The owner's claim of such a pool pays what waits and
 *   calls nothing in DLMM Pro (docs/dlmm-pro.md, section 2, item 6): a claim
 *   without calls is held to its pool carrying that mark.
 *
 * Run (from spike/, with the surfnet up):
 *   RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/24-dlmm-surfnet.ts
 *
 * A cluster's own state (docs/docs-index.md, step 12, On devnet): a surfnet
 * that forks the cluster, with nothing run on it, answers with the cluster's
 * accounts and its transactions, so the same checks then hold what Bench's
 * program did on the cluster itself. OWN_STATE names such a run (for
 * example `devnet-2026-11-24`); its counts go to a file of that name, beside
 * the ones of the chains the tests left:
 *   OWN_STATE=devnet-2026-11-24 DLMM_PRO_SO=<the cluster's DLMM Pro build> \
 *     RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/24-dlmm-surfnet.ts
 */
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import BN from "bn.js";
import { utils } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  Connection,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type AccountInfo,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  DLMM_PRO_PROGRAM_ID,
  DlmmProClient,
  DlmmProIDL,
  MAX_BASIS_POINT,
  MAX_TICK_ID,
  MM_LAUNCH_POOL_PROTOCOL_FEE_BPS,
  PoolError,
  PoolErrorCode,
  PoolType,
  bondingCurveActivationParameters,
  decodePoolExtensionsFromData,
  decodePositionsFromData,
  decodeTicksFromData,
  deriveLaunchPool,
  deriveLimitOrder,
  deriveOracle,
  derivePoolAuthority,
  derivePosition,
  deriveReserve,
  deriveTickArray,
  deriveTickArrayBitmapExtension,
  encodeMarketCapSchedulerBaseFeeData,
  findNftAccount,
  getAmountsFromLiquidity,
  getLiquidityFromAmounts,
  getSqrtPriceFromTickId,
  getTokenProgram,
  liquidityBitmap,
  openActivationParameters,
  tickArraysForRanges,
  tickArraysForSwap,
  tickArraysForTickIds,
  tickIdFromSqrtPrice,
  tickIndexFromId,
  type DecodedPoolExtensions,
  type DecodedPosition,
  type DecodedTick,
  type Pool,
  type PositionArray,
  type QuoteExactInResult,
  type TickArray,
  type TickArrayBitmapExtension,
} from "@meteora-ag/dlmm-pro-sdk";

const SDK_VERSION = "0.1.3";

const REPO = path.resolve(__dirname, "..", "..");
const INTERFACE_FILE = path.join(REPO, "anchor", "idls", "dlmm_pro.json");
/**
 * The DLMM Pro build the surfnet must run: mainnet's, which an offline
 * surfnet is given (scripts/lib/surfnet.ts), or the one DLMM_PRO_SO names,
 * for a surfnet that forks another cluster (devnet runs another build:
 * docs/dlmm-pro.md, section 2, item 6). Such a run writes its counts to a
 * file of its own, named after the build's hash.
 */
const OTHER_BUILD = process.env.DLMM_PRO_SO;
const FIXTURE_FILE = OTHER_BUILD
  ? path.resolve(OTHER_BUILD)
  : path.join(
      REPO,
      ...["anchor", "programs", "bench", "tests", "fixtures", "dlmm_pro.so"]
    );
/**
 * The name of a run over a cluster's own state: a surfnet that forks the
 * cluster with nothing run on it. Lower-case letters, digits and hyphens,
 * since it becomes part of the result file's name.
 */
const OWN_STATE = ownStateName(process.env.OWN_STATE);
function ownStateName(name: string | undefined): string | undefined {
  if (name === undefined || name === "") return undefined;
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name))
    throw new Error(
      "OWN_STATE must be a short name of lower-case letters, digits and hyphens, for example devnet-2026-11-24"
    );
  return name;
}
const resultFileFor = (programSha256: string) =>
  path.join(
    REPO,
    "spike",
    "results",
    OWN_STATE
      ? `24-dlmm-surfnet-${OWN_STATE}.json`
      : OTHER_BUILD
        ? `24-dlmm-surfnet-${programSha256.slice(0, 8)}.json`
        : "24-dlmm-surfnet.json"
  );

// -------------------------------------------------------------- the chain

/**
 * The chain's address: this machine only. Anything else is refused before a
 * single request, so no other network is ever reached.
 */
function onlyThisMachine(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("RPC_URL isn't an address");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  )
    throw new Error(
      "RPC_URL must be http://127.0.0.1:<port>: this script reads a local surfnet and nothing else"
    );
  return `http://127.0.0.1:${parsed.port}`;
}

const CHAIN = onlyThisMachine(process.env.RPC_URL ?? "http://127.0.0.1:8897");

/** One JSON-RPC request to the surfnet. */
let REQUESTS = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  REQUESTS++;
  const response = await fetch(CHAIN, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: REQUESTS, method, params }),
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const body = (await response.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

/** An account as the chain returns it. */
interface Raw {
  address: PublicKey;
  owner: PublicKey;
  lamports: bigint;
  data: Buffer;
  executable: boolean;
}

interface RpcAccount {
  lamports: number;
  owner: string;
  data: [string, string];
  executable: boolean;
}

const rawOf = (address: PublicKey, value: RpcAccount): Raw => ({
  address,
  owner: new PublicKey(value.owner),
  lamports: BigInt(value.lamports),
  data: Buffer.from(value.data[0], "base64"),
  executable: value.executable,
});

/** Accounts at one read, with the slot the chain read them at (the lowest, if it took several requests). */
async function accountsOf(
  addresses: PublicKey[]
): Promise<{ slot: number; found: (Raw | null)[] }> {
  const found: (Raw | null)[] = [];
  let slot = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const read = await rpc<{
      context: { slot: number };
      value: (RpcAccount | null)[];
    }>("getMultipleAccounts", [
      chunk.map((address) => address.toBase58()),
      { encoding: "base64", commitment: "confirmed" },
    ]);
    slot = Math.min(slot, read.context.slot);
    read.value.forEach((value, n) =>
      found.push(value ? rawOf(chunk[n], value) : null)
    );
  }
  return { slot, found };
}

async function accountOf(address: PublicKey): Promise<Raw | null> {
  return (await accountsOf([address])).found[0];
}

/** Every account of a program that passes the filters. */
async function programAccounts(
  program: PublicKey,
  filters: unknown[]
): Promise<Raw[]> {
  const found = await rpc<{ pubkey: string; account: RpcAccount }[]>(
    "getProgramAccounts",
    [
      program.toBase58(),
      { encoding: "base64", commitment: "confirmed", filters },
    ]
  );
  return found.map(({ pubkey, account }) =>
    rawOf(new PublicKey(pubkey), account)
  );
}

/** A signature as `getSignaturesForAddress` lists it. */
interface Listed {
  signature: string;
  slot: number;
  err: unknown;
}

/** Every transaction that names an address, oldest first. */
async function signaturesOf(address: PublicKey): Promise<Listed[]> {
  const all: Listed[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await rpc<Listed[]>("getSignaturesForAddress", [
      address.toBase58(),
      { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) },
    ]);
    all.push(...page);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  return all.reverse();
}

/** An instruction as `getTransaction` returns it in the "json" encoding. */
interface RawInstruction {
  programIdIndex: number;
  accounts: number[];
  data: string;
  stackHeight?: number | null;
}

interface TokenBalance {
  accountIndex: number;
  mint: string;
  uiTokenAmount: { amount: string };
}

interface RawTransaction {
  slot: number;
  version: number | "legacy";
  transaction: {
    signatures: string[];
    message: { accountKeys: string[]; instructions: RawInstruction[] };
  };
  meta: {
    err: unknown;
    innerInstructions?: { index: number; instructions: RawInstruction[] }[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
    preTokenBalances?: TokenBalance[];
  } | null;
}

const TRANSACTIONS = new Map<string, RawTransaction | null>();

/** A transaction, version 1 included, with its calls. Read once. */
async function transactionOf(
  signature: string
): Promise<RawTransaction | null> {
  if (!TRANSACTIONS.has(signature))
    TRANSACTIONS.set(
      signature,
      await rpc<RawTransaction | null>("getTransaction", [
        signature,
        {
          encoding: "json",
          commitment: "confirmed",
          maxSupportedTransactionVersion: 1,
        },
      ])
    );
  return TRANSACTIONS.get(signature) ?? null;
}

const bs58 = utils.bytes.bs58;

/** One instruction of a transaction, in the order it ran: the top level and every call inside, with its depth. */
interface Step {
  /** "3" for the fourth top-level instruction, "3.7" for its eighth call inside. */
  index: string;
  height: number;
  top: number;
  program: string;
  accounts: string[];
  data: Buffer;
}

/** A transaction's instructions in the order they ran. */
function stepsOf(tx: RawTransaction): Step[] {
  const keys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
  const step = (
    index: string,
    height: number,
    top: number,
    ix: RawInstruction
  ): Step => ({
    index,
    height,
    top,
    program: keys[ix.programIdIndex],
    accounts: ix.accounts.map((n) => keys[n]),
    data: Buffer.from(bs58.decode(ix.data)),
  });
  const steps: Step[] = [];
  for (const [i, ix] of tx.transaction.message.instructions.entries()) {
    steps.push(step(String(i), 1, i, ix));
    const inner = (tx.meta?.innerInstructions ?? []).find(
      (entry) => entry.index === i
    );
    for (const [j, call] of (inner?.instructions ?? []).entries()) {
      if (typeof call.stackHeight !== "number")
        throw new Error("the chain doesn't say how deep each call ran");
      steps.push(step(`${i}.${j}`, call.stackHeight, i, call));
    }
  }
  return steps;
}

/** The calls an instruction made itself: one level below it, until it ends. */
function callsOf(steps: Step[], at: number): Step[] {
  const parent = steps[at];
  const calls: Step[] = [];
  for (let n = at + 1; n < steps.length; n++) {
    const step = steps[n];
    if (step.top !== parent.top || step.height <= parent.height) break;
    if (step.height === parent.height + 1) calls.push(step);
  }
  return calls;
}

/** A token account's base units before the transaction, as its own record of token balances has them. */
function tokensBefore(tx: RawTransaction, account: PublicKey): bigint | null {
  const index = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ].indexOf(account.toBase58());
  if (index < 0) return null;
  const entry = (tx.meta?.preTokenBalances ?? []).find(
    (balance) => balance.accountIndex === index
  );
  return entry ? BigInt(entry.uiTokenAmount.amount) : 0n;
}

// ------------------------------------------------------ Bench's own part
//
// What Bench's program brings to its calls and the SDK can't know, from the
// program's source: its address, its seeds, the accounts of its DLMM Pro
// instructions in their order (anchor/programs/bench/src/instructions/dlmm/,
// as app/generated/bench reads them) and the layouts of its accounts.

const BENCH_PROGRAM = new PublicKey(
  "5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t"
);

/** Bench's program addresses, by their seeds (anchor/programs/bench/src/lib.rs). */
function benchAddress(seed: string, ...keys: PublicKey[]): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...keys.map((key) => key.toBuffer())],
    BENCH_PROGRAM
  )[0];
}
function benchAddressWithBump(
  seed: string,
  ...keys: PublicKey[]
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...keys.map((key) => key.toBuffer())],
    BENCH_PROGRAM
  );
}

/** Anchor's first 8 bytes of an instruction or an account. */
const anchorDiscriminator = (namespace: string, name: string): Buffer =>
  createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);

/** Bench's five DLMM Pro instructions and their accounts, in order. */
const BENCH_ACCOUNTS = {
  dlmm_create_pool: [
    "payer",
    "dlmm_settings",
    "token_state",
    "dlmm_pool",
    "mint",
    "wsol_mint",
    "launch_payer",
    "token_vault",
    "launch_tokens",
    "launch_wsol",
    "position_nft_mint",
    "position_nft_account",
    "position",
    "pool",
    "oracle",
    "reserve_x",
    "reserve_y",
    "tick_array_lower",
    "tick_array_upper",
    "pool_authority",
    "dlmm_event_authority",
    "dlmm_program",
    "token_program",
    "token_2022_program",
    "associated_token_program",
    "system_program",
    "event_authority",
    "program",
  ],
  dlmm_launch: [
    "payer",
    "token_state",
    "dlmm_pool",
    "launch_record",
    "mint",
    "wsol_mint",
    "token_vault",
    "sale_vault",
    "payout_vault",
    "launch_payer",
    "launch_wsol",
    "pool",
    "oracle",
    "reserve_x",
    "reserve_y",
    "position",
    "position_nft_account",
    "tick_array_lower",
    "tick_array_upper",
    "bitmap_extension",
    "pool_authority",
    "dlmm_event_authority",
    "dlmm_program",
    "memo_program",
    "token_program",
    "system_program",
    "event_authority",
    "program",
  ],
  dlmm_withdraw_all: [
    "payer",
    "owner",
    "global",
    "pull_keys",
    "token_state",
    "launch_record",
    "dlmm_pool",
    "mint",
    "wsol_mint",
    "token_vault",
    "sale_vault",
    "pull_wsol",
    "bench_fees",
    "pool",
    "oracle",
    "reserve_x",
    "reserve_y",
    "position",
    "position_nft_account",
    "tick_array_lower",
    "tick_array_upper",
    "bitmap_extension",
    "order_nft_mint",
    "order_nft_account",
    "limit_order",
    "pool_authority",
    "dlmm_event_authority",
    "dlmm_program",
    "memo_program",
    "token_program",
    "token_2022_program",
    "associated_token_program",
    "system_program",
    "instructions",
    "event_authority",
    "program",
  ],
  dlmm_claim_fees: [
    "payer",
    "owner",
    "token_state",
    "launch_record",
    "dlmm_pool",
    "mint",
    "wsol_mint",
    "token_vault",
    "sale_vault",
    "pull_wsol",
    "bench_fees",
    "pool",
    "reserve_x",
    "reserve_y",
    "position",
    "position_nft_account",
    "tick_array_lower",
    "tick_array_upper",
    "pool_authority",
    "dlmm_event_authority",
    "dlmm_program",
    "memo_program",
    "token_program",
    "system_program",
    "event_authority",
    "program",
  ],
  dlmm_collect_fees: [
    "payer",
    "token_state",
    "launch_record",
    "dlmm_pool",
    "mint",
    "wsol_mint",
    "token_vault",
    "sale_vault",
    "pull_wsol",
    "bench_fees",
    "pool",
    "reserve_x",
    "reserve_y",
    "position",
    "position_nft_account",
    "tick_array_lower",
    "tick_array_upper",
    "pool_authority",
    "dlmm_event_authority",
    "dlmm_program",
    "memo_program",
    "token_program",
    "system_program",
    "event_authority",
    "program",
  ],
} as const;
type BenchDlmm = keyof typeof BENCH_ACCOUNTS;
const BENCH_DLMM = Object.keys(BENCH_ACCOUNTS) as BenchDlmm[];
/**
 * The two launch steps as step 12's first release took them (devnet from
 * 2026-11-24, 21:03 UTC, until the second release's upgrade): the global
 * settings second, every account after them one place later. Devnet's
 * history keeps the launches made then (TT 35 and TT 36 among them), and a
 * surfnet that forks devnet answers with them; the app reads both layouts
 * too (app/lib/dlmm/launch-steps.ts).
 */
const RELEASE_A_ACCOUNTS: Partial<Record<BenchDlmm, readonly string[]>> = {
  dlmm_create_pool: [
    BENCH_ACCOUNTS.dlmm_create_pool[0],
    "global",
    ...BENCH_ACCOUNTS.dlmm_create_pool.slice(1),
  ],
  dlmm_launch: [
    BENCH_ACCOUNTS.dlmm_launch[0],
    "global",
    ...BENCH_ACCOUNTS.dlmm_launch.slice(1),
  ],
};
/** The accounts a step of Bench's names, in the order of the build that ran it. */
function layoutOf(step: Step, name: BenchDlmm): readonly string[] {
  const old = RELEASE_A_ACCOUNTS[name];
  return old && step.accounts.length === old.length
    ? old
    : BENCH_ACCOUNTS[name];
}
const BENCH_BY_DISCRIMINATOR = new Map(
  BENCH_DLMM.map((name) => [
    anchorDiscriminator("global", name).toString("hex"),
    name,
  ])
);

/**
 * Bench's layouts above, held to the client generated from the program's
 * interface (app/generated/bench): each instruction's first 8 bytes and its
 * accounts in order, the first 8 bytes and the size of a DLMM Pro record,
 * and the size and the fields of the DLMM Pro settings. Copied by hand
 * here, so a change in the program stops the script instead of misreading
 * the chain.
 */
function holdToTheGeneratedClient(): void {
  const generated = path.join(REPO, "app", "generated", "bench");
  const bytesIn = (source: string, constant: string): string => {
    const found = new RegExp(
      `${constant}[^=]*=\\s*new Uint8Array\\(\\s*\\[([^\\]]*)\\]`
    ).exec(source);
    if (!found) throw new Error(`no ${constant} in the generated client`);
    return Buffer.from(
      found[1]
        .split(",")
        .map((byte) => byte.trim())
        .filter((byte) => byte !== "")
        .map(Number)
    ).toString("hex");
  };
  for (const name of BENCH_DLMM) {
    const file = camel(name);
    const source = fs.readFileSync(
      path.join(generated, "instructions", `${file}.ts`),
      "utf8"
    );
    const parse = /export function parse[A-Za-z]*Instruction[\s\S]*?\n}\n/.exec(
      source
    )?.[0];
    const accounts = [
      ...(parse ?? "").matchAll(
        /^\s*([A-Za-z0-9]+): getNext(?:Optional)?Account\(\)/gm
      ),
    ].map((match) => match[1]);
    if (
      bytesIn(source, `${name.toUpperCase()}_DISCRIMINATOR`) !==
        anchorDiscriminator("global", name).toString("hex") ||
      stable(accounts) !==
        stable((BENCH_ACCOUNTS[name] as readonly string[]).map(camel))
    )
      throw new Error(
        `${name} isn't what app/generated/bench says: its first bytes or its accounts changed`
      );
  }
  const record = fs.readFileSync(
    path.join(generated, "accounts", "dlmmPool.ts"),
    "utf8"
  );
  if (
    bytesIn(record, "DLMM_POOL_DISCRIMINATOR") !==
      POOL_RECORD_DISCRIMINATOR.toString("hex") ||
    !/getDlmmPoolSize\(\): number \{\s*return 413;/.test(record)
  )
    throw new Error(
      "Bench's DLMM Pro record isn't what app/generated/bench says"
    );
  const settings = fs.readFileSync(
    path.join(generated, "accounts", "dlmmSettings.ts"),
    "utf8"
  );
  const decoder = /export function getDlmmSettingsDecoder[\s\S]*?\n}\n/.exec(
    settings
  )?.[0];
  const fields = [...(decoder ?? "").matchAll(/^\s*\["([A-Za-z0-9]+)",/gm)].map(
    (match) => match[1]
  );
  if (
    !new RegExp(
      `getDlmmSettingsSize\\(\\): number \\{\\s*return ${SETTINGS_SIZE};`
    ).test(settings) ||
    stable(fields) !== stable(SETTINGS_FIELDS)
  )
    throw new Error(
      "Bench's DLMM Pro settings aren't what app/generated/bench says: their size or their fields changed"
    );
}

/** Where an instruction of Bench's names one of its accounts. */
function benchAccount(step: Step, name: BenchDlmm, account: string): string {
  const slot = layoutOf(step, name).indexOf(account);
  if (slot < 0) throw new Error(`${name} has no account ${account}`);
  return step.accounts[slot];
}

/** Which of Bench's DLMM Pro instructions a step is, if any. */
function benchInstruction(step: Step): BenchDlmm | null {
  if (step.program !== BENCH_PROGRAM.toBase58()) return null;
  return (
    BENCH_BY_DISCRIMINATOR.get(step.data.subarray(0, 8).toString("hex")) ?? null
  );
}

/** Every Bench token: 21,000,000 tokens of 6 decimals, all in its vault until its launch. */
const SUPPLY = 21_000_000_000_000n;
/** Bench's fee schedule (docs/fee-schedule.md): 1.5% falling by 0.06% in each of 19 steps, for good. */
const FEE = {
  baseFeeMode: 3,
  cliffFeeNumerator: 15_000_000n,
  reductionFactor: 600_000n,
  numberOfPeriod: 19,
  schedulerExpirationDuration: 0xffff_ffff,
};
/** A pull sells at most half the vault (`DROP_DIVISOR`). */
const DROP_DIVISOR = 2n;
/** The position is slot 0 of the program's position array. */
const SLOT_0 = liquidityBitmap([0]);

const u128At = (data: Buffer, offset: number): bigint =>
  data.readBigUInt64LE(offset) + (data.readBigUInt64LE(offset + 8) << 64n);
const keyAt = (data: Buffer, offset: number): PublicKey =>
  new PublicKey(data.subarray(offset, offset + 32));

/** Bench's record of a token's DLMM Pro pool, `["dlmm_pool", mint]` (state/dlmm_pool.rs, 413 bytes). */
interface PoolRecord {
  address: PublicKey;
  mint: PublicKey;
  pool: PublicKey;
  oracle: PublicKey;
  reserveX: PublicKey;
  reserveY: PublicKey;
  position: PublicKey;
  positionNftAccount: PublicKey;
  tickArrayLower: PublicKey;
  tickArrayUpper: PublicKey;
  floorSqrtPrice: bigint;
  floorTick: number;
  topTick: number;
  tickSpacing: number;
  orderLamports: bigint;
  orderSaleTokens: bigint;
  createdAt: bigint;
  bump: number;
  positionNftMintBump: number;
  orderNftMintBump: number;
  reservedIsZero: boolean;
}
const POOL_RECORD_SIZE = 413;
const POOL_RECORD_DISCRIMINATOR = anchorDiscriminator("account", "DlmmPool");

function decodePoolRecord(raw: Raw): PoolRecord {
  const d = raw.data;
  return {
    address: raw.address,
    mint: keyAt(d, 8),
    pool: keyAt(d, 40),
    oracle: keyAt(d, 72),
    reserveX: keyAt(d, 104),
    reserveY: keyAt(d, 136),
    position: keyAt(d, 168),
    positionNftAccount: keyAt(d, 200),
    tickArrayLower: keyAt(d, 232),
    tickArrayUpper: keyAt(d, 264),
    floorSqrtPrice: u128At(d, 296),
    floorTick: d.readInt32LE(312),
    topTick: d.readInt32LE(316),
    tickSpacing: d.readUInt16LE(320),
    orderLamports: d.readBigUInt64LE(322),
    orderSaleTokens: d.readBigUInt64LE(330),
    createdAt: d.readBigInt64LE(338),
    bump: d[346],
    positionNftMintBump: d[347],
    orderNftMintBump: d[348],
    reservedIsZero: d.subarray(349, 413).every((byte) => byte === 0),
  };
}

/** Bench's DLMM Pro settings, `["dlmm_settings"]` (state/dlmm_settings.rs, 143 bytes): the template, and no config. */
interface Settings {
  tickSpacing: number;
  floorTick: number;
  topTick: number;
  floorSqrtPrice: bigint;
  targetIncreaseBps: bigint;
  feeSqrtPriceStepBps: number;
  orderLamports: bigint;
  orderSaleTokens: bigint;
}

const SETTINGS_SIZE = 143;
/** Its fields in order, as app/generated/bench names them: the offsets below follow from them. */
const SETTINGS_FIELDS = [
  "discriminator",
  "startingMarketCap",
  "tickSpacing",
  "floorTick",
  "topTick",
  "floorSqrtPrice",
  "targetIncreaseBps",
  "feeSqrtPriceStepBps",
  "orderLamports",
  "orderSaleTokens",
  "floorArrayIndex",
  "topArrayIndex",
  "bump",
  "reserved",
];

function decodeSettings(data: Buffer): Settings {
  if (
    data.length !== SETTINGS_SIZE ||
    !data.subarray(0, 8).equals(anchorDiscriminator("account", "DlmmSettings"))
  )
    throw new Error("Bench's DLMM Pro settings don't read as such");
  // After the first 8 bytes and the starting market cap (a u64).
  return {
    tickSpacing: data.readUInt16LE(16),
    floorTick: data.readInt32LE(18),
    topTick: data.readInt32LE(22),
    floorSqrtPrice: u128At(data, 26),
    targetIncreaseBps: data.readBigUInt64LE(42),
    feeSqrtPriceStepBps: data.readUInt32LE(50),
    orderLamports: data.readBigUInt64LE(54),
    orderSaleTokens: data.readBigUInt64LE(62),
  };
}

/** A token's state, `["token_state", owner]` (state/token_state.rs, 152 bytes). */
interface TokenStateAccount {
  address: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
  presaleTotal: bigint;
}
const TOKEN_STATE_DISCRIMINATOR = anchorDiscriminator("account", "TokenState");

function decodeTokenState(raw: Raw): TokenStateAccount {
  return {
    address: raw.address,
    owner: keyAt(raw.data, 8),
    mint: keyAt(raw.data, 40),
    presaleTotal: raw.data.readBigUInt64LE(88),
  };
}

// ------------------------------------------------------------ small things

const bn = (value: bigint | number | string): BN => new BN(value.toString());
const big = (value: BN | bigint | number | string): bigint =>
  BigInt(value.toString());
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * Whether a value is an address. By what it can do, not by its class: the
 * SDK's own copy of web3.js makes keys of another `PublicKey` class than
 * this script's.
 */
function isKey(value: unknown): value is PublicKey {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toBase58?: unknown }).toBase58 === "function"
  );
}

/** Anything a check compares, as text. */
function text(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (BN.isBN(value)) return value.toString();
  if (isKey(value)) return value.toBase58();
  if (typeof value === "object") return stable(value);
  return String(value);
}

/** A value as plain data: numbers that may not fit a double as decimal strings, keys in base58. */
function plain(value: unknown): unknown {
  if (BN.isBN(value)) return value.toString();
  if (typeof value === "bigint") return value.toString();
  if (isKey(value)) return value.toBase58();
  if (Buffer.isBuffer(value)) return [...value];
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item)])
    );
  return value;
}

/** JSON with every object's keys in order, so that two equal values are equal text. */
function stable(value: unknown): string {
  const sorted = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(sorted)
      : item !== null && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, inner]) => [key, sorted(inner)])
          )
        : item;
  return JSON.stringify(sorted(plain(value)));
}

/** The SDK's name for what it threw; anything else is a fault of this script. */
function refusal(error: unknown): PoolError {
  if (error instanceof PoolError) return error;
  throw error;
}

/** The first characters of an address, for printed lines. */
const short = (address: PublicKey | string): string =>
  `${(typeof address === "string" ? address : address.toBase58()).slice(0, 6)}…`;

// ---------------------------------------------------------------- checks

/** One group of checks: what it holds, and how many passed. */
class Group {
  passed = 0;
  failed = 0;
  constructor(
    readonly part: string,
    readonly what: string
  ) {}
}

const GROUPS: Group[] = [];
/** Every failed check, in full. */
const FAILURES: { group: Group; where: string; detail: string }[] = [];
/** What is known to differ and why: stated, not failed. */
const DIFFERENCES: { part: string; kind: string; where: string }[] = [];
/** What couldn't be checked, and why: counted apart. */
const APART: { part: string; why: string; where: string }[] = [];

function group(part: string, what: string): Group {
  const made = new Group(part, what);
  GROUPS.push(made);
  return made;
}

function check(
  g: Group,
  where: string,
  holds: boolean,
  detail: () => string
): boolean {
  if (holds) g.passed++;
  else {
    g.failed++;
    FAILURES.push({ group: g, where, detail: detail() });
  }
  return holds;
}

/** One check of several things at once: each a name, what is expected and what the chain says. */
function same(
  g: Group,
  where: string,
  pairs: [what: string, expected: unknown, chain: unknown][]
): boolean {
  const off = pairs.filter(
    ([, expected, chain]) => text(expected) !== text(chain)
  );
  return check(g, where, off.length === 0, () =>
    off
      .map(
        ([what, expected, chain]) =>
          `${what}: expected ${text(expected)}, the chain ${text(chain)}`
      )
      .join("; ")
  );
}

// ------------------------------------------- the chain the SDK's builders see

/**
 * A stand-in for web3.js's Connection that hands back the accounts it was
 * given and nothing else, as in scripts 22 and 23: the SDK's builders read
 * through it, so what they build follows from those accounts alone (here the
 * pool, its two mints and a clock, all from the chain as it is now but the
 * clock). It notes every address the SDK asked for in vain.
 */
class World {
  private readonly accounts = new Map<string, AccountInfo<Buffer>>();
  readonly missing: string[] = [];
  readonly connection: Connection;
  readonly client: DlmmProClient;

  constructor() {
    const read = (address: PublicKey) => {
      const found = this.accounts.get(address.toBase58()) ?? null;
      if (!found) this.missing.push(address.toBase58());
      return found;
    };
    this.connection = {
      getAccountInfo: async (address: PublicKey) => read(address),
      getMultipleAccountsInfo: async (addresses: PublicKey[]) =>
        addresses.map(read),
    } as unknown as Connection;
    this.client = new DlmmProClient(this.connection, "confirmed");
  }

  set(address: PublicKey, owner: PublicKey, data: Buffer): void {
    this.accounts.set(address.toBase58(), {
      data,
      owner,
      executable: false,
      lamports: 1_000_000_000,
      rentEpoch: 0,
    });
  }

  /** The clock sysvar at a time in seconds; the slot and the epoch are 0. */
  setClock(timestamp: bigint): void {
    const data = Buffer.alloc(40);
    data.writeBigInt64LE(timestamp, 32);
    this.set(
      SYSVAR_CLOCK_PUBKEY,
      new PublicKey("Sysvar1111111111111111111111111111111111111"),
      data
    );
  }
}

/** The SDK's own coder, for everything the interface file describes. */
const CODER = new World().client.program.coder;
/** The part of it that reads a call's data as its name and its arguments. */
const INSTRUCTION_CODER = CODER.instruction as unknown as {
  decode(data: Buffer): { name: string; data: object } | null;
};

/** Anchor writes the SDK's names in camel case; the interface file in snake case. */
const camel = (name: string): string =>
  name.replace(/_+([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

interface IdlAccountItem {
  name: string;
  address?: string;
  /** A group of accounts (an Anchor composite). */
  accounts?: IdlAccountItem[];
}

const flatten = (items: IdlAccountItem[]): IdlAccountItem[] =>
  items.flatMap((item) => (item.accounts ? flatten(item.accounts) : [item]));

/** DLMM Pro's instructions by their first 8 bytes, with the interface file's own names. */
const INSTRUCTIONS = new Map(
  (
    DlmmProIDL.instructions as unknown as {
      name: string;
      discriminator: number[];
      accounts: IdlAccountItem[];
    }[]
  ).map((instruction) => [
    Buffer.from(instruction.discriminator).toString("hex"),
    { name: instruction.name, accounts: flatten(instruction.accounts) },
  ])
);

/** The address Anchor's events go through: `["__event_authority"]`. The SDK has no function for it; its own instructions name it. */
const EVENT_AUTHORITY = PublicKey.findProgramAddressSync(
  [Buffer.from("__event_authority")],
  DLMM_PRO_PROGRAM_ID
)[0];

/** Anchor's tag in front of an event a program writes by calling itself (`emit_cpi!`). */
const EVENT_TAG = Buffer.from("e445a52e51cb9a1d", "hex");

/** How DLMM Pro, like any Anchor program, is told that an optional account is left out. */
const NONE = DLMM_PRO_PROGRAM_ID;

/** An amount that only the run of Bench's instruction decides. */
const DECIDED_INSIDE = "decided inside the instruction";

/** DLMM Pro's event in a call of its own, read with the SDK's interface; null for anything else. */
function dlmmEvent(
  program: string,
  data: Buffer
): { name: string; data: Record<string, unknown> } | null {
  if (
    program !== DLMM_PRO_PROGRAM_ID.toBase58() ||
    data.length < 16 ||
    !data.subarray(0, 8).equals(EVENT_TAG)
  )
    return null;
  const decoded = CODER.events.decode(data.subarray(8).toString("base64"));
  if (!decoded) throw new Error("an event the SDK's interface can't read");
  return {
    name: decoded.name.toLowerCase(),
    data: decoded.data as Record<string, unknown>,
  };
}

/** DLMM Pro's instruction that creates a pool's bitmap extension. */
const INITIALIZE_EXTENSION = [...INSTRUCTIONS.entries()].find(
  ([, instruction]) => instruction.name === "initialize_tick_bitmap_extension"
)?.[0];

// ------------------------------------------------- what the chain holds

/** A pool's template: what Bench created it with. */
interface Template {
  tickSpacing: number;
  floorTick: number;
  topTick: number;
  floorSqrtPrice: bigint;
  topSqrtPrice: bigint;
  /** null: on another floor than the settings', so not on the chain. */
  feeSqrtPriceStepBps: number | null;
  orderLamports: bigint;
  orderSaleTokens: bigint;
}

/** Where a pool stands. `liquidity` is the program's position's. */
interface Standing {
  price: BN;
  tick: number;
  liquidity: BN;
  extension: boolean;
}

/** A pool's history on the chain, replayed. */
interface History {
  /** The pool before each of Bench's instructions on it ("signature#step"); null before it existed. */
  before: Map<string, Standing | null>;
  /** Where the history ends. */
  end: Standing | null;
  /** Each event, and whether it linked up. */
  links: { where: string; holds: boolean; detail: string }[];
  /** The highest price any swap in it reached. */
  highest: BN | null;
  /** Transactions that touched the pool, and those that failed (which changed nothing). */
  transactions: number;
  failed: number;
}

/** A token with a DLMM Pro pool, as the chain has it. */
interface Token {
  /** "pool 3": the third pool Bench created on this chain. */
  label: string;
  record: PoolRecord;
  state: TokenStateAccount | null;
  template: Template;
  /** The pool's accounts as read with its history. */
  accounts: {
    pool: Raw | null;
    floor: Raw | null;
    top: Raw | null;
    position: Raw | null;
    extension: Raw | null;
  };
  history: History;
}

interface Chain {
  /** Every transaction of Bench's program, oldest first. */
  bench: Listed[];
  settings: Settings | null;
  tokens: Token[];
  byPool: Map<string, Token>;
  /** Every classic SPL token account by its mint: its address, owner and base units. */
  holders: Map<
    string,
    { address: PublicKey; owner: PublicKey; amount: bigint }[]
  >;
}

/** A pool's history: every transaction that touched it up to `slot`, oldest first, through DLMM Pro's events. */
async function replay(
  record: PoolRecord,
  tokenState: PublicKey | null,
  slot: number
): Promise<History> {
  const floorSqrtPrice = record.floorSqrtPrice;
  const pool = record.pool.toBase58();
  const history: History = {
    before: new Map(),
    end: null,
    links: [],
    highest: null,
    transactions: 0,
    failed: 0,
  };
  let state: Standing | null = null;
  const link = (where: string, holds: boolean, detail: () => string) =>
    history.links.push({ where, holds, detail: holds ? "" : detail() });

  for (const listed of await signaturesOf(record.pool)) {
    if (listed.slot > slot) continue;
    history.transactions++;
    const tx = listed.err ? null : await transactionOf(listed.signature);
    if (!tx || !tx.meta || tx.meta.err) {
      history.failed++;
      continue;
    }
    const steps = stepsOf(tx);
    for (const step of steps) {
      const where = `${short(listed.signature)}#${step.index}`;
      const name = benchInstruction(step);
      if (name) {
        if (benchAccount(step, name, "pool") !== pool) continue;
        history.before.set(
          `${listed.signature}#${step.index}`,
          state && { ...state }
        );
        continue;
      }
      if (
        step.program === DLMM_PRO_PROGRAM_ID.toBase58() &&
        step.data.subarray(0, 8).toString("hex") === INITIALIZE_EXTENSION &&
        step.accounts[0] === pool
      ) {
        // A stranger's bitmap extension: from here on the pool has one.
        link(
          `${where} the bitmap extension's creation`,
          state !== null &&
            step.accounts[1] ===
              deriveTickArrayBitmapExtension(record.pool).toBase58(),
          () => "before the pool, or at another address"
        );
        if (state) state.extension = true;
        continue;
      }
      const event = dlmmEvent(step.program, step.data);
      if (!event || text(event.data.pool) !== pool) continue;
      const e = event.data;
      const atPrice = (seen: unknown) =>
        state !== null && text(seen) === state.price.toString();
      const ours = (position: unknown) =>
        text(position) === record.position.toBase58();
      switch (event.name) {
        case "evtinitializepool": {
          const initial = e.initialSqrtPrice as BN;
          link(
            `${where} EvtInitializePool`,
            state === null && initial.toString() === floorSqrtPrice.toString(),
            () => `created at ${initial}, the record's floor ${floorSqrtPrice}`
          );
          state = {
            price: initial,
            tick: tickIdFromSqrtPrice(initial),
            liquidity: new BN(0),
            extension: false,
          };
          break;
        }
        case "evtopenposition":
          link(
            `${where} EvtOpenPosition`,
            state !== null &&
              ours(e.position) &&
              (tokenState === null || text(e.owner) === tokenState.toBase58()),
            () => `position ${text(e.position)}, owner ${text(e.owner)}`
          );
          break;
        case "evtaddliquidity":
        case "evtremoveliquidity": {
          const moved = (e.liquidities as BN[]).reduce(
            (sum, item) => sum.add(item),
            new BN(0)
          );
          link(
            `${where} ${event.name === "evtaddliquidity" ? "EvtAddLiquidity" : "EvtRemoveLiquidity"}`,
            atPrice(e.currentSqrtPrice) && ours(e.position),
            () =>
              `at ${text(e.currentSqrtPrice)} (the history: ${state?.price}), position ${text(e.position)}`
          );
          if (state)
            state.liquidity =
              event.name === "evtaddliquidity"
                ? state.liquidity.add(moved)
                : state.liquidity.sub(moved);
          break;
        }
        case "evtclaimfee":
          link(
            `${where} EvtClaimFee`,
            atPrice(e.currentSqrtPrice) && ours(e.position),
            () =>
              `at ${text(e.currentSqrtPrice)} (the history: ${state?.price}), position ${text(e.position)}`
          );
          break;
        case "evtswap": {
          link(
            `${where} EvtSwap`,
            atPrice(e.preSqrtPrice) &&
              state !== null &&
              Number(e.preTickId) === state.tick,
            () =>
              `from ${text(e.preSqrtPrice)} at tick ${text(e.preTickId)}; the history: ${state?.price} at tick ${state?.tick}`
          );
          if (state) {
            state.price = e.postSqrtPrice as BN;
            state.tick = Number(e.postTickId);
            if (!history.highest || state.price.gt(history.highest))
              history.highest = state.price;
          }
          break;
        }
        case "evtsetpoolstatus":
          // Meteora's operator switched the pool's swaps or its adding of
          // liquidity off or on (`set_pool_status`; docs/dlmm-pro.md,
          // section 2, item 9; the tests' stand-in operator signs it): no
          // price or liquidity moves.
          link(
            `${where} EvtSetPoolStatus`,
            state !== null,
            () => "before the pool's creation"
          );
          break;
        case "evtopenlimitorder":
        case "evtcancellimitorder":
        case "evtcloselimitorder":
          // Only the token state may place orders in a pool Bench creates.
          link(
            `${where} ${event.name}`,
            state !== null &&
              (tokenState === null || text(e.owner) === tokenState.toBase58()),
            () => `an order of ${text(e.owner)}`
          );
          break;
        default:
          link(
            `${where} ${event.name}`,
            false,
            () => "an event this history doesn't know"
          );
      }
    }
  }
  history.end = state;
  return history;
}

/** Everything the parts read, read once. */
async function loadChain(): Promise<Chain> {
  // Bench's transactions first: whatever lands later belongs to a later run.
  const bench = await signaturesOf(BENCH_PROGRAM);

  const settingsAccount = await accountOf(benchAddress("dlmm_settings"));
  const settings = settingsAccount
    ? decodeSettings(settingsAccount.data)
    : null;

  const records = (
    await programAccounts(BENCH_PROGRAM, [
      { dataSize: POOL_RECORD_SIZE },
      {
        memcmp: {
          offset: 0,
          bytes: bs58.encode(POOL_RECORD_DISCRIMINATOR),
        },
      },
    ])
  )
    .map(decodePoolRecord)
    .sort((a, b) =>
      a.createdAt !== b.createdAt
        ? Number(a.createdAt - b.createdAt)
        : a.pool.toBase58() < b.pool.toBase58()
          ? -1
          : 1
    );
  const states = new Map(
    (
      await programAccounts(BENCH_PROGRAM, [
        { dataSize: 152 },
        {
          memcmp: {
            offset: 0,
            bytes: bs58.encode(TOKEN_STATE_DISCRIMINATOR),
          },
        },
      ])
    )
      .map(decodeTokenState)
      .map((state) => [state.mint.toBase58(), state])
  );

  const tokens: Token[] = [];
  for (const [n, record] of records.entries()) {
    const state = states.get(record.mint.toBase58()) ?? null;
    const topSqrtPrice = big(getSqrtPriceFromTickId(record.topTick));
    const onSettingsFloor =
      settings !== null &&
      settings.floorSqrtPrice === record.floorSqrtPrice &&
      settings.tickSpacing === record.tickSpacing;
    const template: Template = {
      tickSpacing: record.tickSpacing,
      floorTick: record.floorTick,
      topTick: record.topTick,
      floorSqrtPrice: record.floorSqrtPrice,
      topSqrtPrice,
      feeSqrtPriceStepBps: onSettingsFloor
        ? settings.feeSqrtPriceStepBps
        : null,
      orderLamports: record.orderLamports,
      orderSaleTokens: record.orderSaleTokens,
    };
    // The pool's accounts, then its history up to the slot they were read at.
    const read = await accountsOf([
      record.pool,
      record.tickArrayLower,
      record.tickArrayUpper,
      record.position,
      deriveTickArrayBitmapExtension(record.pool),
    ]);
    const history = await replay(record, state?.address ?? null, read.slot);
    tokens.push({
      label: `pool ${n + 1}`,
      record,
      state,
      template,
      accounts: {
        pool: read.found[0],
        floor: read.found[1],
        top: read.found[2],
        position: read.found[3],
        extension: read.found[4],
      },
      history,
    });
  }

  // Each Bench token's holders, by its mint: a surfnet that forks a cluster
  // would hand a request for every token account on to that cluster.
  const holders = new Map<
    string,
    { address: PublicKey; owner: PublicKey; amount: bigint }[]
  >();
  for (const token of tokens) {
    const mint = token.record.mint.toBase58();
    if (holders.has(mint)) continue;
    const list = (
      await programAccounts(TOKEN_PROGRAM_ID, [
        { dataSize: 165 },
        { memcmp: { offset: 0, bytes: mint } },
      ])
    ).map((account) => ({
      address: account.address,
      owner: keyAt(account.data, 32),
      amount: account.data.readBigUInt64LE(64),
    }));
    holders.set(mint, list);
  }

  return {
    bench,
    settings,
    tokens,
    byPool: new Map(
      tokens.map((token) => [token.record.pool.toBase58(), token])
    ),
    holders,
  };
}

/** A recorded set of DLMM Pro accounts as the SDK decodes it. */
interface Decoded {
  pool: Pool;
  extensions: DecodedPoolExtensions;
  floor: { header: TickArray; ticks: DecodedTick[] };
  top: { header: TickArray; ticks: DecodedTick[] };
  position: { header: PositionArray; slots: DecodedPosition[] };
}

/** A pool's accounts through the SDK's decoders. They throw for bytes that aren't the account. */
function decode(token: Token): Decoded {
  const { pool, floor, top, position } = token.accounts;
  if (!pool || !floor || !top || !position)
    throw new Error("an account of the pool is missing");
  const tickArray = (bytes: Buffer) => ({
    header: CODER.accounts.decode("tickArray", bytes) as TickArray,
    // No Bench pool has rewards: its ticks and slots are the plain ones.
    ticks: decodeTicksFromData(bytes, false) as DecodedTick[],
  });
  return {
    pool: CODER.accounts.decode("pool", pool.data) as Pool,
    extensions: decodePoolExtensionsFromData(pool.data),
    floor: tickArray(floor.data),
    top: tickArray(top.data),
    position: {
      header: CODER.accounts.decode(
        "positionArray",
        position.data
      ) as PositionArray,
      slots: decodePositionsFromData(position.data, false) as DecodedPosition[],
    },
  };
}

/** The access rule Bench gives a pool: nobody named for swaps, the token state alone for liquidity, swaps open from the start and the rest only at the target. */
function accessFor(tokenState: PublicKey, template: Template) {
  return {
    whitelistedSwap: PublicKey.default,
    whitelistedAddLiquidity: tokenState,
    whitelistedRemoveLiquidity: tokenState,
    activations: [
      openActivationParameters(),
      bondingCurveActivationParameters({
        targetIncreaseBps: bn(targetOf(template)),
      }),
    ],
  };
}

/** The access rule's target: the top's price over the floor's, in basis points. */
const targetOf = (template: Template): bigint =>
  (template.topSqrtPrice * BigInt(MAX_BASIS_POINT)) / template.floorSqrtPrice;

function feeDataOf(step: number): number[] {
  return encodeMarketCapSchedulerBaseFeeData({
    cliffFeeNumerator: bn(FEE.cliffFeeNumerator),
    reductionFactor: bn(FEE.reductionFactor),
    sqrtPriceStepBps: step,
    schedulerExpirationDuration: FEE.schedulerExpirationDuration,
    numberOfPeriod: FEE.numberOfPeriod,
  }) as unknown as number[];
}

// =================================================================== 1

/** Where an expected address comes from. */
type Source =
  "the SDK" | "the interface file" | "the token's" | "Bench's seeds";
type Expected = { address: PublicKey; from: Source };

/** What one call into DLMM Pro should be, and how the SDK builds it. */
interface ExpectedCall {
  /** The interface file's name of the instruction. */
  name: string;
  /** Its arguments as the SDK's interface decodes them, as plain data. */
  args: unknown;
  /** Every account of the interface file's list, by its name there. */
  accounts: { [name: string]: Expected };
  /** The tick arrays after them. */
  tickArrays: PublicKey[];
  /**
   * Why the SDK's instruction for it can't be built from the chain alone;
   * null where it can.
   */
  inside: string | null;
  /**
   * The SDK's own instruction. `extension` is the pool's bitmap extension
   * to name (null: none), or undefined for the SDK's own choice. `own` is
   * the call's amount and tick arrays, for a call whose `inside` isn't null.
   */
  build(
    world: World,
    extension: PublicKey | null | undefined,
    own: { amount: BN; tickArrays: PublicKey[] }
  ): Promise<TransactionInstruction>;
}

/** The one instruction of DLMM Pro's in what an SDK builder returns. */
function only(instructions: TransactionInstruction[]): TransactionInstruction {
  const dlmm = instructions.filter((instruction) =>
    instruction.programId.equals(DLMM_PRO_PROGRAM_ID)
  );
  if (dlmm.length !== 1 || instructions.length !== 1)
    throw new Error(
      `the SDK built ${instructions.length} instructions, ${dlmm.length} of DLMM Pro's`
    );
  return dlmm[0];
}

/** What one of Bench's instructions is given, and where the pool stood before it. */
interface CallContext {
  token: Token;
  name: BenchDlmm;
  /** The token state Bench's instruction names. */
  tokenState: PublicKey;
  /** Its payer. */
  payer: PublicKey;
  /** The pool before it; null before the pool existed. */
  before: Standing | null;
  /** The token vault's base units before its transaction. */
  vaultBefore: bigint | null;
}

/**
 * The calls one of Bench's instructions should make (script 23's
 * `expectedCalls`, docs/dlmm-pro.md, section 2), each with the SDK's builder
 * for it. A pull's depend on where the pool stood before it, as the
 * program decides (instructions/dlmm/withdraw_all.rs): the fees always;
 * everything out once the position holds twice the order; then, with vault
 * tokens to sell, the order, the sale into it, the order back; and the
 * tokens back if they make any liquidity.
 */
function expectedCalls(ctx: CallContext): {
  variant: string;
  calls: ExpectedCall[];
} {
  const { token, payer, before } = ctx;
  const T = token.template;
  const mint = token.record.mint;
  const tokenState = ctx.tokenState;
  const hasExtension = before?.extension === true;
  const RANGE = { tickLowerId: T.floorTick, tickUpperId: T.topTick };
  // Bench's own accounts.
  const b = {
    tokenVault: benchAddress("token_vault", mint),
    payoutVault: benchAddress("payout_vault", mint),
    launchPayer: benchAddress("launch_payer", mint),
    launchTokens: benchAddress("launch_tokens", mint),
    launchWsol: benchAddress("launch_wsol", mint),
    pullWsol: benchAddress("pull_wsol", mint),
    positionNftMint: benchAddress("dlmm_position_nft_mint", mint),
    orderNftMint: benchAddress("dlmm_order_nft_mint", mint),
  };
  // DLMM Pro's, by the SDK: the pair's launch pool and what hangs on it.
  const pool = deriveLaunchPool(mint, NATIVE_MINT);
  const sdk = (address: PublicKey): Expected => ({ address, from: "the SDK" });
  const fixed = (address: PublicKey): Expected => ({
    address,
    from: "the interface file",
  });
  const tokens = (address: PublicKey): Expected => ({
    address,
    from: "the token's",
  });
  const seeded = (address: PublicKey): Expected => ({
    address,
    from: "Bench's seeds",
  });
  const tokenProgram = sdk(getTokenProgram(0));
  const none = sdk(NONE);
  const extension = sdk(
    hasExtension ? deriveTickArrayBitmapExtension(pool) : NONE
  );
  const shared = {
    pool: sdk(pool),
    pool_authority: sdk(derivePoolAuthority()),
    event_authority: sdk(EVENT_AUTHORITY),
    program: sdk(DLMM_PRO_PROGRAM_ID),
    token_x_mint: tokens(mint),
    token_y_mint: sdk(NATIVE_MINT),
    token_x_program: tokenProgram,
    token_y_program: tokenProgram,
    reserve_x: sdk(deriveReserve(mint, pool)),
    reserve_y: sdk(deriveReserve(NATIVE_MINT, pool)),
    memo_program: fixed(
      new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr")
    ),
    system_program: fixed(SystemProgram.programId),
    associated_token_program: fixed(ASSOCIATED_TOKEN_PROGRAM_ID),
  };
  const position = {
    position: sdk(derivePosition(b.positionNftMint)),
    nft_account: sdk(findNftAccount(b.positionNftMint, tokenState)),
  };
  const orderAccounts = {
    limit_order: sdk(deriveLimitOrder(b.orderNftMint)),
    nft_account: sdk(findNftAccount(b.orderNftMint, tokenState)),
  };
  const rangeArrays = tickArraysForRanges(pool, [RANGE], T.tickSpacing);
  const floorArray = tickArraysForTickIds(pool, [T.floorTick], T.tickSpacing);
  const noHooks = { slices: [] };
  const orderLamports = bn(T.orderLamports);

  // What every position instruction of Bench's shares, for the SDK.
  const forPosition = (userTokenY: PublicKey) => ({
    pool,
    nftMint: b.positionNftMint,
    owner: tokenState,
    signer: tokenState,
    tokenXMint: mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: b.tokenVault,
    userTokenY,
    tickRanges: [RANGE],
  });
  const named = (ext: PublicKey | null | undefined) =>
    ext === undefined ? {} : { tickArrayBitmapExtension: ext };

  /** `add_liquidity_imbalance` into slot 0, tokens only. */
  const addTokens = (
    userTokenY: PublicKey,
    amount: bigint | null
  ): ExpectedCall => ({
    name: "add_liquidity_imbalance",
    args: {
      parameters: {
        maxAmountX: amount === null ? DECIDED_INSIDE : amount.toString(),
        maxAmountY: null,
        slippage: { sqrtPriceSlippage: null, minLiquidity: null },
        expectedLayoutVersion: null,
        index: 0,
      },
      remainingAccountInfo: noHooks,
    },
    accounts: {
      ...shared,
      ...position,
      tick_array_bitmap_extension: extension,
      user_token_x: seeded(b.tokenVault),
      user_token_y: seeded(userTokenY),
      signer: tokens(tokenState),
    },
    tickArrays: rangeArrays,
    inside:
      amount === null
        ? "its amount is what the vault holds once the order is cancelled"
        : null,
    build: async (world, ext, own) =>
      only(
        (
          await world.client.position.addLiquidityImbalance({
            ...forPosition(userTokenY),
            ...named(ext),
            parameters: {
              maxAmountX: amount === null ? own.amount : bn(amount),
              maxAmountY: null,
              slippage: { sqrtPriceSlippage: null, minLiquidity: null },
              expectedLayoutVersion: null,
              index: 0,
            },
          })
        ).tx.instructions
      ),
  });

  /** `swap` between two of Bench's token accounts, through the tick arrays the instruction's run picks. */
  const swap = (
    from: PublicKey,
    to: PublicKey,
    user: Expected,
    sale: boolean,
    amount: bigint,
    minimum: number,
    tickArrays: PublicKey[],
    inside: string
  ): ExpectedCall => ({
    name: "swap",
    args: {
      parameters: {
        inputAmount: amount.toString(),
        minimumOutputAmount: String(minimum),
      },
      remainingAccountsInfo: noHooks,
    },
    accounts: {
      ...shared,
      tick_array_bitmap_extension: extension,
      user_token_in: seeded(from),
      user_token_out: seeded(to),
      referral: none,
      oracle: sdk(deriveOracle(pool)),
      user,
    },
    tickArrays,
    inside,
    build: async (world, ext, own) =>
      only(
        (
          await world.client.pool.swap({
            pool,
            tokenXMint: mint,
            tokenYMint: NATIVE_MINT,
            user: user.address,
            userTokenIn: from,
            userTokenOut: to,
            swapForY: sale,
            tickArrays: own.tickArrays,
            ...named(ext),
            parameters: {
              inputAmount: bn(amount),
              minimumOutputAmount: new BN(minimum),
            },
          })
        ).tx.instructions
      ),
  });

  /** `refresh_fees_and_rewards` and `claim_fee`: the SDK builds the two together. */
  const claim = (): ExpectedCall[] => {
    const built = async (world: World) =>
      (
        await world.client.position.claimFee({
          ...forPosition(b.pullWsol),
          bitmap: SLOT_0,
        })
      ).tx.instructions;
    const one = async (world: World, index: number) => {
      const instructions = await built(world);
      if (
        instructions.length !== 2 ||
        !instructions.every((instruction) =>
          instruction.programId.equals(DLMM_PRO_PROGRAM_ID)
        )
      )
        throw new Error("the SDK's claim isn't a refresh and a claim");
      return instructions[index];
    };
    return [
      {
        name: "refresh_fees_and_rewards",
        args: { bitmap: "1" },
        accounts: {
          pool: shared.pool,
          ...position,
          signer: tokens(tokenState),
          event_authority: shared.event_authority,
          program: shared.program,
        },
        tickArrays: rangeArrays,
        inside: null,
        build: (world) => one(world, 0),
      },
      {
        name: "claim_fee",
        args: {
          minAmountX: "0",
          minAmountY: "0",
          remainingAccountInfo: noHooks,
        },
        accounts: {
          ...shared,
          ...position,
          signer: tokens(tokenState),
          user_token_x: seeded(b.tokenVault),
          user_token_y: seeded(b.pullWsol),
        },
        tickArrays: [],
        inside: null,
        build: (world) => one(world, 1),
      },
    ];
  };

  switch (ctx.name) {
    case "dlmm_create_pool": {
      if (T.feeSqrtPriceStepBps === null)
        throw new Error("a pool on another floor than the settings'");
      const parameters = {
        poolFees: {
          baseFeeParameter: {
            baseFeeMode: FEE.baseFeeMode,
            data: feeDataOf(T.feeSqrtPriceStepBps),
          },
          dynamicFeeParameter: null,
        },
        tickSpacing: T.tickSpacing,
        collectFeeMode: 1,
        initialSqrtPrice: bn(T.floorSqrtPrice),
        activationType: 1,
        activationPoint: null,
        extensions: 2,
        poolActivation: accessFor(tokenState, T),
      };
      return {
        variant: "the pool and the position",
        calls: [
          {
            name: "initialize_launch_pool",
            args: { parameters },
            accounts: {
              ...shared,
              // A new pool has no bitmap extension, and Bench's tokens need no badge.
              tick_array_bitmap_extension: none,
              token_badge_x: none,
              token_badge_y: none,
              oracle: sdk(deriveOracle(pool)),
              creator: tokens(tokenState),
              payer: seeded(b.launchPayer),
              // DLMM Pro's proof that the payer holds both tokens: two
              // accounts of the payer's own, which the step fills with one
              // base unit and one lamport and empties again.
              user_token_x: seeded(b.launchTokens),
              user_token_y: seeded(b.launchWsol),
            },
            tickArrays: [],
            inside: null,
            // Both accounts are named: left out, the SDK takes the payer's
            // associated token accounts and wraps a lamport around the call.
            build: async (world) =>
              only(
                (
                  await world.client.pool.initializeLaunchPool({
                    tokenXMint: mint,
                    tokenYMint: NATIVE_MINT,
                    creator: tokenState,
                    payer: b.launchPayer,
                    userTokenX: b.launchTokens,
                    userTokenY: b.launchWsol,
                    parameters,
                  })
                ).tx.instructions
              ),
          },
          {
            name: "open_position",
            args: { parameters: { tickRanges: [RANGE] } },
            accounts: {
              pool: shared.pool,
              pool_authority: shared.pool_authority,
              nft_mint: seeded(b.positionNftMint),
              ...position,
              owner: tokens(tokenState),
              payer: seeded(b.launchPayer),
              token_program: fixed(TOKEN_2022_PROGRAM_ID),
              system_program: shared.system_program,
              associated_token_program: shared.associated_token_program,
              event_authority: shared.event_authority,
              program: shared.program,
            },
            tickArrays: rangeArrays,
            inside: null,
            build: async (world) =>
              only(
                (
                  await world.client.position.openPosition({
                    pool,
                    owner: tokenState,
                    payer: b.launchPayer,
                    nftMint: b.positionNftMint,
                    tickRanges: [RANGE],
                  })
                ).tx.instructions
              ),
          },
        ],
      };
    }
    case "dlmm_launch": {
      const presale = token.state?.presaleTotal;
      if (presale === undefined) throw new Error("the token has no state");
      return {
        variant: "the supply and the trusted sale's buy",
        calls: [
          // The whole supply: what the vault holds until the launch.
          addTokens(b.launchWsol, SUPPLY),
          // The trusted sale's buy of the whole presale, for at least one
          // base unit, through the floor's tick array and the top's.
          swap(
            b.launchWsol,
            b.payoutVault,
            seeded(b.launchPayer),
            false,
            presale,
            1,
            rangeArrays,
            "its tick arrays follow from the pool once the supply is in (its amount is the whole presale, as the token's state keeps it)"
          ),
        ],
      };
    }
    case "dlmm_collect_fees":
    case "dlmm_claim_fees":
      return { variant: "the fees", calls: claim() };
    case "dlmm_withdraw_all": {
      if (!before) throw new Error("a pull of a pool that didn't exist");
      const floorPrice = bn(T.floorSqrtPrice);
      const onTheFloor = before.price.lte(floorPrice);
      // What taking all of the position out pays, rounded down as a removal.
      const removal =
        onTheFloor || before.liquidity.isZero()
          ? null
          : getAmountsFromLiquidity({
              tickCurrentId: before.tick,
              tickLowerId: T.floorTick,
              tickUpperId: T.topTick,
              currentSqrtPrice: before.price,
              liquidity: before.liquidity.neg(),
            });
      const held = removal ? big(removal.amountY) : 0n;
      if (held < 2n * T.orderLamports)
        return {
          variant: onTheFloor
            ? "on the floor: the fees only"
            : before.liquidity.isZero()
              ? "nothing in the position: the fees only"
              : "less than twice the order in the position: the fees only, the rest stays",
          calls: claim(),
        };
      if (ctx.vaultBefore === null)
        throw new Error("the pull's transaction doesn't name the token vault");
      const removedTokens = big(removal!.amountX);
      // The sale: the lesser of the template's and half of what the vault
      // holds once the removal's tokens are in it.
      const sale = minBig(
        T.orderSaleTokens,
        (ctx.vaultBefore + removedTokens) / DROP_DIVISOR
      );
      const removeAll: ExpectedCall = {
        name: "remove_liquidity_by_bps",
        args: {
          parameters: {
            minAmountX: "0",
            minAmountY: "0",
            expectedLayoutVersion: null,
            bps: 10_000,
            bitmap: "1",
          },
          remainingAccountInfo: noHooks,
        },
        accounts: {
          ...shared,
          ...position,
          tick_array_bitmap_extension: extension,
          user_token_x: seeded(b.tokenVault),
          user_token_y: seeded(b.pullWsol),
          signer: tokens(tokenState),
        },
        tickArrays: rangeArrays,
        inside: null,
        build: async (world, ext) =>
          only(
            (
              await world.client.position.removeLiquidityByBps({
                ...forPosition(b.pullWsol),
                ...named(ext),
                parameters: {
                  minAmountX: new BN(0),
                  minAmountY: new BN(0),
                  expectedLayoutVersion: null,
                  bps: 10_000,
                  bitmap: SLOT_0,
                },
              })
            ).tx.instructions
          ),
      };
      if (sale === 0n)
        return {
          variant: "everything out; no vault token to sell",
          calls: [...claim(), removeAll],
        };
      // The tokens that go back: the vault's and the removal's, the sale's
      // returned by the order. Too few to make any liquidity stay out.
      const back = ctx.vaultBefore + removedTokens;
      const makes = getLiquidityFromAmounts({
        maxTokenX: bn(back),
        maxTokenY: new BN(0),
        tickLowerId: T.floorTick,
        tickUpperId: T.topTick,
        tickCurrentId: T.floorTick,
        currentSqrtPrice: floorPrice,
      });
      return {
        variant: makes.gtn(0)
          ? "everything out, the sale into an order at the floor, the tokens back"
          : "everything out and the sale; too few tokens to put back",
        calls: [
          ...claim(),
          removeAll,
          {
            name: "open_limit_order",
            args: {
              parameters: {
                isAskSide: false,
                maxAmount: T.orderLamports.toString(),
                relativeTick: null,
                ticks: [
                  { id: T.floorTick, amount: T.orderLamports.toString() },
                ],
              },
              remainingAccountInfo: noHooks,
            },
            accounts: {
              pool: shared.pool,
              pool_authority: shared.pool_authority,
              nft_mint: seeded(b.orderNftMint),
              ...orderAccounts,
              tick_array_bitmap_extension: extension,
              reserve: shared.reserve_y,
              token_mint: shared.token_y_mint,
              user_token: seeded(b.pullWsol),
              referral: none,
              payer: tokens(payer),
              owner: tokens(tokenState),
              token_program: tokenProgram,
              token2022_program: fixed(TOKEN_2022_PROGRAM_ID),
              system_program: shared.system_program,
              associated_token_program: shared.associated_token_program,
              event_authority: shared.event_authority,
              program: shared.program,
            },
            tickArrays: floorArray,
            inside: null,
            build: async (world, ext) =>
              only(
                (
                  await world.client.limitOrder.openLimitOrder({
                    pool,
                    nftMint: b.orderNftMint,
                    owner: tokenState,
                    payer,
                    tokenMint: NATIVE_MINT,
                    userToken: b.pullWsol,
                    ...named(ext),
                    parameters: {
                      isAskSide: false,
                      maxAmount: orderLamports,
                      relativeTick: null,
                      ticks: [{ id: T.floorTick, amount: orderLamports }],
                    },
                  })
                ).tx.instructions
              ),
          },
          // The pull's own sale into that order, for whatever it brings,
          // through the floor's tick array.
          swap(
            b.tokenVault,
            b.pullWsol,
            tokens(tokenState),
            true,
            sale,
            0,
            floorArray,
            "its tick arrays follow from the pool once the order stands in it (its amount is the lesser of the template's sale and half the vault after the removal, from the vault's balance before the transaction)"
          ),
          {
            name: "cancel_limit_order",
            args: {
              parameters: {
                tickIds: [T.floorTick],
                minAmountX: "0",
                minAmountY: "0",
              },
              remainingAccountInfo: noHooks,
            },
            accounts: {
              ...shared,
              ...orderAccounts,
              tick_array_bitmap_extension: extension,
              user_token_x: seeded(b.tokenVault),
              user_token_y: seeded(b.pullWsol),
              referral_token: none,
              signer: tokens(tokenState),
            },
            tickArrays: floorArray,
            inside: null,
            // The tick is named: the SDK would otherwise read the order,
            // which exists only inside the pull.
            build: async (world, ext) =>
              only(
                (
                  await world.client.limitOrder.cancelLimitOrder({
                    pool,
                    nftMint: b.orderNftMint,
                    owner: tokenState,
                    signer: tokenState,
                    tokenXMint: mint,
                    tokenYMint: NATIVE_MINT,
                    userTokenX: b.tokenVault,
                    userTokenY: b.pullWsol,
                    tickIds: [T.floorTick],
                    ...named(ext),
                  })
                ).tx.instructions
              ),
          },
          {
            name: "close_limit_order",
            args: {},
            accounts: {
              pool: shared.pool,
              pool_authority: shared.pool_authority,
              nft_mint: seeded(b.orderNftMint),
              ...orderAccounts,
              owner: tokens(tokenState),
              rent_receiver: tokens(payer),
              token_program: fixed(TOKEN_2022_PROGRAM_ID),
              event_authority: shared.event_authority,
              program: shared.program,
            },
            tickArrays: floorArray,
            inside: null,
            // Its tick array is named for the same reason.
            build: async (world) =>
              only(
                (
                  await world.client.limitOrder.closeLimitOrder({
                    pool,
                    nftMint: b.orderNftMint,
                    owner: tokenState,
                    rentReceiver: payer,
                    tickArrays: floorArray,
                  })
                ).tx.instructions
              ),
          },
          // What the vault holds then goes back, tokens only.
          ...(makes.gtn(0) ? [addTokens(b.pullWsol, null)] : []),
        ],
      };
    }
  }
}

/** How the SDK's instruction differs from a call; nothing where they are the same. */
function instructionDiffers(
  built: TransactionInstruction,
  call: Step,
  names: string[]
): { account: number; text: string }[] {
  const diffs: { account: number; text: string }[] = [];
  const label = (i: number) =>
    `account ${i} (${names[i] ?? `tick array ${i - names.length}`})`;
  if (!built.programId.equals(DLMM_PRO_PROGRAM_ID))
    diffs.push({ account: -1, text: `program ${built.programId}` });
  const want = built.keys.map((key) => key.pubkey.toBase58());
  const got = call.accounts;
  for (let i = 0; i < Math.max(want.length, got.length); i++)
    if (want[i] !== got[i])
      diffs.push({
        account: i,
        text: `${label(i)}: the SDK ${want[i] ?? "none"}, the call ${got[i] ?? "none"}`,
      });
  if (!built.data.equals(call.data))
    diffs.push({
      account: -2,
      text: `data: the SDK ${built.data.toString("hex")}, the call ${call.data.toString("hex")}`,
    });
  return diffs;
}

/** What part 1 saw, for the printout and the result file. */
const SEEN = {
  transactions: 0,
  failedTransactions: 0,
  instructions: Object.fromEntries(
    BENCH_DLMM.map((name) => [name, 0])
  ) as Record<BenchDlmm, number>,
  calls: 0,
  variants: new Map<string, number>(),
  comparedApart: new Map<string, number>(),
  builtFromChain: 0,
  /** Launch steps read in the first release's layout (devnet's history). */
  releaseALaunchSteps: 0,
};
const bump = (map: Map<string, number>, key: string) =>
  map.set(key, (map.get(key) ?? 0) + 1);

/** A token's mint and wrapped SOL's, read once per token. */
const MINTS = new Map<string, (Raw | null)[]>();
async function mintsOf(mint: PublicKey): Promise<(Raw | null)[]> {
  if (!MINTS.has(mint.toBase58()))
    MINTS.set(mint.toBase58(), (await accountsOf([mint, NATIVE_MINT])).found);
  return MINTS.get(mint.toBase58())!;
}

async function callsPart(chain: Chain): Promise<void> {
  const tokensGroup = group(
    "1",
    "instructions: each names the token's own accounts (its record's mint and pool, its token state by its seeds; the first step's pool is the pair's launch pool); a launch finds the whole supply in the vault"
  );
  const linksGroup = group(
    "1",
    "history: each pool's history links up (it starts on its floor; every swap begins where the last one ended; every claim, deposit and removal at the pool's price; positions and orders the token state's)"
  );
  const order = group(
    "1a",
    "calls: each of Bench's instructions makes the calls it should, in order, for where the pool stood before it (the SDK's interface names them)"
  );
  const args = group(
    "1a",
    "calls: each call's arguments, decoded with the SDK's interface"
  );
  const derived = group(
    "1b",
    "calls: every account the SDK derives or the interface file fixes is in its place"
  );
  const own = group(
    "1b",
    "calls: every other account is Bench's own (its seeds) or the token's (mint, token state, payer)"
  );
  const byteForByte = group(
    "1c",
    "calls: the SDK's own instruction, built from the chain alone, is the call byte for byte"
  );
  const withOwn = group(
    "1c",
    "calls decided inside an instruction: the SDK's instruction, given the call's own tick arrays (and the amount only the run decides), is the call byte for byte"
  );

  for (const token of chain.tokens)
    for (const entry of token.history.links)
      check(
        linksGroup,
        `${token.label} ${entry.where}`,
        entry.holds,
        () => entry.detail
      );

  for (const [t, listed] of chain.bench.entries()) {
    SEEN.transactions++;
    const tx = listed.err ? null : await transactionOf(listed.signature);
    if (!tx || !tx.meta || tx.meta.err) {
      SEEN.failedTransactions++;
      APART.push({
        part: "1",
        why: "a transaction of Bench's program that failed: nothing it did stands",
        where: `Bench's transaction ${t + 1}`,
      });
      continue;
    }
    const steps = stepsOf(tx);
    for (const [s, step] of steps.entries()) {
      const name = benchInstruction(step);
      if (!name) continue;
      SEEN.instructions[name]++;
      const at = `Bench's transaction ${t + 1} (${short(listed.signature)}), ${name} at #${step.index}`;
      const layout = layoutOf(step, name);
      if (layout !== BENCH_ACCOUNTS[name]) SEEN.releaseALaunchSteps++;
      const accountCount = layout.length;
      if (step.accounts.length !== accountCount) {
        check(
          tokensGroup,
          at,
          false,
          () =>
            `${step.accounts.length} accounts, the program's ${name} takes ${accountCount}`
        );
        continue;
      }
      const poolAddress = benchAccount(step, name, "pool");
      const token = chain.byPool.get(poolAddress);
      if (!token) {
        check(
          tokensGroup,
          at,
          false,
          () => `it names a pool no record of Bench's names: ${poolAddress}`
        );
        continue;
      }
      const where = `${token.label}, ${at}`;
      const mint = token.record.mint;
      const tokenState = new PublicKey(benchAccount(step, name, "token_state"));
      const payer = new PublicKey(benchAccount(step, name, "payer"));

      // The token's own accounts, as Bench's instruction names them.
      const pairs: [string, unknown, unknown][] = [
        ["mint", mint, benchAccount(step, name, "mint")],
        [
          "dlmm_pool",
          token.record.address,
          benchAccount(step, name, "dlmm_pool"),
        ],
        [
          "the record at its seeds",
          benchAddress("dlmm_pool", mint),
          token.record.address,
        ],
        ["token_state", token.state?.address ?? "none", tokenState],
        [
          "token_state by its seeds",
          token.state ? benchAddress("token_state", token.state.owner) : "none",
          tokenState,
        ],
      ];
      if (name === "dlmm_create_pool")
        pairs.push([
          "the pair's launch pool",
          deriveLaunchPool(mint, NATIVE_MINT),
          poolAddress,
        ]);
      const vaultBefore = tokensBefore(tx, benchAddress("token_vault", mint));
      if (name === "dlmm_launch")
        pairs.push(["the vault before the launch", SUPPLY, vaultBefore]);
      same(tokensGroup, where, pairs);

      // Where the pool stood before the instruction: its history.
      const key = `${listed.signature}#${step.index}`;
      if (!token.history.before.has(key)) {
        check(
          order,
          where,
          false,
          () => "the instruction isn't in its pool's history"
        );
        continue;
      }
      const before = token.history.before.get(key) ?? null;
      if (
        name === "dlmm_create_pool" &&
        token.template.feeSqrtPriceStepBps === null
      ) {
        APART.push({
          part: "1",
          why: "the creation of a pool on another floor than the settings': its fee step isn't on the chain, so its calls weren't held against the SDK",
          where,
        });
        continue;
      }
      // (a) The calls, by the interface file's names.
      const calls = callsOf(steps, s).filter(
        (call) => call.program === DLMM_PRO_PROGRAM_ID.toBase58()
      );
      // The owner's claim of a pool DLMM Pro has opened pays what waits in
      // the token's SOL vault and calls nothing in DLMM Pro. The only opened
      // pools on this chain are the ones a test marked as reached by hand,
      // and the chain keeps no trace of when it did. So a claim that made no
      // call is that claim exactly where its pool carries the mark now;
      // anywhere else it is held to the usual two calls and fails.
      const claimOfAnOpenedPool =
        name === "dlmm_claim_fees" &&
        calls.length === 0 &&
        markedReachedByHand(token, tokenState);
      const { variant, calls: expected } = claimOfAnOpenedPool
        ? {
            variant: "an opened pool: what waits, and nothing from DLMM Pro",
            calls: [],
          }
        : expectedCalls({
            token,
            name,
            tokenState,
            payer,
            before,
            vaultBefore,
          });
      bump(SEEN.variants, `${name}: ${variant}`);

      SEEN.calls += calls.length;
      const known = calls.map((call) =>
        INSTRUCTIONS.get(call.data.subarray(0, 8).toString("hex"))
      );
      same(order, `${where} (${variant})`, [
        [
          "calls",
          expected.map((call) => call.name),
          known.map((instruction) => instruction?.name ?? "unknown"),
        ],
      ]);

      for (const [n, call] of calls.entries()) {
        const want = expected[n];
        const instruction = known[n];
        if (!want || !instruction || instruction.name !== want.name) continue;
        const callAt = `${where}, call ${n} (${want.name})`;
        const names = instruction.accounts.map((account) => account.name);

        // (a) The arguments.
        let decoded: { name: string; data: object } | null = null;
        try {
          decoded = INSTRUCTION_CODER.decode(call.data);
        } catch {
          // Data the SDK's interface can't read: no arguments to check.
        }
        if (!decoded || decoded.name !== camel(want.name)) {
          check(
            args,
            callAt,
            false,
            () =>
              `the SDK's interface can't read the call's data: ${call.data.toString("hex")}`
          );
          continue;
        }
        const read = plain(decoded.data) as {
          parameters?: { [field: string]: unknown };
        };
        let amountInTheCall = new BN(0);
        if (want.inside !== null) {
          const parameters = read.parameters ?? {};
          const field =
            "inputAmount" in parameters ? "inputAmount" : "maxAmountX";
          amountInTheCall = bn(String(parameters[field]));
          // Where only the run can say the amount: any amount above 0.
          if (
            stable(want.args).includes(DECIDED_INSIDE) &&
            amountInTheCall.gtn(0)
          )
            parameters[field] = DECIDED_INSIDE;
        }
        check(
          args,
          callAt,
          stable(read) === stable(want.args),
          () => `the call ${stable(read)}, expected ${stable(want.args)}`
        );

        // (b) The accounts, by the interface file's list.
        const tickArrays = call.accounts.slice(names.length);
        for (const [slot, accountName] of names.entries()) {
          const expectedAccount = want.accounts[accountName];
          if (!expectedAccount)
            throw new Error(`${callAt}: no expectation for ${accountName}`);
          const address = call.accounts[slot];
          const isDerived =
            expectedAccount.from === "the SDK" ||
            expectedAccount.from === "the interface file";
          // Where the interface file fixes an address, it is that one.
          const fixedTo = instruction.accounts[slot].address;
          check(
            isDerived ? derived : own,
            `${callAt}, account ${slot} (${accountName})`,
            address === expectedAccount.address.toBase58() &&
              (fixedTo === undefined || fixedTo === address) &&
              (expectedAccount.from !== "the interface file" ||
                fixedTo !== undefined),
            () =>
              `the call ${address}, by ${expectedAccount.from} ${expectedAccount.address}${fixedTo ? `, the interface file ${fixedTo}` : ""}`
          );
        }
        check(
          derived,
          `${callAt}, tick arrays`,
          stable(tickArrays) === stable(want.tickArrays),
          () =>
            `the call ${tickArrays.map(short).join(",")}, expected ${want.tickArrays.map(short).join(",")}`
        );

        // (c) The SDK's own instruction for it, built on the pool as it is
        // now (its static facts) and the two mints.
        const world = new World();
        const { pool } = token.accounts;
        const [mintAccount, wsolMint] = await mintsOf(mint);
        if (!pool || !mintAccount || !wsolMint)
          throw new Error(`${callAt}: the pool or a mint is missing`);
        world.set(mint, mintAccount.owner, mintAccount.data);
        world.set(NATIVE_MINT, wsolMint.owner, wsolMint.data);
        world.set(token.record.pool, DLMM_PRO_PROGRAM_ID, pool.data);
        world.setClock(0n);
        const ownArguments = {
          amount: amountInTheCall,
          tickArrays: tickArrays.map((address) => new PublicKey(address)),
        };
        const g = want.inside === null ? byteForByte : withOwn;
        let diffs = instructionDiffers(
          await want.build(world, undefined, ownArguments),
          call,
          names
        );
        const extensionSlot = names.indexOf("tick_array_bitmap_extension");
        const extensionThen = before?.extension
          ? deriveTickArrayBitmapExtension(token.record.pool)
          : null;
        if (
          diffs.length === 1 &&
          extensionSlot >= 0 &&
          diffs[0].account === extensionSlot &&
          call.accounts[extensionSlot] === (extensionThen ?? NONE).toBase58()
        ) {
          // The pool's bitmap extension, where the SDK's choice isn't the
          // pool's as it stood then. Bench names it exactly while the pool
          // has one; the SDK's builders for liquidity and orders name it
          // only for a tick array outside the pool's own bitmap, which none
          // of Bench's is (script 23's known difference), and its swap
          // builder whenever the pool has one now. The SDK takes it as a
          // parameter, and with it builds the same instruction.
          DIFFERENCES.push({
            part: "1c",
            kind: extensionThen
              ? "the call names the pool's bitmap extension, which a stranger created; the SDK's builder leaves it out unless told (its rule: only when a tick array lies outside the pool's own bitmap). With the SDK's tickArrayBitmapExtension parameter set, it builds the call byte for byte"
              : "the call names no bitmap extension, as the pool had none then; the SDK's builder names the one the pool has now. Told the pool had none, it builds the call byte for byte",
            where: `${callAt}, account ${extensionSlot} (tick_array_bitmap_extension)`,
          });
          diffs = instructionDiffers(
            await want.build(world, extensionThen, ownArguments),
            call,
            names
          );
        }
        check(
          g,
          callAt,
          diffs.length === 0 && world.missing.length === 0,
          () =>
            `${diffs.map((diff) => diff.text).join("; ")}${world.missing.length ? `; the SDK asked in vain for ${world.missing.join(", ")}` : ""}`
        );
        if (want.inside === null) SEEN.builtFromChain++;
        else bump(SEEN.comparedApart, `${name}, ${want.name}: ${want.inside}`);
      }
    }
  }
}

// =================================================================== 2

function poolsPart(chain: Chain): void {
  const derived = group(
    "2",
    "pools: every address in Bench's record of the pool is the one the SDK derives (the pool is the pair's launch pool)"
  );
  const seeds = group(
    "2",
    "pools: Bench's own addresses are the ones its seeds give (the record, the token state, the position's NFT and the order's, with the record's bumps)"
  );
  const decodes = group(
    "2",
    "pools: each account decodes with the SDK's decoders, as the token's own"
  );
  const benchPool = group(
    "2",
    "pools: the pool is the one Bench creates (a launch pool without a partner; mints, access rule, fee schedule, floor, the top the SDK allows)"
  );
  const oneRange = group(
    "2",
    "pools: one range, the position's, from the floor's tick to the top's"
  );
  const stands = group(
    "2",
    "pools: the pool stands where its history says (price, tick, the position's liquidity, the bitmap extension)"
  );

  for (const token of chain.tokens) {
    const { record, template: T } = token;
    const at = `${token.label} (${short(record.pool)})`;
    const tokenState = token.state?.address ?? PublicKey.default;

    // The record's addresses, by the SDK: the pair's launch pool and what
    // hangs on it.
    const pool = deriveLaunchPool(record.mint, NATIVE_MINT);
    const positionNftMint = benchAddressWithBump(
      "dlmm_position_nft_mint",
      record.mint
    );
    const orderNftMint = benchAddressWithBump(
      "dlmm_order_nft_mint",
      record.mint
    );
    const tickArray = (tick: number) =>
      deriveTickArray(record.pool, tickIndexFromId(tick, T.tickSpacing));
    for (const [what, sdk, recorded] of [
      ["pool", pool, record.pool],
      ["oracle", deriveOracle(record.pool), record.oracle],
      ["reserveX", deriveReserve(record.mint, record.pool), record.reserveX],
      ["reserveY", deriveReserve(NATIVE_MINT, record.pool), record.reserveY],
      ["position", derivePosition(positionNftMint[0]), record.position],
      [
        "positionNftAccount",
        findNftAccount(positionNftMint[0], tokenState),
        record.positionNftAccount,
      ],
      ["tickArrayLower", tickArray(T.floorTick), record.tickArrayLower],
      ["tickArrayUpper", tickArray(T.topTick), record.tickArrayUpper],
    ] as [string, PublicKey, PublicKey][])
      same(derived, `${at}: ${what}`, [[what, sdk, recorded]]);

    const recordSeeds = benchAddressWithBump("dlmm_pool", record.mint);
    same(seeds, at, [
      ["the record's address", recordSeeds[0], record.address],
      ["the record's bump", recordSeeds[1], record.bump],
      [
        "the position NFT's bump",
        positionNftMint[1],
        record.positionNftMintBump,
      ],
      ["the order NFT's bump", orderNftMint[1], record.orderNftMintBump],
      [
        "the token state",
        token.state ? benchAddress("token_state", token.state.owner) : "none",
        token.state?.address ?? "none",
      ],
      ["the record's spare bytes", true, record.reservedIsZero],
    ]);

    let d: Decoded;
    try {
      d = decode(token);
    } catch (error) {
      check(decodes, at, false, () => `the SDK's decoder: ${error}`);
      continue;
    }
    const floorIndex = tickIndexFromId(T.floorTick, T.tickSpacing);
    const topIndex = tickIndexFromId(T.topTick, T.tickSpacing);
    // Each account is DLMM Pro's account of this token's pool.
    same(decodes, `${at}: pool`, [
      ["owner", DLMM_PRO_PROGRAM_ID, token.accounts.pool?.owner],
      ["tokenXMint", record.mint, d.pool.tokenXMint],
      ["tokenYMint", NATIVE_MINT, d.pool.tokenYMint],
      ["reserveX", record.reserveX, d.pool.reserveX],
      ["reserveY", record.reserveY, d.pool.reserveY],
    ]);
    for (const [which, array, index, tick] of [
      ["floorTickArray", d.floor, floorIndex, T.floorTick],
      ["topTickArray", d.top, topIndex, T.topTick],
    ] as const) {
      const [onlyTick] = array.ticks;
      same(decodes, `${at}: ${which}`, [
        ["pool", record.pool, array.header.pool],
        ["tickIndex", index, array.header.tickIndex],
        ["ticks", 1, array.ticks.length],
        ["tick", tick, onlyTick?.tickId],
        // The price DLMM Pro keeps for the tick is the SDK's.
        ["its price", getSqrtPriceFromTickId(tick), onlyTick?.sqrtPrice],
      ]);
    }
    const [slot] = d.position.slots;
    same(decodes, `${at}: position`, [
      ["pool", record.pool, d.position.header.pool],
      ["nftMint", positionNftMint[0], d.position.header.nftMint],
      ["slots", 1, d.position.slots.length],
      ["tickLowerId", T.floorTick, slot?.tickLowerId],
      ["tickUpperId", T.topTick, slot?.tickUpperId],
    ]);

    // The pool Bench creates, as it stands after any trades and pulls.
    const access = accessFor(tokenState, T);
    const activation = d.extensions.activation;
    let accessRule: unknown = activation;
    const reached =
      activation !== undefined &&
      stable(activation) !== stable(access) &&
      reachedByHand(activation, access);
    if (reached) {
      // The one known shape: the bonding curve's "reached" byte set, and
      // nothing else changed; DLMM Pro sets it only when a swap takes the
      // price to the target, which no swap in the pool's history did.
      const target = (T.floorSqrtPrice * targetOf(T)) / BigInt(MAX_BASIS_POINT);
      const highest = token.history.highest
        ? big(token.history.highest)
        : T.floorSqrtPrice;
      if (highest < target) {
        DIFFERENCES.push({
          part: "2",
          kind: "the access rule's target is marked as reached, which DLMM Pro does only when a swap takes the price to the target, the top of the range; no swap in the pool's history came near it. Written by hand with a surfnet cheat code (tests/dlmm-e2e/pull.e2e.test.ts, 'a pool DLMM Pro opened'); everything else of the rule is as Bench creates it",
          where: `${at}: access rule`,
        });
        accessRule = access;
      }
    }
    same(benchPool, at, [
      ["creator", tokenState, d.pool.creator],
      ["tickSpacing", T.tickSpacing, d.pool.tickSpacing],
      ["initSqrtPrice", T.floorSqrtPrice, d.pool.initSqrtPrice],
      [
        "the floor's price (the SDK's for the floor tick)",
        getSqrtPriceFromTickId(T.floorTick),
        T.floorSqrtPrice,
      ],
      [
        "the top (the highest usable tick the SDK allows)",
        Math.floor(MAX_TICK_ID / T.tickSpacing) * T.tickSpacing,
        T.topTick,
      ],
      ["baseFeeMode", FEE.baseFeeMode, d.pool.feeConfig.baseFee.baseFeeMode],
      ...(T.feeSqrtPriceStepBps === null
        ? []
        : ([
            [
              "base fee data",
              feeDataOf(T.feeSqrtPriceStepBps),
              d.pool.feeConfig.baseFee.data,
            ],
          ] as [string, unknown, unknown][])),
      ["dynamic fee", 0, d.pool.feeConfig.dynamicFee.initialized],
      ["collectFeeMode (SOL only)", 1, d.pool.collectFeeMode],
      ["activationType (seconds)", 1, d.pool.activationType],
      ["poolType (a launch pool's)", PoolType.LaunchPool, d.pool.poolType],
      // A launch pool comes from no config, so it has no partner: no
      // address, no share of Meteora's part, nothing set aside for one.
      ["partner (none)", PublicKey.default, d.pool.poolPartner.partner],
      ["partnerFeeBps", 0, d.pool.partnerFeeBps],
      [
        "the partner's fees (none)",
        ["0", "0"],
        [d.pool.poolPartner.pendingFeeX, d.pool.poolPartner.pendingFeeY],
      ],
      [
        "token flags (classic SPL)",
        [0, 0],
        [d.pool.tokenXFlag, d.pool.tokenYFlag],
      ],
      ["poolStatus", 0, d.pool.poolStatus],
      // The access rule and no other extension.
      ["extensions", [2, undefined], [d.pool.extensions, d.extensions.rewards]],
      ["access rule", access, accessRule],
      // Exactly while somebody has created the extension.
      [
        "isBitmapExtensionInitialized",
        token.accounts.extension?.owner.equals(DLMM_PRO_PROGRAM_ID) ? 1 : 0,
        d.pool.isBitmapExtensionInitialized,
      ],
    ]);
    if (T.feeSqrtPriceStepBps === null)
      APART.push({
        part: "2",
        why: "a pool on another floor than the settings': its fee step isn't on the chain, so its fee data wasn't checked",
        where: at,
      });

    // One range: what begins on the floor's tick ends on the top's, and it
    // is the position's liquidity, all of it unlocked. No order at either.
    const [floor] = d.floor.ticks;
    const [top] = d.top.ticks;
    if (!floor || !top || !slot) {
      check(oneRange, at, false, () => "a tick or the position is missing");
      continue;
    }
    const liquidity = slot.unlockedLiquidity;
    same(oneRange, at, [
      ["floor liquidityNet", liquidity, floor.liquidityNet],
      ["floor liquidityGross", liquidity, floor.liquidityGross],
      ["top liquidityNet", liquidity.neg(), top.liquidityNet],
      ["top liquidityGross", liquidity, top.liquidityGross],
      [
        "locked or vesting",
        ["0", "0"],
        [slot.permanentLockedLiquidity, slot.vestingLiquidity],
      ],
      [
        "orders",
        ["0", "0", "0", "0"],
        [floor, top].flatMap((tick) => [
          tick.openOrderAmount,
          tick.processedOrderRemainingAmount,
        ]),
      ],
      // Active exactly while the current tick is inside the range.
      [
        "active liquidity",
        d.pool.tickCurrentId >= T.floorTick && d.pool.tickCurrentId < T.topTick
          ? liquidity
          : "0",
        d.pool.liquidity,
      ],
    ]);

    // Where its history ends is where it stands.
    const end = token.history.end;
    if (!end) check(stands, at, false, () => "its history never created it");
    else
      same(stands, at, [
        ["sqrtPrice", end.price, d.pool.sqrtPrice],
        ["tickCurrentId", end.tick, d.pool.tickCurrentId],
        ["the position's liquidity", end.liquidity, liquidity],
        [
          "the bitmap extension",
          end.extension ? 1 : 0,
          d.pool.isBitmapExtensionInitialized,
        ],
      ]);
  }
}

/**
 * Whether a token's pool carries the "reached" mark that only a test's
 * cheat code can have written: its access rule is Bench's but for that
 * byte, and no swap in its history took the price to the target.
 */
function markedReachedByHand(token: Token, tokenState: PublicKey): boolean {
  const pool = token.accounts.pool;
  if (!pool) return false;
  const T = token.template;
  const activation = decodePoolExtensionsFromData(pool.data).activation;
  const access = accessFor(tokenState, T);
  if (
    activation === undefined ||
    stable(activation) === stable(access) ||
    !reachedByHand(activation, access)
  )
    return false;
  const target = (T.floorSqrtPrice * targetOf(T)) / BigInt(MAX_BASIS_POINT);
  const highest = token.history.highest
    ? big(token.history.highest)
    : T.floorSqrtPrice;
  return highest < target;
}

/** Whether an access rule is Bench's but for the bonding curve's "reached" byte, set. */
function reachedByHand(activation: unknown, access: unknown): boolean {
  const read = JSON.parse(stable(activation)) as {
    activations?: { data?: number[] }[];
  };
  const curve = read.activations?.[1]?.data;
  if (!curve || curve[0] !== 1) return false;
  curve[0] = 0;
  return JSON.stringify(read) === stable(access);
}

// ------------------------------------------------------------ the trades

/** What one simulated trade was, for the printout. */
const TRADES: {
  pool: string;
  side: "buy" | "sell";
  outcome: string;
}[] = [];
/** Where each pool stood when its trades were simulated, and whose wallets traded. */
const TRADED_POOLS: {
  pool: string;
  address: string;
  stood: string;
  wallets: string;
}[] = [];

/** Buys in lamports: an order's worth, a tenth of a SOL, two SOL. */
const BUYS = [1_000_000n, 100_000_000n, 2_000_000_000n];
/** Sales as a share of the seller's tokens, in percent. */
const SALES = [1n, 50n, 100n];
/** What a wallet keeps beyond a buy: two token accounts' rent and the fee, with room. */
const MARGIN = 10_000_000n;

interface SimulatedInner {
  programId?: string;
  data?: string;
  stackHeight?: number;
}
interface Simulated {
  err: unknown;
  logs: string[] | null;
  accounts: (RpcAccount | null)[] | null;
  innerInstructions: { index: number; instructions: SimulatedInner[] }[] | null;
}

/** DLMM Pro's error code where a simulated instruction was refused; null where it wasn't, or for another reason. */
function refusedWith(err: unknown, index: number): number | null {
  const shape = err as { InstructionError?: [number, unknown] } | null;
  const failed = shape?.InstructionError;
  if (!failed || failed[0] !== index) return null;
  const custom = (failed[1] as { Custom?: number } | null)?.Custom;
  return typeof custom === "number" ? custom : null;
}

/** A classic token account's base units; 0 where there's no account. */
const amountIn = (account: RpcAccount | null | undefined): bigint =>
  account ? Buffer.from(account.data[0], "base64").readBigUInt64LE(64) : 0n;

/**
 * Meteora's part of a swap's fee in a launch pool, by the SDK's constant: a
 * fifth of the fee, rounded down (MM_LAUNCH_POOL_PROTOCOL_FEE_BPS; a pool
 * from a config gives a tenth), beside what the swap event's own parts say
 * Meteora got. A referral's and a partner's parts come out of Meteora's.
 * Null where that rule doesn't decide: an order was filled (its fee is
 * shared by a rule of its own), or the positions got nothing (a swap too
 * small to move anything: its whole fee is Meteora's).
 */
function launchPoolShare(
  event: Record<string, unknown>
): { aFifth: bigint; meteoras: bigint } | null {
  const lamports = (value: unknown): bigint => BigInt(text(value));
  const positions = lamports(event.mmFee);
  const meteoras =
    lamports(event.protocolFee) +
    lamports(event.hostFee) +
    lamports(event.partnerFee);
  if (lamports(event.limitOrderFee) !== 0n || positions === 0n) return null;
  return {
    aFifth:
      ((positions + meteoras) * BigInt(MM_LAUNCH_POOL_PROTOCOL_FEE_BPS)) /
      BigInt(MAX_BASIS_POINT),
    meteoras,
  };
}

async function tradesPart(chain: Chain): Promise<void> {
  const takes = group(
    "2t",
    "trades landed: the SDK's quote takes the whole amount, and the trader's accounts moved by it and by what the quote pays"
  );
  const fees = group(
    "2t",
    "trades landed: the fee's parts are the swap event's (positions, Meteora, orders, referral, partner; in SOL), and Meteora's is a launch pool's fifth"
  );
  const afterwards = group(
    "2t",
    "trades landed: the pool afterwards is the SDK's (price, tick, active liquidity), in the event and in the pool the simulation returns"
  );
  const events = group(
    "2t",
    "trades landed: the swap event, read by the SDK's interface, is this swap's (its pool, side and amount, from the price and tick before, nothing left over)"
  );
  const refused = group(
    "2t",
    "trades refused: the SDK says why, and the simulation is refused for it (an amount left over for 6020, its own error otherwise)"
  );

  const connection = new Connection(CHAIN, "confirmed");
  const client = new DlmmProClient(connection, "confirmed");
  const system = SystemProgram.programId;

  for (const token of chain.tokens) {
    const at = `${token.label} (${short(token.record.pool)})`;
    const mint = token.record.mint;
    const pool = token.record.pool;
    // Wallets of the tests: whoever holds the token, then whoever paid for
    // a transaction on the pool. Only plain wallets that hold SOL.
    const holders = (chain.holders.get(mint.toBase58()) ?? [])
      .filter((holder) => holder.amount > 0n)
      .sort((a, b) =>
        a.amount !== b.amount
          ? a.amount > b.amount
            ? -1
            : 1
          : a.owner.toBase58() < b.owner.toBase58()
            ? -1
            : 1
      );
    const payers: PublicKey[] = [];
    for (const listed of await signaturesOf(pool)) {
      const tx = await transactionOf(listed.signature);
      const payer = tx?.transaction.message.accountKeys[0];
      if (payer) payers.push(new PublicKey(payer));
    }
    const candidates = [
      ...holders.map((holder) => holder.owner),
      ...payers,
    ].filter(
      (address, n, all) => all.findIndex((other) => other.equals(address)) === n
    );
    // A program's address can hold SOL too (on a copy of devnet DLMM Pro's
    // pool authority does): a wallet is a key on the curve.
    const wallets = (await accountsOf(candidates)).found
      .map((account, n) => ({ address: candidates[n], account }))
      .filter(
        ({ address, account }) =>
          account !== null &&
          account.owner.equals(system) &&
          account.data.length === 0 &&
          account.lamports > MARGIN &&
          PublicKey.isOnCurve(address.toBytes())
      );
    // The seller: the wallet that holds the most of the token. The buyer: a
    // holder of the token first, in the same order, then whoever paid for a
    // transaction on the pool; the first that can pay the largest buy, or
    // else the one with the most SOL.
    const seller = holders.find((holder) =>
      wallets.some((wallet) => wallet.address.equals(holder.owner))
    );
    const largest = BUYS[BUYS.length - 1] + MARGIN;
    const buyer =
      wallets.find(({ account }) => account!.lamports >= largest) ??
      [...wallets].sort((a, b) =>
        a.account!.lamports > b.account!.lamports ? -1 : 1
      )[0];
    const isHolder = (wallet: PublicKey | undefined) =>
      wallet !== undefined &&
      holders.some((holder) => holder.owner.equals(wallet));
    const poolNow = token.accounts.pool
      ? (CODER.accounts.decode("pool", token.accounts.pool.data) as Pool)
      : null;
    const floorPrice = bn(token.template.floorSqrtPrice);
    TRADED_POOLS.push({
      pool: token.label,
      address: short(pool),
      stood: !poolNow
        ? "no pool"
        : token.history.end?.liquidity.isZero()
          ? `nothing in the position, tick ${poolNow.tickCurrentId}`
          : poolNow.sqrtPrice.eq(floorPrice)
            ? `on the floor's price, tick ${poolNow.tickCurrentId}${poolNow.tickCurrentId < token.template.floorTick ? " (one below the floor's: no active liquidity)" : ""}`
            : poolNow.sqrtPrice.lt(floorPrice)
              ? `below the floor, tick ${poolNow.tickCurrentId}`
              : `above the floor, tick ${poolNow.tickCurrentId} (${poolNow.tickCurrentId - token.template.floorTick} above the floor's)`,
      wallets: `buys by ${!buyer ? "nobody" : isHolder(buyer.address) ? "a holder" : "a payer of the pool's transactions"}, sales by ${seller ? "its largest holder" : "nobody"}`,
    });

    const plans: { side: "buy" | "sell"; amount: bigint; wallet: PublicKey }[] =
      [];
    for (const amount of BUYS) {
      if (!buyer) {
        APART.push({
          part: "2t",
          why: "a buy: no wallet of the tests that holds SOL touched the pool",
          where: at,
        });
        continue;
      }
      if (buyer.account!.lamports < amount + MARGIN) {
        APART.push({
          part: "2t",
          why: "a buy larger than the wallet of the tests can pay",
          where: `${at}, a buy of ${amount}`,
        });
        continue;
      }
      plans.push({ side: "buy", amount, wallet: buyer.address });
    }
    for (const share of SALES) {
      if (!seller) {
        APART.push({
          part: "2t",
          why: "a sale: no wallet holds the token (its depositors weren't paid, or it never launched)",
          where: at,
        });
        continue;
      }
      const amount = (seller.amount * share) / 100n;
      if (amount === 0n) {
        APART.push({
          part: "2t",
          why: "a sale of a share that comes to no base unit of what the holder has",
          where: `${at}, ${share}%`,
        });
        continue;
      }
      plans.push({ side: "sell", amount, wallet: seller.owner });
    }

    for (const plan of plans) {
      const tradeAt = `${at}, a ${plan.side === "buy" ? "buy" : "sale"} of ${plan.amount} by ${short(plan.wallet)}`;
      const swapForY = plan.side === "sell";
      const tokenAta = getAssociatedTokenAddressSync(mint, plan.wallet);
      const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, plan.wallet);

      let outcome: {
        before: Pool;
        quoted:
          | { quote: QuoteExactInResult; tickArrays: PublicKey[] }
          | { refused: PoolError };
        simulated: Simulated;
        index: number;
        tokensBefore: bigint;
        wsolBefore: bigint;
      } | null = null;
      for (let attempt = 0; attempt < 3 && !outcome; attempt++) {
        const poolBefore = await accountOf(pool);
        if (!poolBefore) throw new Error(`${tradeAt}: the pool is gone`);
        const before = CODER.accounts.decode("pool", poolBefore.data) as Pool;
        let quoted:
          | { quote: QuoteExactInResult; tickArrays: PublicKey[] }
          | { refused: PoolError };
        try {
          const answer = await client.pool.quoteExactIn({
            pool,
            inputAmount: bn(plan.amount),
            swapForY,
            hasReferral: false,
            swapper: null,
          });
          quoted = { quote: answer.quote, tickArrays: answer.tickArrays };
        } catch (error) {
          quoted = { refused: refusal(error) };
        }
        // The SDK's tick arrays: its quote's, or, where it refused before
        // naming any, its rule's.
        const tickArrays =
          "refused" in quoted
            ? tickArraysForSwap({
                pool,
                poolState: before,
                extensionState:
                  before.isBitmapExtensionInitialized === 1
                    ? ((await client.state.fetchTickArrayBitmapExtension(
                        deriveTickArrayBitmapExtension(pool)
                      )) as TickArrayBitmapExtension)
                    : null,
                swapForY,
              }).tickArrays
            : quoted.tickArrays;
        const built = await client.pool.swap({
          pool,
          tokenXMint: mint,
          tokenYMint: NATIVE_MINT,
          user: plan.wallet,
          userTokenIn: swapForY ? tokenAta : wsolAta,
          userTokenOut: swapForY ? wsolAta : tokenAta,
          swapForY,
          tickArrays,
          parameters: {
            inputAmount: bn(plan.amount),
            // Nothing asked back: whatever the swap does is compared, not
            // stopped.
            minimumOutputAmount: new BN(0),
          },
        });
        const swapInstruction = built.tx.instructions.filter((instruction) =>
          instruction.programId.equals(DLMM_PRO_PROGRAM_ID)
        );
        if (swapInstruction.length !== 1)
          throw new Error(`${tradeAt}: the SDK built no single swap`);
        // As any wallet: its two accounts (if missing), the SOL wrapped for
        // a buy, the SDK's swap.
        const instructions: TransactionInstruction[] = [
          createAssociatedTokenAccountIdempotentInstruction(
            plan.wallet,
            tokenAta,
            plan.wallet,
            mint
          ),
          createAssociatedTokenAccountIdempotentInstruction(
            plan.wallet,
            wsolAta,
            plan.wallet,
            NATIVE_MINT
          ),
          ...(swapForY
            ? []
            : [
                SystemProgram.transfer({
                  fromPubkey: plan.wallet,
                  toPubkey: wsolAta,
                  lamports: plan.amount,
                }),
                createSyncNativeInstruction(wsolAta),
              ]),
          swapInstruction[0],
        ];
        const held = await rpc<{ value: (RpcAccount | null)[] }>(
          "getMultipleAccounts",
          [
            [tokenAta.toBase58(), wsolAta.toBase58()],
            { encoding: "base64", commitment: "confirmed" },
          ]
        );
        const { blockhash } = await connection.getLatestBlockhash("confirmed");
        const message = new TransactionMessage({
          payerKey: plan.wallet,
          recentBlockhash: blockhash,
          instructions,
        }).compileToLegacyMessage();
        const wire = Buffer.from(
          new VersionedTransaction(message).serialize()
        ).toString("base64");
        const simulated = (
          await rpc<{ value: Simulated }>("simulateTransaction", [
            wire,
            {
              encoding: "base64",
              sigVerify: false,
              replaceRecentBlockhash: true,
              commitment: "confirmed",
              innerInstructions: true,
              accounts: {
                encoding: "base64",
                addresses: [
                  tokenAta.toBase58(),
                  wsolAta.toBase58(),
                  pool.toBase58(),
                ],
              },
            },
          ])
        ).value;
        // The same pool from the quote to the simulation, or again.
        const poolAfter = await accountOf(pool);
        if (!poolAfter || !poolAfter.data.equals(poolBefore.data)) continue;
        outcome = {
          before,
          quoted,
          simulated,
          index: instructions.length - 1,
          tokensBefore: amountIn(held.value[0]),
          wsolBefore: amountIn(held.value[1]),
        };
      }
      if (!outcome) throw new Error(`${tradeAt}: the pool kept moving`);
      const { before, quoted, simulated, index } = outcome;
      const code = refusedWith(simulated.err, index);

      if ("refused" in quoted || big(quoted.quote.amountLeft) > 0n) {
        // The SDK refuses outright, with DLMM Pro's own error number, or
        // quotes what the pool can take and says what is left over: DLMM
        // Pro refuses such a swap whole.
        const sdkSays =
          "refused" in quoted
            ? quoted.refused.code
            : PoolErrorCode.NotConsumingFullAmountIn;
        check(
          refused,
          tradeAt,
          code === sdkSays,
          () =>
            `the SDK: ${"refused" in quoted ? `refuses with ${PoolErrorCode[quoted.refused.code]} (${quoted.refused.code})` : `${big(quoted.quote.amountLeft)} left over`}; the simulation: ${JSON.stringify(simulated.err)}`
        );
        TRADES.push({
          pool: token.label,
          side: plan.side,
          outcome: `refused ${sdkSays} ${PoolErrorCode[sdkSays]} (the SDK: ${"refused" in quoted ? "refuses" : big(quoted.quote.amountLeft) === plan.amount ? "takes nothing" : "takes a part"})`,
        });
        continue;
      }

      const { quote } = quoted;
      if (simulated.err !== null) {
        check(
          takes,
          tradeAt,
          false,
          () =>
            `the SDK's quote takes the whole amount, the simulation was refused: ${JSON.stringify(simulated.err)} ${(simulated.logs ?? []).slice(-3).join(" | ")}`
        );
        continue;
      }
      // DLMM Pro's swap event among the simulated swap's calls.
      const inner = (simulated.innerInstructions ?? []).find(
        (entry) => entry.index === index
      );
      const swapEvents = (inner?.instructions ?? [])
        .filter(
          (call) =>
            call.programId === DLMM_PRO_PROGRAM_ID.toBase58() &&
            typeof call.data === "string"
        )
        .map((call) =>
          dlmmEvent(call.programId!, Buffer.from(bs58.decode(call.data!)))
        )
        .filter((event) => event?.name === "evtswap");
      const [accountsAfterTokens, accountsAfterWsol, poolAfterAccount] =
        simulated.accounts ?? [];
      if (swapEvents.length !== 1 || !poolAfterAccount) {
        check(
          events,
          tradeAt,
          false,
          () =>
            `${swapEvents.length} swap events, the pool ${poolAfterAccount ? "returned" : "not returned"}`
        );
        continue;
      }
      const e = swapEvents[0]!.data;
      const poolAfter = CODER.accounts.decode(
        "pool",
        Buffer.from(poolAfterAccount.data[0], "base64")
      ) as Pool;
      const tokensAfter = amountIn(accountsAfterTokens);
      const wsolAfter = amountIn(accountsAfterWsol);
      // What the trader's two accounts gained and lost.
      const received = swapForY
        ? wsolAfter - outcome.wsolBefore
        : tokensAfter - outcome.tokensBefore;
      const paid = swapForY
        ? outcome.tokensBefore - tokensAfter
        : outcome.wsolBefore + plan.amount - wsolAfter;

      same(takes, tradeAt, [
        ["amountLeft", "0", quote.amountLeft],
        ["consumedInAmount", plan.amount, quote.consumedInAmount],
        ["what the trader paid", quote.consumedInAmount, paid],
        ["outAmount (the trader's account)", quote.outAmount, received],
        ["outAmount (the event)", quote.outAmount, e.amountOut],
        ["received", quote.transferFeeExcludedOutAmount, received],
        [
          "transfer fees",
          ["0", "0"],
          [quote.transferFeeIn, quote.transferFeeOut],
        ],
      ]);
      const feeParts: [string, unknown, unknown][] = [
        ["mmFee", quote.mmFee, e.mmFee],
        ["protocolFee", quote.protocolFee, e.protocolFee],
        ["limitOrderFee", quote.limitOrderFee, e.limitOrderFee],
        ["hostFee", quote.hostFee, e.hostFee],
        ["partnerFee", quote.partnerFee, e.partnerFee],
        ["feesOnTokenX", quote.feesOnTokenX, e.feesOnTokenX],
      ];
      // By the event's own numbers, whatever the SDK reads from the pool.
      const share = launchPoolShare(e);
      if (share)
        feeParts.push([
          "Meteora's part (a fifth of the fee)",
          share.aFifth,
          share.meteoras,
        ]);
      same(fees, tradeAt, feeParts);
      same(afterwards, tradeAt, [
        ["the event's price", quote.nextSqrtPrice, e.postSqrtPrice],
        ["the event's tick", quote.nextTickId, e.postTickId],
        ["the pool's price", quote.nextSqrtPrice, poolAfter.sqrtPrice],
        ["the pool's tick", quote.nextTickId, poolAfter.tickCurrentId],
        [
          "the pool's active liquidity",
          quote.nextLiquidity,
          poolAfter.liquidity,
        ],
      ]);
      same(events, tradeAt, [
        ["pool", pool, e.pool],
        ["swapForY", swapForY, e.swapForY],
        ["amountIn", plan.amount, e.amountIn],
        ["amountLeft", "0", e.amountLeft],
        ["preSqrtPrice", before.sqrtPrice, e.preSqrtPrice],
        ["preTickId", before.tickCurrentId, e.preTickId],
        ["transferFeeIn", "0", e.transferFeeIn],
        ["transferFeeOut", "0", e.transferFeeOut],
        // Fees in SOL: on what a buy pays in, on what a sale brings out.
        ["feesOnInput", !swapForY, e.feesOnInput],
      ]);
      TRADES.push({ pool: token.label, side: plan.side, outcome: "landed" });
    }
  }
}

// ------------------------------------------------------------- the result

function printAndWrite(chain: Chain, programSha256: string): void {
  const counts = {
    transactions: SEEN.transactions,
    failedTransactions: SEEN.failedTransactions,
    instructions: SEEN.instructions,
    releaseALaunchSteps: SEEN.releaseALaunchSteps,
    calls: SEEN.calls,
    pools: chain.tokens.length,
    poolTransactions: chain.tokens.reduce(
      (sum, token) => sum + token.history.transactions,
      0
    ),
    trades: {
      simulated: TRADES.length,
      landed: TRADES.filter((trade) => trade.outcome.startsWith("landed"))
        .length,
      refused: TRADES.filter((trade) => trade.outcome.startsWith("refused"))
        .length,
    },
  };
  console.log(
    `24-dlmm-surfnet: the local surfnet on port ${new URL(CHAIN).port} against @meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`
  );
  console.log(
    `  ${counts.transactions} transactions of Bench's program (${counts.failedTransactions} failed), ${BENCH_DLMM.map((name) => `${counts.instructions[name]} ${name}`).join(", ")}, with ${counts.calls} calls into DLMM Pro`
  );
  console.log(
    `  ${counts.pools} pools in Bench's records, ${counts.poolTransactions} transactions in their histories; ${counts.trades.simulated} trades simulated (${counts.trades.landed} landed, ${counts.trades.refused} refused)\n`
  );
  for (const g of GROUPS)
    console.log(
      `${g.failed === 0 ? "PASS" : "FAIL"}  ${g.part.padEnd(2)}  ${String(g.passed).padStart(4)} of ${String(g.passed + g.failed).padEnd(4)}  ${g.what}`
    );

  console.log("\nBench's DLMM Pro instructions, by where the pool stood:");
  const variants = [...SEEN.variants.entries()].sort(([a], [b]) =>
    a < b ? -1 : 1
  );
  for (const [variant, n] of variants) console.log(`  ${n} × ${variant}`);

  console.log(
    `\nCalls: ${SEEN.builtFromChain} of ${counts.calls} compared with an SDK instruction built from the chain alone; the others, with why:`
  );
  const apartCalls = [...SEEN.comparedApart.entries()].sort(([a], [b]) =>
    a < b ? -1 : 1
  );
  for (const [why, n] of apartCalls) console.log(`  ${n} × ${why}`);

  console.log(
    `\nTrades simulated, by pool (buys of ${BUYS.map((amount) => `${Number(amount) / 1e9}`).join(", ")} SOL; sales of ${SALES.map((share) => `${share}%`).join(", ")} of a holder's tokens):`
  );
  for (const pool of TRADED_POOLS) {
    const sides = (["buy", "sell"] as const).map((side) => {
      const outcomes = new Map<string, number>();
      for (const trade of TRADES)
        if (trade.pool === pool.pool && trade.side === side)
          bump(outcomes, trade.outcome);
      const list = [...outcomes.entries()]
        .map(([outcome, n]) => `${n} ${outcome}`)
        .join(", ");
      return `${side === "buy" ? "buys" : "sales"}: ${list || "none"}`;
    });
    console.log(
      `  ${pool.pool} (${pool.address}), ${pool.stood}: ${sides.join("; ")} (${pool.wallets})`
    );
  }

  const kinds = new Map<string, { part: string; where: string[] }>();
  for (const difference of DIFFERENCES) {
    const entry = kinds.get(difference.kind) ?? {
      part: difference.part,
      where: [],
    };
    entry.where.push(difference.where);
    kinds.set(difference.kind, entry);
  }
  console.log(
    `\nDIFFERENCES, known and explained: ${DIFFERENCES.length} (${kinds.size} kinds)`
  );
  for (const [kind, entry] of kinds) {
    console.log(`  [${entry.part}] ${entry.where.length} × ${kind}:`);
    for (const where of entry.where) console.log(`      ${where}`);
  }

  const apart = new Map<string, { part: string; where: string[] }>();
  for (const item of APART) {
    const entry = apart.get(item.why) ?? { part: item.part, where: [] };
    entry.where.push(item.where);
    apart.set(item.why, entry);
  }
  console.log(`\nCounted apart, and why: ${APART.length}`);
  for (const [why, entry] of apart)
    console.log(
      `  [${entry.part}] ${entry.where.length} × ${why}: ${entry.where.join("; ")}`
    );

  const passed = GROUPS.reduce((sum, g) => sum + g.passed, 0);
  const failed = GROUPS.reduce((sum, g) => sum + g.failed, 0);
  if (FAILURES.length > 0) {
    console.log("\nFAILED:");
    for (const failure of FAILURES)
      console.log(
        `  [${failure.group.part}] ${failure.group.what}\n    ${failure.where}: ${failure.detail}`
      );
  }
  const never = GROUPS.filter((g) => g.passed + g.failed === 0);
  if (never.length > 0)
    console.log(
      `\nNEVER RAN on this chain: ${never.map((g) => `[${g.part}] ${g.what}`).join("; ")}`
    );
  console.log(
    `\n${passed} checks passed, ${failed} failed, ${DIFFERENCES.length} known differences, ${APART.length} counted apart (${REQUESTS} requests to the surfnet)`
  );

  // The same on every run over the same chain: counts only, no time, no
  // address, no path, no URL.
  const noAddress = (where: string) =>
    where
      .replace(/[1-9A-HJ-NP-Za-km-z]{32,88}/g, "(address)")
      .replace(/\(?[1-9A-HJ-NP-Za-km-z]{6}…\)?/g, "(address)");
  const result = {
    script: "24-dlmm-surfnet",
    sdk: `@meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`,
    chain: OWN_STATE
      ? `a local surfnet that forked a cluster, with nothing run on it: the cluster's own state (${OWN_STATE})`
      : "a local surfnet after the DLMM Pro end-to-end tests (tests/dlmm-e2e/)",
    dlmmProgramSha256: programSha256,
    seen: {
      ...counts,
      instructionsByWhereThePoolStood: Object.fromEntries(variants),
      callsBuiltFromTheChainAlone: SEEN.builtFromChain,
      callsGivenTheirOwnAmountOrTickArrays: Object.fromEntries(apartCalls),
    },
    passed,
    failed,
    groups: GROUPS.map((g) => ({
      part: g.part,
      checks: g.what,
      passed: g.passed,
      failed: g.failed,
    })),
    failures: FAILURES.map((failure) => ({
      part: failure.group.part,
      checks: failure.group.what,
      where: noAddress(failure.where),
    })),
    differences: [...kinds.entries()].map(([kind, entry]) => ({
      part: entry.part,
      count: entry.where.length,
      what: kind,
    })),
    countedApart: [...apart.entries()].map(([why, entry]) => ({
      part: entry.part,
      count: entry.where.length,
      why,
    })),
  };
  const body = JSON.stringify(result, null, 2) + "\n";
  const resultFile = resultFileFor(programSha256);
  fs.mkdirSync(path.dirname(resultFile), { recursive: true });
  fs.writeFileSync(resultFile, body);
  console.log(
    `${path.relative(REPO, resultFile).split(path.sep).join("/")}: written (${body.length} bytes)`
  );
  if (failed > 0 || never.length > 0) process.exitCode = 1;
}

async function main(): Promise<void> {
  // The SDK this was written against, its interface file unchanged.
  const installed = JSON.parse(
    fs.readFileSync(
      require.resolve("@meteora-ag/dlmm-pro-sdk/package.json"),
      "utf8"
    )
  ).version;
  if (installed !== SDK_VERSION) throw new Error(`the SDK is ${installed}`);
  if (
    !fs
      .readFileSync(INTERFACE_FILE)
      .equals(
        fs.readFileSync(
          require.resolve("@meteora-ag/dlmm-pro-sdk/idl/dlmm-pro")
        )
      )
  )
    throw new Error("anchor/idls/dlmm_pro.json isn't the SDK's interface file");
  holdToTheGeneratedClient();

  // A surfnet, and on it mainnet's DLMM Pro build: the fixture, byte for
  // byte (an upgradeable program's data, after its 45-byte header).
  const version = await rpc<Record<string, unknown>>("getVersion", []);
  if (!("surfnet-version" in version))
    throw new Error("RPC_URL isn't a surfnet");
  const program = await accountOf(DLMM_PRO_PROGRAM_ID);
  if (!program || !program.executable)
    throw new Error("DLMM Pro isn't on this surfnet");
  const programData = await accountOf(keyAt(program.data, 4));
  const fixture = fs.readFileSync(FIXTURE_FILE);
  if (
    !programData ||
    !programData.data.subarray(45, 45 + fixture.length).equals(fixture) ||
    !programData.data.subarray(45 + fixture.length).every((byte) => byte === 0)
  )
    throw new Error(
      OTHER_BUILD
        ? `the surfnet's DLMM Pro isn't the build DLMM_PRO_SO names (${OTHER_BUILD})`
        : "the surfnet's DLMM Pro isn't mainnet's build (the fixture)"
    );
  const programSha256 = createHash("sha256").update(fixture).digest("hex");
  if (!(await accountOf(BENCH_PROGRAM))?.executable)
    throw new Error("Bench's program isn't on this surfnet");

  const chain = await loadChain();

  // A part that throws (bytes the SDK can't read at all) is a failed check
  // like any other: the rest still runs, and the result is still written.
  const parts: [string, () => void | Promise<void>][] = [
    ["1, calls", () => callsPart(chain)],
    ["2, pools", () => poolsPart(chain)],
    ["2, trades", () => tradesPart(chain)],
  ];
  const ran: [string, unknown][] = [];
  for (const [name, part] of parts) {
    try {
      await part();
      ran.push([name, null]);
    } catch (error) {
      ran.push([name, error]);
    }
  }
  const whole = group("-", "every part ran to its end");
  for (const [name, error] of ran)
    check(whole, `part ${name}`, error === null, () => `it threw: ${error}`);
  printAndWrite(chain, programSha256);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
