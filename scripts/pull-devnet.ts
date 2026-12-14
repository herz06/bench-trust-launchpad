/**
 * The pull on a real cluster (devnet), with generated members only (build
 * step 6): a generated owner pulls their token's liquidity the way an
 * owner's browser does, Bench's relay checks, signs and submits it, and the
 * script reads everything back (docs/creator-withdrawal-model.md, Pull and
 * restart; Pull without warning; docs/dlmm-pro.md, section 2).
 *
 *   npm run pull:devnet
 *       the survey: the treasury and the fees collected, and every generated
 *       member's live token: its price against the floor, "trusted with" as
 *       the market reads it (what a pull would pay), whether DLMM Pro opened
 *       the pool or Meteora paused it, the pulls so far, the pull keys, and
 *       its fees: what is unclaimed in the position, what waits for the
 *       owner, and what a claim would pay them. Sends nothing.
 *   npm run pull:devnet -- --buy <trader>:<owner>:<SOL>
 *       <trader> buys <owner>'s token on its pool for <SOL>, from their own
 *       wallet (which pays its own fee, as every trade does), with DLMM
 *       Pro's swap through the app's own builder
 *       (app/lib/amm/trade-instructions.ts), no referral.
 *   npm run pull:devnet -- --sell <trader>:<owner>:<tokens | all>
 *       <trader> sells that many tokens, or everything they hold, the same
 *       way. A sale larger than the pool can pay for is refused before it
 *       is sent.
 *   npm run pull:devnet -- --outside <trader>:<owner>:<SOL>
 *       a position of <trader>'s own in <owner>'s pool, built from DLMM
 *       Pro's interface file: DLMM Pro must refuse it
 *       (InvalidActivationAccess, 6040). Simulated only: nothing is sent,
 *       and the SOL amount isn't used.
 *   npm run pull:devnet -- --pull <owner>
 *       the pull: what the owner's page loads, the passkey's approval, the
 *       wallet's signature, then Bench's relay as the route wires it; and
 *       the script's own read-back: the pool pays out exactly what "trusted
 *       with" said, the owner receives exactly what the page showed, the
 *       price ends exactly on the floor, the vault's tokens are back in the
 *       position, and Bench's payer ends with what it had, or higher by
 *       exactly the gifts. A second `--pull` right away finds the floor and
 *       only pays.
 *   npm run pull:devnet -- --send <from>:<to>:<SOL | all>
 *       <from> sends SOL from their wallet to <to>'s, paying their own fee;
 *       `all` leaves their wallet empty, for the claims an empty wallet
 *       can't take.
 *   npm run pull:devnet -- --gift <from>:<owner>:<SOL>
 *       <from> sends <SOL> to each of the four addresses whose rent Bench's
 *       payer lends, as anyone can: the wrapped-SOL account a claim or a
 *       collection of <owner>'s token creates, and the pull's temporary
 *       order's three accounts. The next claim, collection or pull must go
 *       through all the same; its read-back says where the lamports went.
 *   npm run pull:devnet -- --collect <owner>
 *       Bench collects its half of the fees of <owner>'s token now, whatever
 *       it is, with the settle job's own code (which waits for 0.01 SOL):
 *       `dlmm_collect_fees`, sent by Bench's payer alone. The owner's half
 *       stays in the token's SOL vault.
 *   npm run pull:devnet -- --expect-collect-refusal <owner>
 *       a collection that would bring Bench nothing: Bench's code sends
 *       none, and the program refuses one built anyway. That one is only
 *       simulated: nothing is sent.
 *   npm run pull:devnet -- --claim <owner>
 *       the owner claims their fees: what their page shows, then Bench's
 *       prepare, the wallet's signature and Bench's relay as the routes wire
 *       them; and the script's own read-back.
 *   npm run pull:devnet -- --expect-claim-refusal <owner>
 *       a claim Bench must refuse before the owner signs anything: nothing
 *       to pay, a wallet that can't take the payout, or less than the fee
 *       Bench pays for a claim. The owner's page gives the same reason.
 *   npm run pull:devnet -- --sweep
 *       forwards Bench's share of the fees to the treasury now, whatever has
 *       collected, with the settle job's own code (which waits for 0.05 SOL).
 *   npm run pull:devnet -- --inspect <signature>
 *       a pull or a claim made elsewhere (in a browser), read back from its
 *       transaction: what was sent, for a pull which key approved it and
 *       how, and what the program recorded. Sends nothing.
 *
 * Members are named by their handle (`dn3` for `fake_dn3`). The steps run in
 * the order given and may be repeated. Forwarding Bench's fees once enough
 * has collected is the settle job's: `npm run settle-sales`. A retired token
 * (app/lib/amm/venue.ts) is said and left alone, as one that isn't live.
 *
 * The read-backs are scripts/lib/dlmm-devnet-pull.ts'. Every event of an
 * instruction of Bench's is read from the program's call to itself, never
 * from the log, which devnet cuts at 10,000 bytes.
 *
 * What stands in for what:
 * - The owner approves with the software passkey derived from their X id
 *   (software-passkey.dev.ts), which `close-and-launch:devnet` registered as
 *   their pull key, where a browser would ask a real passkey. Anyone could
 *   compute it: generated members only.
 * - The owner signs with their fake-Turnkey wallet, where their browser
 *   would sign with its Turnkey session.
 * - Everything else is the app's own: the page's loader and `pullLiquidity`
 *   (app/lib/pull), the route's handler and the relay with the server's
 *   settings (app/lib/server/pull-handler.ts, pull-runtime.ts): its RPC,
 *   bench_payer, the member's wallet from the database, and the way pulls go
 *   on this cluster.
 * - The traders are generated members too.
 *
 * It never upgrades the program and never sets the treasury: those are the
 * admin's (`anchor program deploy`, `scripts/set-treasury.ts`).
 *
 * Settings come from .env.local (SOLANA_RPC_URL, PUBLIC_SOLANA_RPC_URL,
 * BENCH_PAYER_KEYPAIR_PATH, DATABASE_URL, PASSKEY_ORIGIN). A variable set on
 * the command line wins over the file: to rehearse on a local chain that
 * forks devnet, set SOLANA_RPC_URL and PUBLIC_SOLANA_RPC_URL to it. Dev
 * builds with the fake Turnkey organization only, on a local database: never
 * real members.
 */
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  estimateResourceLimitsFactory,
  generateKeyPairSigner,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getU64Decoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import {
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_ERROR__UNEXPECTED_DLMM_POOL,
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  fetchMaybeLaunchRecord,
  fetchMaybePullKeys,
  fetchMaybeTokenState,
  findBenchFeesPda,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getDlmmWithdrawAllInstructionDataDecoder,
  SalePhase,
  type Global,
} from "../app/generated/bench";
import { getTradeInstructionsFor } from "../app/lib/amm/trade-instructions";
import { RetiredTokenError, venueOf } from "../app/lib/amm/venue";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "../app/lib/chain/loaded-data";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "../app/lib/chain/transactions";
import {
  createFeeChainReader,
  loadClaimable,
} from "../app/lib/claim-fees/chain";
import {
  claimFees,
  ClaimFeesRequestError,
  type ClaimFeesOutcome,
} from "../app/lib/claim-fees/client";
import { findDlmmPositionAddress } from "../app/lib/dlmm/addresses";
import { findDlmmOrderAddresses } from "../app/lib/dlmm/bench-addresses";
import {
  buildDlmmCollectFeesInstruction,
  DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../app/lib/dlmm/claim";
import { benchPoolOf } from "../app/lib/dlmm/pool";
import { maxSellTokens } from "../app/lib/dlmm/quote";
import { solToLamports } from "../app/lib/launch-template";
import {
  bytesToHex,
  sameKey,
  SECP256R1_PROGRAM_ADDRESS,
} from "../app/lib/pull-keys/encoding";
import { createSoftwarePasskeyFromSeed } from "../app/lib/pull-keys/software-passkey.dev";
import {
  computeUnitBudget,
  loadedDataBudget,
} from "../app/lib/pull-keys/transactions";
import { findPullAccounts } from "../app/lib/pull/accounts";
import {
  PULL_FEE_LAMPORTS,
  pullWalletNeeds,
} from "../app/lib/pull/transactions";
import {
  createPullChainReader,
  loadPullInput,
  readPullKeysState,
} from "../app/lib/pull/chain";
import {
  pullLiquidity,
  PullRequestError,
  type PullInput,
  type PullOutcome,
  type PullPageConfig,
} from "../app/lib/pull/client";
import { benchPayer } from "../app/lib/server/bench-payer";
import {
  createSenderRpc,
  sendBenchTransaction,
} from "../app/lib/server/bench-sender";
import {
  handleClaimFeesPrepare,
  handleClaimFeesRelay,
} from "../app/lib/server/claim-fees-handlers";
import {
  allowClaimFeesPrepare,
  allowClaimFeesRelay,
  createClaimFeesDependencies,
} from "../app/lib/server/claim-fees-runtime";
import { serverEnv } from "../app/lib/server/env";
import { checkClusterAtStart } from "../app/lib/server/server-keys-start";
import { fakeTurnkeyWalletSigner } from "../app/lib/server/fake-turnkey.dev";
import { readFeeState } from "../app/lib/server/fee-chain";
import { findLaunchRecordAddress } from "../app/lib/server/launch-chain";
import { readMarketSnapshot } from "../app/lib/server/market-chain";
import { handlePullRelay } from "../app/lib/server/pull-handler";
import {
  allowPullRelay,
  createPullRelayDependencies,
  readPullConfig,
} from "../app/lib/server/pull-runtime";
import {
  collectFees,
  readCollectedFees,
  sweepTreasury,
  type UpkeepDependencies,
} from "../app/lib/server/pull-upkeep";
import {
  createAccountReader,
  LAMPORTS_PER_SIGNATURE,
} from "../app/lib/server/token-chain";
import { readTokenVenue } from "../app/lib/server/token-venue";
import { memberWallet } from "../app/lib/server/wallets";
import {
  findTraderAccounts,
  getTransferInstruction,
  newTradeWsolSeed,
  type PoolRef,
} from "../app/lib/trade/instructions";
import { createTrustedSaleChain } from "../app/lib/trusted-sale/client";
import {
  dlmmEventInTransaction,
  dlmmInstructionKindOf,
  tokenAmountOf,
  type Check,
} from "./lib/dlmm-devnet";
import {
  dlmmClaimChecks,
  dlmmCollectChecks,
  dlmmMarketOf,
  dlmmPriceLine,
  dlmmPullChecks,
  getOutsidePositionInstruction,
  outsideRefusalChecks,
  type FeeSnapshot as DlmmFeeSnapshot,
  type PullSnapshot,
} from "./lib/dlmm-devnet-pull";
import {
  generatedMembers,
  generatedMembersOnlyRefusal,
  signAsMember,
  type GeneratedMember,
} from "./lib/generated-members";

const TAG = "pull:devnet";
const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Bench's tokens have 6 decimals. */
const BASE_UNITS_PER_TOKEN = 1_000_000n;
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
const USAGE =
  "usage: npm run pull:devnet -- [--buy <trader>:<owner>:<SOL>] [--sell <trader>:<owner>:<tokens|all>] [--outside <trader>:<owner>:<SOL>] [--send <from>:<to>:<SOL|all>] [--gift <from>:<owner>:<SOL>] [--pull <owner>] [--collect <owner>] [--expect-collect-refusal <owner>] [--claim <owner>] [--expect-claim-refusal <owner>] [--sweep] [--inspect <signature>] …";

const say = (line: string) => console.log(`[${TAG}] ${line}`);
function refuse(message: string): never {
  console.error(`[${TAG}] ${message}`);
  process.exit(2);
}

const formatSol = (lamports: bigint) => {
  const sign = lamports < 0n ? "-" : "";
  const value = lamports < 0n ? -lamports : lamports;
  const fraction = (value % LAMPORTS_PER_SOL)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${sign}${value / LAMPORTS_PER_SOL}${fraction ? `.${fraction}` : ""}`;
};
const formatTokens = (baseUnits: bigint) => {
  const fraction = (baseUnits % BASE_UNITS_PER_TOKEN)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${baseUnits / BASE_UNITS_PER_TOKEN}${fraction ? `.${fraction}` : ""}`;
};

// ---------------------------------------------------------------- arguments and guards

type Step =
  | { kind: "buy"; trader: string; owner: string; lamports: bigint }
  | {
      kind: "sell";
      trader: string;
      owner: string;
      amount: bigint | "all";
    }
  | { kind: "outside"; trader: string; owner: string; lamports: bigint }
  | { kind: "send"; from: string; to: string; amount: bigint | "all" }
  | { kind: "gift"; from: string; owner: string; lamports: bigint }
  | { kind: "pull"; owner: string }
  | { kind: "collect"; owner: string }
  | { kind: "expect-collect-refusal"; owner: string }
  | { kind: "claim"; owner: string }
  | { kind: "expect-claim-refusal"; owner: string }
  | { kind: "sweep" }
  | { kind: "inspect"; signature: string };

function parseSteps(args: readonly string[]): Step[] {
  const steps: Step[] = [];
  const sol = (flag: string, value: string): bigint => {
    try {
      return solToLamports(value);
    } catch {
      refuse(`${flag}: ${value} isn't an amount of SOL`);
    }
  };
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (flag === "--sweep") {
      steps.push({ kind: "sweep" });
      // The one step without a value.
      i -= 1;
      continue;
    }
    if (!value) refuse(`${flag} needs a value; ${USAGE}`);
    if (flag === "--pull") steps.push({ kind: "pull", owner: value });
    else if (flag === "--inspect")
      steps.push({ kind: "inspect", signature: value });
    else if (flag === "--collect")
      steps.push({ kind: "collect", owner: value });
    else if (flag === "--expect-collect-refusal")
      steps.push({ kind: "expect-collect-refusal", owner: value });
    else if (flag === "--claim") steps.push({ kind: "claim", owner: value });
    else if (flag === "--expect-claim-refusal")
      steps.push({ kind: "expect-claim-refusal", owner: value });
    else if (
      flag === "--buy" ||
      flag === "--sell" ||
      flag === "--outside" ||
      flag === "--send" ||
      flag === "--gift"
    ) {
      const [trader, owner, amount, ...rest] = value.split(":");
      if (!trader || !owner || !amount || rest.length > 0)
        refuse(`${flag} takes <trader>:<owner>:<amount>; ${USAGE}`);
      if (flag === "--send")
        steps.push({
          kind: "send",
          from: trader,
          to: owner,
          amount: amount === "all" ? "all" : sol(flag, amount),
        });
      else if (flag === "--gift")
        steps.push({
          kind: "gift",
          from: trader,
          owner,
          lamports: sol(flag, amount),
        });
      else if (flag === "--buy")
        steps.push({
          kind: "buy",
          trader,
          owner,
          lamports: sol(flag, amount),
        });
      else if (flag === "--outside")
        steps.push({
          kind: "outside",
          trader,
          owner,
          lamports: sol(flag, amount),
        });
      else if (amount === "all")
        steps.push({ kind: "sell", trader, owner, amount });
      else {
        if (!/^\d+(\.\d{1,6})?$/.test(amount))
          refuse(`--sell: ${amount} isn't an amount of tokens`);
        const [whole, fraction = ""] = amount.split(".");
        steps.push({
          kind: "sell",
          trader,
          owner,
          amount:
            BigInt(whole) * BASE_UNITS_PER_TOKEN +
            BigInt(fraction.padEnd(6, "0")),
        });
      }
    } else refuse(`unknown argument ${flag}; ${USAGE}`);
  }
  return steps;
}

const steps = parseSteps(process.argv.slice(2));
const refusal = generatedMembersOnlyRefusal();
if (refusal) refuse(refusal);
// That the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30): this
// script signs as generated members and as Bench's payer.
await checkClusterAtStart();

// ---------------------------------------------------------------- the chain

const rpcUrl = serverEnv.SOLANA_RPC_URL;
const rpc = createSolanaRpc(rpcUrl);
const payer = await benchPayer();
/** Bench's payer as kit's signer, for the SOL it gives an owner before a pull. */
const payerSigner: TransactionPartialSigner = {
  address: payer.address,
  signTransactions: (transactions) =>
    Promise.all(
      transactions.map(async (transaction) => ({
        [payer.address]: await payer.sign(
          new Uint8Array(transaction.messageBytes)
        ),
      }))
    ),
};
const confirmed = { commitment: "confirmed" } as const;

/** Checks that failed, by name: the exit code. */
const failures: string[] = [];
function check(what: string, ok: boolean, detail = "") {
  say(`  ${ok ? "ok    " : "FAILED"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
}

async function balance(address: Address): Promise<bigint> {
  return (await rpc.getBalance(address, confirmed).send()).value;
}

/** An account's data and owner; null if nothing lives there. */
async function account(address: Address) {
  const { value } = await rpc
    .getAccountInfo(address, { ...confirmed, encoding: "base64" })
    .send();
  if (!value) return null;
  return {
    owner: value.owner,
    data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
  };
}

/** A token account's amount; 0 if it doesn't exist. */
async function tokenAmount(address: Address): Promise<bigint> {
  const found = await account(address);
  if (!found || found.data.length < 72) return 0n;
  return getU64Decoder().decode(found.data, 64);
}

/** The cluster's clock (unix seconds): approvals follow it, not this machine's. */
async function chainNow(): Promise<bigint> {
  const found = await account(CLOCK_SYSVAR);
  if (!found) throw new Error("the cluster's clock can't be read");
  return Buffer.from(found.data).readBigInt64LE(32);
}

/** A landed transaction, once the node serves it. */
async function landed(signature: Signature) {
  // A node may know a signature's status a moment before the transaction.
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await rpc
      .getTransaction(signature, {
        ...confirmed,
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

/** What a landed transaction used: compute units, size and fee. */
async function measured(signature: Signature): Promise<string> {
  const found = await landed(signature);
  if (!found) return "not measured: the node doesn't serve the transaction yet";
  const bytes = getBase64Encoder().encode(found.transaction[0]).length;
  return `version ${found.version}, ${found.meta?.computeUnitsConsumed ?? "?"} compute units, ${bytes} bytes, fee ${found.meta?.fee ?? "?"} lamports`;
}

async function readGlobal(): Promise<Global> {
  const [address] = await findGlobalPda();
  return (await fetchGlobal(rpc, address, confirmed)).data;
}

/** Why something failed, for the output: a relay's code, else the error without any URL. */
function reasonOf(error: unknown): string {
  if (error instanceof PullRequestError) return error.code;
  if (error instanceof ClaimFeesRequestError) return error.code;
  if (!(error instanceof Error)) return "error";
  // The RPC URL may carry an API key: a message that names a URL stays out.
  return /https?:\/\//i.test(error.message)
    ? error.name
    : `${error.name}: ${error.message}`;
}

/** The System Program's transfer of `lamports` from `from` (who signs) to `to`. */
function transferSol(
  from: Address,
  to: Address,
  lamports: bigint
): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: "11111111111111111111111111111111" as Address,
    accounts: [
      { address: from, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

/**
 * Instructions in one version 1 transaction paid and signed by `signer`, its
 * budget measured by simulation, with the headroom the page's own trades
 * send with (app/lib/trade/send.ts). The measure alone is too tight for a
 * swap: DLMM Pro's costs a little more some seconds later, and a buy sent
 * with exactly what its simulation used ran out of compute units on
 * 2026-12-10 (ProgramFailedToComplete).
 */
async function sendAs(
  signer: TransactionSigner,
  instructions: readonly Instruction[]
): Promise<Signature> {
  const { value: lifetime } = await rpc.getLatestBlockhash(confirmed).send();
  const unmeasured = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  const measured = await estimateResourceLimitsFactory({ rpc })(unmeasured);
  const message = setTransactionMessageConfig(
    {
      computeUnitLimit: computeUnitBudget(measured.computeUnitLimit),
      loadedAccountsDataSizeLimit: loadedDataBudget(
        measured.loadedAccountsDataSizeLimit
      ),
    },
    unmeasured
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(transaction);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(transaction), {
      encoding: "base64",
    })
    .send();
  for (let attempt = 0; attempt < 90; attempt++) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err) throw new Error("the transaction failed on-chain");
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    )
      return signature;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("the transaction wasn't confirmed");
}

// ---------------------------------------------------------------- the generated members and their tokens

const members = await generatedMembers();

function memberNamed(name: string): GeneratedMember {
  const handle = name.toLowerCase().replace(/^fake_/, "");
  const member = members.find((candidate) => candidate.handle === handle);
  if (!member) refuse(`no generated member ${name}`);
  return member;
}

/**
 * A generated member's live token: its wallet, mint, record, pool, the
 * accounts a pull names, and its DLMM Pro record with the pool's accounts
 * it names. Null unless live; a retired token is said, and null too.
 */
async function liveTokenOf(member: GeneratedMember) {
  const wallet = await memberWallet(member.id);
  if (!wallet) return null;
  const [statePda] = await findTokenStatePda({ owner: wallet });
  const state = await fetchMaybeTokenState(rpc, statePda, confirmed);
  if (!state.exists || state.data.phase !== SalePhase.Live) return null;
  const mint = state.data.mint;
  const record = await fetchMaybeLaunchRecord(
    rpc,
    await findLaunchRecordAddress(mint),
    confirmed
  );
  if (!record.exists) return null;
  const pool = record.data.pool;
  // Where it trades, as its launch record says (app/lib/amm/venue.ts).
  let venue;
  try {
    venue = venueOf(record.data);
  } catch (error) {
    if (!(error instanceof RetiredTokenError)) throw error;
    say(
      `${member.handle}'s token TT ${state.data.number} is retired: left alone`
    );
    return null;
  }
  // Its DLMM Pro record names the pool's other accounts.
  const live = await readTokenVenue(createAccountReader(rpcUrl), mint);
  if (!live) return null;
  return {
    wallet,
    mint,
    number: state.data.number,
    record: record.data,
    ref: { mint, pool } satisfies PoolRef,
    accounts: await findPullAccounts({ owner: wallet, mint }),
    venue,
    /** The token's DLMM Pro record and the pool's accounts it names. */
    dlmm: live.dlmm,
  };
}
type LiveToken = NonNullable<Awaited<ReturnType<typeof liveTokenOf>>>;
/** A live token, on DLMM Pro. */
type DlmmToken = LiveToken;

/** Bench's origin as the global settings name it: the passkeys are made for it. */
function originOf(global: Global): string {
  return new TextDecoder().decode(
    Uint8Array.from(global.passkeyOrigin).subarray(0, global.passkeyOriginLen)
  );
}

// ---------------------------------------------------------------- the survey

async function survey() {
  const global = await readGlobal();
  const [benchFees] = await findBenchFeesPda();
  const rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();
  const collected = await balance(benchFees);
  const unset = global.treasury === "11111111111111111111111111111111";
  say(
    `treasury ${unset ? "NOT set (scripts/set-treasury.ts)" : global.treasury}; fees collected ${formatSol(
      collected > rentMinimum ? collected - rentMinimum : 0n
    )} SOL${collected === 0n ? " (the fee account doesn't exist yet)" : ""}`
  );
  say(
    `Bench's payer ${payer.address}: ${formatSol(await balance(payer.address))} SOL`
  );
  const config = await readPullConfig(BENCH_PROGRAM_ADDRESS);
  say(
    `pulls on ${config.cluster} go ${config.tip ? `through Jito, tip ${config.tip.lamports} lamports` : "through Bench's RPC (no Jito here)"}`
  );
  say(`generated members: ${members.length}`);
  const origin = originOf(global);
  for (const member of members) {
    const token = await liveTokenOf(member);
    if (!token) continue;
    await surveyDlmm(member, token, origin);
  }
}

// ---------------------------------------------------------------- trades

/** The trader's wallet as a signer, and the owner's live token; null (and a failure) without one. */
async function tradeParties(
  label: string,
  traderName: string,
  ownerName: string
) {
  const trader = memberNamed(traderName);
  const owner = memberNamed(ownerName);
  const token = await liveTokenOf(owner);
  if (!token) {
    say(`${label}: ${owner.handle} has no live token`);
    failures.push(label);
    return null;
  }
  const signer = await fakeTurnkeyWalletSigner(trader.xUserId);
  return {
    trader,
    owner,
    token,
    signer,
    held: async () =>
      tokenAmount(
        (await findTraderAccounts(signer.address, token.mint)).tokens
      ),
  };
}

async function buy(step: Extract<Step, { kind: "buy" }>) {
  const label = `${step.trader} buys ${step.owner}'s token for ${formatSol(step.lamports)} SOL`;
  const parties = await tradeParties(label, step.trader, step.owner);
  if (!parties) return;
  return await tradeOnDlmm(label, parties, {
    side: "buy",
    amount: step.lamports,
  });
}

async function sell(step: Extract<Step, { kind: "sell" }>) {
  const label = `${step.trader} sells ${step.owner}'s token (${typeof step.amount === "bigint" ? formatTokens(step.amount) : step.amount})`;
  const parties = await tradeParties(label, step.trader, step.owner);
  if (!parties) return;
  const holds = await parties.held();
  return await tradeOnDlmm(label, parties, {
    side: "sell",
    amount: step.amount === "all" ? holds : step.amount,
    all: step.amount === "all" || step.amount === holds,
  });
}

async function outside(step: Extract<Step, { kind: "outside" }>) {
  const label = `${step.trader} adds outside liquidity to ${step.owner}'s pool`;
  const parties = await tradeParties(label, step.trader, step.owner);
  if (!parties) return;
  return await outsideOnDlmm(step, parties);
}

/** A member sends SOL from their own wallet to another member's; `all` leaves their wallet empty. */
async function send(step: Extract<Step, { kind: "send" }>) {
  const from = memberNamed(step.from);
  const to = memberNamed(step.to);
  const signer = await fakeTurnkeyWalletSigner(from.xUserId);
  const toWallet = await memberWallet(to.id);
  if (!toWallet) return check(`${to.handle} has a wallet`, false);
  // One signature and no priority fee: what `all` leaves for the fee.
  const lamports =
    step.amount === "all"
      ? (await balance(signer.address)) - LAMPORTS_PER_SIGNATURE
      : step.amount;
  const label = `${from.handle} sends ${formatSol(lamports > 0n ? lamports : 0n)} SOL to ${to.handle}`;
  if (lamports <= 0n) {
    say(`${label}: their wallet holds too little`);
    failures.push(label);
    return;
  }
  try {
    const signature = await sendAs(signer, [
      getTransferInstruction({ from: signer, to: toWallet, lamports }),
    ]);
    const left = await balance(signer.address);
    say(
      `${label}: ${signature}; ${from.handle}'s wallet now holds ${formatSol(left)} SOL`
    );
    if (step.amount === "all")
      check(
        `${from.handle}'s wallet is empty`,
        left === 0n,
        `${left} lamports`
      );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

/**
 * Lamports sent, as anyone can beforehand, to the addresses whose rent
 * Bench's payer lends a claim, a collection or a pull of the owner's token
 * (giftOnDlmm).
 */
async function gift(step: Extract<Step, { kind: "gift" }>) {
  const label = `${step.from} sends ${formatSol(step.lamports)} SOL to the wrapped-SOL address of ${step.owner}'s token`;
  const parties = await tradeParties(label, step.from, step.owner);
  if (!parties) return;
  return await giftOnDlmm(step, parties);
}

// ---------------------------------------------------------------- the pull

/** What a page loads besides the chain: `GET /api/pull/config`, public values only. */
async function pageConfig(): Promise<PullPageConfig> {
  const { programId, benchPayer, rpId, origin, tip } = await readPullConfig(
    BENCH_PROGRAM_ADDRESS
  );
  return { programId, benchPayer, rpId, origin, tip };
}

/**
 * The owner's pull from `input`, as their browser makes it: the passkey, the
 * wallet, then one request to Bench, answered by the route's own handler
 * with the server's own wiring.
 */
async function pullFrom(
  owner: GeneratedMember,
  input: PullInput
): Promise<PullOutcome> {
  const passkey = await createSoftwarePasskeyFromSeed(
    input.config.origin,
    owner.xUserId
  );
  const now = Number(await chainNow()) * 1000;
  return pullLiquidity(input, {
    approve: ({ challenge }) => passkey.assert(challenge),
    signTransaction: (wire) => signAsMember(owner, wire),
    fetch: (path, init) =>
      handlePullRelay(new Request(new URL(path, input.config.origin), init), {
        sameOrigin: () => true,
        sessionUser: async () => ({ id: owner.id, xUserId: owner.xUserId }),
        // Generated members stand in for network members.
        isNetworkMember: async () => true,
        allow: allowPullRelay,
        dependencies: createPullRelayDependencies,
      }),
    now: () => now,
  });
}

async function pull(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): the pull ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  return await pullOnDlmm(owner, token);
}

// ---------------------------------------------------------------- a pull made elsewhere

/** Where the precompile's one signature and its key sit in the passkey check (app/lib/pull-keys/encoding.ts). */
const CHECK_PUBLIC_KEY_OFFSET = 2 + 14 + 64;
const CHECK_MESSAGE_OFFSET = CHECK_PUBLIC_KEY_OFFSET + 33;
/** WebAuthn's authenticator data: 32 bytes of RP ID hash, then the flags. */
const FLAGS_OFFSET = 32;

/**
 * A pull or a claim that landed, read back from its transaction: a
 * browser's, say, with a real passkey (`inspectDlmm`).
 */
async function inspect(signature: Signature) {
  if (!(await inspectDlmm(signature)))
    check(
      "the node serves the transaction, and it is a pull or a claim of Bench's",
      false
    );
}

// ---------------------------------------------------------------- the fees: Bench's collection and the owner's claim

/** The upkeep's dependencies as the settle job has them, noting every signature it sends. */
function upkeepWith(sent: Signature[]): UpkeepDependencies {
  const base = createSenderRpc(rpcUrl);
  return {
    accounts: createAccountReader(rpcUrl),
    sender: {
      benchPayer: payer,
      rpc: {
        ...base,
        send: async (transaction) => {
          sent.push(
            getSignatureFromTransaction(
              getTransactionDecoder().decode(
                getBase64Encoder().encode(transaction)
              )
            )
          );
          await base.send(transaction);
        },
      },
    },
  };
}

/** Of the signatures a sender tried, the one that landed without an error. */
async function landedOf(sent: readonly Signature[]): Promise<Signature | null> {
  for (const signature of sent) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    // A transaction signed again under a later blockhash never lands itself.
    if (status && !status.err) return signature;
  }
  return null;
}

/**
 * Where lamports go that were sent to the wrapped-SOL account's address
 * before a claim or a collection (fees.rs): they aren't fees. The fee payer
 * lends only what the account's rent still lacks and gets the whole rent
 * back, so up to that rent they end with the fee payer; the rest is unwrapped
 * into the token's SOL vault with the fees, and so is the owner's.
 */
async function sentAheadGoes(before: { sentAhead: bigint }) {
  const rent = await createAccountReader(rpcUrl).minimumBalance(165);
  const toPayer = before.sentAhead < rent ? before.sentAhead : rent;
  const split = { toPayer, toOwner: before.sentAhead - toPayer };
  if (before.sentAhead > 0n)
    say(
      `sent to the wrapped-SOL address beforehand: ${before.sentAhead} lamports; ${split.toPayer} of them go to the fee payer (the account's rent is ${rent}), ${split.toOwner} to the owner`
    );
  return split;
}

/** Bench's collection for one token now, with the settle job's own code and no threshold. */
async function collect(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): Bench collects its half ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  return await collectOnDlmm(token);
}

/**
 * A collection that would bring Bench nothing. Bench's code sends none; the
 * program's own refusal is read from a simulation of one built anyway, and
 * nothing is sent.
 */
async function expectCollectRefusal(owner: GeneratedMember) {
  say(
    `--- ${owner.handle} (member ${owner.id}): a collection with nothing in it ---`
  );
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  return await expectCollectRefusalOnDlmm(token);
}

/**
 * The owner's claim as their browser makes it, held to their own token's
 * claim before they sign, answered by the routes' own handlers with the
 * server's own wiring.
 */
async function claimAs(
  owner: GeneratedMember,
  token: LiveToken
): Promise<ClaimFeesOutcome> {
  const origin = (await pageConfig()).origin;
  const handlerDeps = (allow: (memberId: string) => boolean) => ({
    sameOrigin: () => true,
    sessionUser: async () => ({ id: owner.id, xUserId: owner.xUserId }),
    // Generated members stand in for network members.
    isNetworkMember: async () => true,
    allow,
    dependencies: () => createClaimFeesDependencies(allow),
  });
  return claimFees(askedClaimOf(token), {
    chain: pageChain(),
    signTransaction: (wire) => signAsMember(owner, wire),
    fetch: (path, init) => {
      const request = new Request(new URL(String(path), origin), init);
      return String(path).endsWith("/prepare")
        ? handleClaimFeesPrepare(request, handlerDeps(allowClaimFeesPrepare))
        : handleClaimFeesRelay(request, handlerDeps(allowClaimFeesRelay));
    },
  });
}

/**
 * Where the page's claim reads Bench's payer: the program's global settings,
 * through the browser's RPC. The page finds that RPC by asking Bench's own
 * `/api/trade/config` (app/lib/trusted-sale/client.ts: browserChain), which
 * no server answers here, so without this every claim of this script ended
 * in `settings_unread`, since the claim is held to the payer the chain names
 * (the second review's H-37, 2026-11-28).
 */
const pageChain = () =>
  createTrustedSaleChain(
    createPullChainReader(serverEnv.PUBLIC_SOLANA_RPC_URL)
  );

/** What the owner's page has read for a claim: their wallet, their token and its pool, and the pool's accounts its DLMM Pro record names. */
const askedClaimOf = (token: LiveToken) => ({
  wallet: token.wallet,
  mint: token.mint,
  pool: token.ref.pool,
  dlmm: token.dlmm.accounts,
});

/** What the owner's page shows before they claim, read from the browser's RPC. */
async function shownTo(token: LiveToken) {
  return loadClaimable(
    createFeeChainReader(serverEnv.PUBLIC_SOLANA_RPC_URL),
    BENCH_PROGRAM_ADDRESS,
    {
      owner: token.wallet,
      mint: token.mint,
      pool: token.ref.pool,
      dlmm: token.dlmm.accounts,
    }
  );
}

async function claim(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): the claim ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  return await claimOnDlmm(owner, token);
}

/** A claim Bench must refuse before the owner signs: nothing is prepared, signed or sent. */
async function expectClaimRefusal(owner: GeneratedMember) {
  say(
    `--- ${owner.handle} (member ${owner.id}): a claim Bench must refuse ---`
  );
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  return await expectClaimRefusalOnDlmm(owner, token);
}

// ---------------------------------------------------------------- Bench's fees

/** Forwards what has collected to the treasury now, with the settle job's own code and no threshold. */
async function sweep() {
  say("--- Bench's share of the fees, to the treasury ---");
  /** What the sender sent, to find the sweep's own transaction. */
  const sentNow: Signature[] = [];
  const deps = upkeepWith(sentNow);
  const collected = await readCollectedFees(deps);
  if (!collected.treasury)
    return check("a treasury is set", false, "scripts/set-treasury.ts");
  const treasury = collected.treasury;
  const treasuryBefore = await balance(treasury);
  const payerBefore = await balance(payer.address);
  say(
    `collected: ${formatSol(collected.lamports)} SOL; the treasury ${treasury} holds ${formatSol(treasuryBefore)} SOL`
  );
  const outcome = await sweepTreasury(deps, { minLamports: 1n });
  if (outcome.status !== "swept") {
    say(
      `sweep: ${outcome.status}${"kind" in outcome ? ` (${outcome.kind})` : ""}`
    );
    failures.push("the sweep");
    return;
  }
  for (const signature of sentNow) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    // A transaction signed again under a later blockhash never lands itself.
    if (!status || status.err) continue;
    say(`sweep: ${signature} (${await measured(signature)})`);
  }
  check(
    "the treasury gained exactly what had collected",
    (await balance(treasury)) - treasuryBefore === collected.lamports,
    `${collected.lamports} lamports`
  );
  check(
    "Bench's fee account is back at its rent minimum",
    (await readCollectedFees(deps)).lamports === 0n
  );
  check(
    "Bench's payer paid the fee, nothing else",
    payerBefore - (await balance(payer.address)) === 5_000n,
    `${payerBefore - (await balance(payer.address))} lamports`
  );
}

// ---------------------------------------------------------------- tokens on DLMM Pro

/** Prints and counts the named checks of a read-back (scripts/lib/dlmm-devnet*.ts). */
function report(checks: readonly Check[]) {
  for (const { name, ok, detail } of checks) check(name, ok, detail);
}

/** `getTransaction` with the "json" encoding, as far as it is read here. */
type JsonTransaction = RpcTransaction & {
  version?: number | "legacy";
  meta:
    | (NonNullable<RpcTransaction["meta"]> & {
        fee: bigint | number;
        preBalances: readonly (bigint | number)[];
        postBalances: readonly (bigint | number)[];
        computeUnitsConsumed?: bigint | number;
      })
    | null;
  transaction: RpcTransaction["transaction"] & {
    message: { header: { numRequiredSignatures: number } };
  };
};

/**
 * A landed transaction as the node serves it with the "json" encoding:
 * every instruction that ran in it, the program's calls to itself among
 * them (app/lib/chain/transactions.ts); its own instructions with their
 * accounts; its signers, the fee payer first; and its fee. Null if the node
 * doesn't serve it.
 */
async function served(signature: Signature) {
  // A node may know a signature's status a moment before the transaction.
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = (await rpc
      .getTransaction(signature, {
        ...confirmed,
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send()) as unknown as JsonTransaction | null;
    if (found) {
      const watch = toWatchTransaction(signature, found);
      const keys = watch.accountKeys;
      const own = (found.transaction.message.instructions ?? []).map(
        (instruction) => ({
          programAddress: keys[instruction.programIdIndex],
          accounts: instruction.accounts.map((index) => keys[index]),
          data: new Uint8Array(getBase58Encoder().encode(instruction.data)),
        })
      );
      return {
        found,
        watch,
        own,
        signers: keys.slice(
          0,
          found.transaction.message.header.numRequiredSignatures
        ),
        fee: BigInt(found.meta?.fee ?? 0),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}
type Served = NonNullable<Awaited<ReturnType<typeof served>>>;

/** The event of `kind` that the transaction's DLMM Pro instruction wrote as the program's call to itself; never read from the log. */
function dlmmEventIn<Kind extends "pull" | "claim" | "collect">(
  transaction: Served | null,
  mint: Address,
  kind: Kind
) {
  return dlmmEventInTransaction(transaction?.watch ?? null, mint, kind);
}

/**
 * A DLMM Pro token's pool and Bench's accounts around it, as the chain has
 * them now, in one request: the market (app/lib/server/market-chain.ts's
 * rule, scripts/lib/dlmm-devnet-pull.ts: dlmmMarketOf), the token amounts,
 * the wallets, and what lies at the four addresses whose rent Bench's payer
 * lends.
 */
async function dlmmRead(token: DlmmToken) {
  const { record, accounts: pool } = token.dlmm;
  const order = await findDlmmOrderAddresses({
    mint: token.mint,
    tokenState: token.accounts.tokenState,
  });
  const [
    poolAccount,
    floorTickArray,
    topTickArray,
    position,
    vault,
    reserveX,
    reserveY,
    owner,
    payerAccount,
    benchFees,
    saleVault,
    wsol,
    orderNftMint,
    orderNftAccount,
    limitOrder,
  ] = await createAccountReader(rpcUrl).getAccounts([
    pool.pool,
    pool.tickArrayLower,
    pool.tickArrayUpper,
    pool.position,
    token.accounts.tokenVault,
    pool.reserveX,
    pool.reserveY,
    token.wallet,
    payer.address,
    token.accounts.benchFees,
    token.accounts.saleVault,
    token.accounts.pullWsol,
    order.orderNftMint,
    order.orderNftAccount,
    order.limitOrder,
  ]);
  const vaultTokens = tokenAmountOf(vault?.data) ?? 0n;
  return {
    market: dlmmMarketOf({
      mint: token.mint,
      record,
      pool: poolAccount,
      floorTickArray,
      topTickArray,
      position,
      vaultTokens,
    }),
    vaultTokens,
    reserveXTokens: tokenAmountOf(reserveX?.data) ?? 0n,
    reserveYLamports: tokenAmountOf(reserveY?.data) ?? 0n,
    owner: owner?.lamports ?? 0n,
    payer: payerAccount?.lamports ?? 0n,
    benchFees: benchFees?.lamports ?? 0n,
    saleVault: saleVault?.lamports ?? 0n,
    wsolExists: wsol !== null,
    wsolLying: wsol?.lamports ?? 0n,
    orderLying: [
      orderNftMint?.lamports ?? 0n,
      orderNftAccount?.lamports ?? 0n,
      limitOrder?.lamports ?? 0n,
    ] as const,
  };
}

/** The survey's lines for a token: the price against the floor, what the pool says of itself, "trusted with", the pulls, the keys and the fees. */
async function surveyDlmm(
  member: GeneratedMember,
  token: DlmmToken,
  origin: string
) {
  const now = await dlmmRead(token);
  const { market } = now;
  const [pullKeysPda] = await findPullKeysPda({ owner: token.wallet });
  const pullKeys = await fetchMaybePullKeys(rpc, pullKeysPda, confirmed);
  const passkey = await createSoftwarePasskeyFromSeed(origin, member.xUserId);
  const seeded =
    pullKeys.exists &&
    pullKeys.data.keys
      .slice(0, pullKeys.data.keyCount)
      .some((key) => sameKey(Uint8Array.from(key), passkey.publicKey));
  say(
    `${member.handle} (member ${member.id}): TT ${token.number} on DLMM Pro, price ${dlmmPriceLine(market, token.dlmm.record)}, trusted with ${formatSol(
      market.trustedWith
    )} SOL (what a pull would pay)${market.opened ? ", POOL OPENED: its pulls have ended, and a claim pays only what waits" : ""}${
      market.paused
        ? `, POOL PAUSED (status ${market.header?.poolStatus}): no pull while it is`
        : ""
    }, ${formatTokens(now.vaultTokens)} tokens in the vault, pulls ${token.record.pulls}, pull keys ${
      pullKeys.exists
        ? `${pullKeys.data.keyCount} (counter ${pullKeys.data.counter}${seeded ? ", this script's software passkey among them" : ", NOT this script's software passkey"})`
        : "none"
    }, wallet ${token.wallet} with ${formatSol(now.owner)} SOL`
  );
  try {
    const fees = await readFeeState(createAccountReader(rpcUrl), {
      owner: token.wallet,
      mint: token.mint,
      pool: token.ref.pool,
      dlmm: token.dlmm.accounts,
    });
    say(
      `    fees: ${formatSol(fees.fees)} SOL unclaimed in the position (${formatSol(fees.bench)} SOL of it Bench's half), ${formatSol(
        fees.waiting
      )} SOL waiting for the owner in the token's SOL vault; a claim would pay the owner ${formatSol(fees.owner)} SOL`
    );
  } catch (error) {
    say(`    fees: can't be read (${reasonOf(error)})`);
  }
}

/** The token's pool read as a Bench pool, the way the trade box reads it (app/lib/dlmm/pool.ts); null for one Bench doesn't quote. */
async function dlmmBenchPool(token: DlmmToken) {
  const { accounts } = token.dlmm;
  const [pool, floorTickArray, topTickArray] = await createAccountReader(
    rpcUrl
  ).getAccounts([
    accounts.pool,
    accounts.tickArrayLower,
    accounts.tickArrayUpper,
  ]);
  return benchPoolOf({
    address: accounts.pool,
    mint: token.mint,
    pool,
    floorTickArray,
    topTickArray,
  });
}

type DlmmParties = NonNullable<Awaited<ReturnType<typeof tradeParties>>> & {
  token: DlmmToken;
};

/**
 * `--buy` and `--sell` on a DLMM Pro token, as anyone can trade: DLMM Pro's
 * swap through the app's own builder (app/lib/amm/trade-instructions.ts),
 * from the trader's own wallet, which pays its fee, with no referral
 * account and a minimum of one base unit or lamport. A sale larger than the
 * trader holds, or than the pool can pay for (DLMM Pro takes a sale whole
 * or not at all), is refused before anything is sent.
 */
async function tradeOnDlmm(
  label: string,
  parties: DlmmParties,
  order: { side: "buy" | "sell"; amount: bigint; all?: boolean }
) {
  const { token, signer, held } = parties;
  try {
    const pool = await dlmmBenchPool(token);
    if (!pool) {
      say(
        `${label}: the pool doesn't read as Bench's (opened, swaps switched off, or changed): nothing sent`
      );
      failures.push(label);
      return;
    }
    const before = await held();
    if (order.side === "sell") {
      const most = maxSellTokens(pool);
      if (order.amount <= 0n || order.amount > before || order.amount > most) {
        say(
          `${label}: ${
            order.amount <= 0n
              ? "nothing to sell"
              : order.amount > before
                ? `needs ${formatTokens(order.amount)} tokens, the trader holds ${formatTokens(before)}`
                : `the pool can pay for ${formatTokens(most)} tokens at the most: nothing sent`
          }`
        );
        failures.push(label);
        return;
      }
    }
    const signature = await sendAs(
      signer,
      await getTradeInstructionsFor(token.venue, pool, {
        trader: signer,
        side: order.side,
        amountIn: order.amount,
        minimumOut: 1n,
        referralAccount: null,
        sellsAll: order.all === true,
        // The trade's own wrapped-SOL account, as the page draws one.
        wsol: {
          seed: newTradeWsolSeed(),
          rent: await rpc.getMinimumBalanceForRentExemption(165n).send(),
        },
      })
    );
    const moved = (await held()) - before;
    say(
      `${label}: ${signature}; ${formatTokens(moved < 0n ? -moved : moved)} tokens; price now ${dlmmPriceLine(
        (await dlmmRead(token)).market,
        token.dlmm.record
      )}`
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

/** `instructions` in a version 1 transaction of `signer`'s, simulated with fixed limits and never sent: how the node says it would end. */
async function simulateAs(
  signer: TransactionSigner,
  instructions: readonly Instruction[]
) {
  const { value: lifetime } = await rpc.getLatestBlockhash(confirmed).send();
  const transaction = await signTransactionMessageWithSigners(
    setTransactionMessageConfig(
      {
        computeUnitLimit: 400_000,
        loadedAccountsDataSizeLimit: SEVERAL_PROGRAMS_LOADED_DATA_LIMIT,
      },
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions(instructions, m)
      )
    )
  );
  const { value } = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
      encoding: "base64",
      commitment: "confirmed",
      sigVerify: false,
    })
    .send();
  return { err: value.err as unknown, logs: value.logs };
}

/**
 * `--outside` on a DLMM Pro token: a position of the trader's own over the
 * program's range, built from DLMM Pro's interface file, which DLMM Pro
 * must refuse in a pool closed to everyone but the token state
 * (`InvalidActivationAccess`, 6040). Simulated only: nothing is sent, and
 * the SOL amount isn't used. Devnet's check that a Bench pool is closed.
 */
async function outsideOnDlmm(
  step: Extract<Step, { kind: "outside" }>,
  parties: DlmmParties
) {
  const label = `${step.trader} opens a position of their own in ${step.owner}'s pool`;
  const { token, signer } = parties;
  const { record, accounts } = token.dlmm;
  try {
    const nftMint = await generateKeyPairSigner();
    const simulation = await simulateAs(signer, [
      await getOutsidePositionInstruction({
        pool: accounts.pool,
        owner: signer,
        nftMint,
        floorTick: record.floorTick,
        topTick: record.topTick,
        tickArrayLower: accounts.tickArrayLower,
        tickArrayUpper: accounts.tickArrayUpper,
      }),
    ]);
    say(
      `${label}: over the program's range, ticks ${record.floorTick} to ${record.topTick}, simulated only (nothing is sent; the ${formatSol(step.lamports)} SOL isn't used)`
    );
    report(outsideRefusalChecks(simulation));
    for (const line of (simulation.logs ?? [])
      .filter((line) => line.includes("Error"))
      .slice(-2))
      say(`    ${line}`);
    check(
      "nothing was sent: no position lives at its address",
      (await account(await findDlmmPositionAddress(nftMint.address))) === null
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

/**
 * `--gift` on a DLMM Pro token: `<SOL>` to each of the four addresses whose
 * rent Bench's payer lends (docs/dlmm-pro.md, section 2, item 8): the
 * wrapped-SOL account a claim, a collection or a pull creates, and the
 * pull's temporary order's three accounts, as anyone can. A first payment
 * to an address must cover an empty account's rent. The next claim,
 * collection or pull must go through all the same; its read-back says
 * where the lamports went.
 */
async function giftOnDlmm(
  step: Extract<Step, { kind: "gift" }>,
  parties: DlmmParties
) {
  const label = `${step.from} sends ${formatSol(step.lamports)} SOL to each of the four addresses whose rent Bench's payer lends for ${step.owner}'s token`;
  const { token, signer } = parties;
  try {
    const order = await findDlmmOrderAddresses({
      mint: token.mint,
      tokenState: token.accounts.tokenState,
    });
    const to = [
      token.accounts.pullWsol,
      order.orderNftMint,
      order.orderNftAccount,
      order.limitOrder,
    ];
    const signature = await sendAs(
      signer,
      to.map((address) =>
        getTransferInstruction({
          from: signer,
          to: address,
          lamports: step.lamports,
        })
      )
    );
    const now = await createAccountReader(rpcUrl).getAccounts(to);
    say(
      `${label}: ${signature}; the wrapped-SOL address now holds ${formatSol(now[0]?.lamports ?? 0n)} SOL, the order's three ${now
        .slice(1)
        .map((found) => formatSol(found?.lamports ?? 0n))
        .join(", ")} SOL`
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

/** What a claim or a collection of a DLMM Pro token can change, read before and after: the page's numbers and the chain's. */
async function dlmmFeeSnapshot(token: DlmmToken) {
  const fees = await readFeeState(createAccountReader(rpcUrl), {
    owner: token.wallet,
    mint: token.mint,
    pool: token.ref.pool,
    dlmm: token.dlmm.accounts,
  });
  const now = await dlmmRead(token);
  const snapshot: DlmmFeeSnapshot = {
    fees: {
      fees: fees.fees,
      bench: fees.bench,
      waiting: fees.waiting,
      owner: fees.owner,
    },
    sqrtPrice: now.market.sqrtPrice,
    rangeLiquidity: now.market.rangeLiquidity,
    positionLiquidity: now.market.positionLiquidity,
    vaultTokens: now.vaultTokens,
    reserveYLamports: now.reserveYLamports,
    owner: now.owner,
    payer: now.payer,
    benchFees: now.benchFees,
  };
  return {
    fees,
    snapshot,
    /** Lamports someone sent to the wrapped-SOL account's address beforehand; 0 as a rule. */
    sentAhead: now.wsolLying,
    opened: fees.opened === true,
  };
}

/** Bench's collection of a DLMM Pro token, with the settle job's own code: `dlmm_collect_fees`, its event from the program's call to itself. */
async function collectOnDlmm(token: DlmmToken) {
  const before = await dlmmFeeSnapshot(token);
  say(
    `before: ${formatSol(before.fees.fees)} SOL unclaimed in the position, ${formatSol(before.fees.bench)} SOL of it Bench's half; ${formatSol(before.fees.waiting)} SOL waiting for the owner`
  );
  const ahead = await sentAheadGoes(before);
  const sent: Signature[] = [];
  const outcome = await collectFees(token.mint, upkeepWith(sent), {
    minLamports: 1n,
  });
  if (outcome.status !== "collected") {
    say(
      `collect: ${outcome.status}${"kind" in outcome ? ` (${outcome.kind})` : ""}`
    );
    failures.push("the collection");
    return;
  }
  const signature = await landedOf(sent);
  if (!signature) return check("the collection's transaction is found", false);
  say(`collect: ${signature} (${await measured(signature)})`);
  const after = await dlmmFeeSnapshot(token);
  const landedTx = await served(signature);
  report(
    dlmmCollectChecks({
      mint: token.mint,
      before: before.snapshot,
      after: after.snapshot,
      event: dlmmEventIn(landedTx, token.mint, "collect"),
      ahead,
      fee: landedTx?.fee ?? -1n,
    })
  );
}

/**
 * A collection that would bring Bench nothing, on DLMM Pro: Bench's code
 * sends none, and the program refuses one built anyway, in simulation only:
 * `NothingToCollect`, or `UnexpectedDlmmPool` for a pool DLMM Pro opened.
 */
async function expectCollectRefusalOnDlmm(token: DlmmToken) {
  const before = await dlmmFeeSnapshot(token);
  check(
    "the position holds nothing for Bench",
    before.fees.bench === 0n,
    before.opened
      ? "DLMM Pro opened the pool"
      : `${before.fees.fees} lamports of fees in the position`
  );
  const sent: Signature[] = [];
  const outcome = await collectFees(token.mint, upkeepWith(sent), {
    minLamports: 1n,
  });
  check(
    "Bench's code sends no collection",
    outcome.status === "below-threshold" && sent.length === 0,
    outcome.status
  );
  const [refusal, code] = before.opened
    ? ["UnexpectedDlmmPool", BENCH_ERROR__UNEXPECTED_DLMM_POOL]
    : ["NothingToCollect", BENCH_ERROR__NOTHING_TO_COLLECT];
  const simulated = await sendBenchTransaction(
    {
      instructions: [
        await buildDlmmCollectFeesInstruction({
          payer: payer.address,
          owner: token.wallet,
          mint: token.mint,
          accounts: token.dlmm.accounts,
        }),
      ],
      signers: [],
      computeUnitLimit: DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      landed: async () => false,
    },
    {
      benchPayer: payer,
      rpc: {
        ...createSenderRpc(rpcUrl),
        // The simulation comes first and must fail: nothing may be sent.
        send: async () => {
          throw new Error(
            "a collection with nothing in it was about to be sent"
          );
        },
      },
    }
  );
  check(
    `the program refuses one built anyway (${refusal}), in simulation`,
    simulated.status === "failed" &&
      simulated.kind === "simulation-failed" &&
      (simulated.logs ?? []).some((line) =>
        line.includes(`Error Number: ${code}.`)
      ),
    simulated.status === "failed" ? simulated.kind : simulated.status
  );
  const after = await dlmmFeeSnapshot(token);
  check(
    "nothing moved",
    after.snapshot.owner === before.snapshot.owner &&
      after.snapshot.payer === before.snapshot.payer &&
      after.snapshot.benchFees === before.snapshot.benchFees &&
      after.fees.waiting === before.fees.waiting
  );
}

/** The owner's claim of a DLMM Pro token, as their browser makes it, and its read-back: its event from the program's call to itself. */
async function claimOnDlmm(owner: GeneratedMember, token: DlmmToken) {
  const before = await dlmmFeeSnapshot(token);
  const shown = await shownTo(token);
  say(
    `before: ${formatSol(before.fees.fees)} SOL unclaimed in the position (${formatSol(before.fees.bench)} SOL Bench's half), ${formatSol(
      before.fees.waiting
    )} SOL waiting; the wallet holds ${formatSol(before.snapshot.owner)} SOL`
  );
  check(
    "the owner's page shows what Bench's server reads",
    shown !== null &&
      shown.owner === before.fees.owner &&
      shown.bench === before.fees.bench &&
      shown.waiting === before.fees.waiting,
    shown ? `a claim pays ${shown.owner} lamports` : "nothing to show"
  );
  check("the page offers the claim", shown?.payable === true);
  const ahead = await sentAheadGoes(before);

  let outcome: ClaimFeesOutcome;
  try {
    outcome = await claimAs(owner, token);
  } catch (error) {
    say(`claim: FAILED (${reasonOf(error)})`);
    if (error instanceof ClaimFeesRequestError)
      for (const line of (error.logs ?? []).slice(-12)) say(`    ${line}`);
    failures.push("the claim");
    return;
  }
  const signature = outcome.signature as Signature;
  say(`claim: ${signature} (${await measured(signature)})`);
  const after = await dlmmFeeSnapshot(token);
  const landedTx = await served(signature);
  report(
    dlmmClaimChecks({
      mint: token.mint,
      owner: token.wallet,
      before: before.snapshot,
      after: after.snapshot,
      told: outcome.payout,
      event: dlmmEventIn(landedTx, token.mint, "claim"),
      ahead,
      fee: landedTx?.fee ?? -1n,
    })
  );
}

/** A claim of a DLMM Pro token that Bench must refuse before the owner signs: nothing is prepared, signed or sent. */
async function expectClaimRefusalOnDlmm(
  owner: GeneratedMember,
  token: DlmmToken
) {
  const before = await dlmmFeeSnapshot(token);
  const shown = await shownTo(token);
  say(
    `a claim would pay ${formatSol(before.fees.owner)} SOL into a wallet that holds ${formatSol(before.snapshot.owner)} SOL (rent minimum ${formatSol(before.fees.rentMinimum)} SOL)${before.opened ? "; DLMM Pro opened the pool" : ""}`
  );
  check(
    "the owner's page offers no claim",
    shown?.payable === false,
    shown?.refusal ?? "nothing to show"
  );
  let signed = 0;
  let code = "accepted";
  try {
    await claimFees(askedClaimOf(token), {
      chain: pageChain(),
      signTransaction: (wire) => {
        signed += 1;
        return signAsMember(owner, wire);
      },
      fetch: (path, init) =>
        handleClaimFeesPrepare(
          new Request(new URL(String(path), "http://localhost"), init),
          {
            sameOrigin: () => true,
            sessionUser: async () => ({
              id: owner.id,
              xUserId: owner.xUserId,
            }),
            isNetworkMember: async () => true,
            allow: allowClaimFeesPrepare,
            dependencies: () =>
              createClaimFeesDependencies(allowClaimFeesPrepare),
          }
        ),
    });
  } catch (error) {
    code = reasonOf(error);
  }
  check(
    "Bench refuses to prepare it, with the reason the page gave",
    shown?.refusal != null && code === shown.refusal,
    code
  );
  check("nothing was signed", signed === 0);
  const after = await dlmmFeeSnapshot(token);
  check(
    "nothing moved",
    after.snapshot.owner === before.snapshot.owner &&
      after.snapshot.payer === before.snapshot.payer &&
      after.snapshot.benchFees === before.snapshot.benchFees &&
      after.fees.fees >= before.fees.fees &&
      after.fees.waiting === before.fees.waiting
  );
}

/** What a pull of a DLMM Pro token can change, as the chain has it now (scripts/lib/dlmm-devnet-pull.ts: PullSnapshot). */
async function dlmmPullSnapshot(
  token: DlmmToken,
  pulls: number,
  counter: bigint
): Promise<PullSnapshot & { wsolExists: boolean }> {
  const now = await dlmmRead(token);
  return {
    sqrtPrice: now.market.sqrtPrice,
    tickCurrent: now.market.tickCurrent,
    rangeLiquidity: now.market.rangeLiquidity,
    positionLiquidity: now.market.positionLiquidity,
    vaultTokens: now.vaultTokens,
    reserveXTokens: now.reserveXTokens,
    reserveYLamports: now.reserveYLamports,
    owner: now.owner,
    payer: now.payer,
    benchFees: now.benchFees,
    saleVault: now.saleVault,
    wsolLying: now.wsolLying,
    orderLying: now.orderLying,
    pulls,
    counter,
    wsolExists: now.wsolExists,
  };
}

/**
 * The pull of a token, as the owner's browser makes it (its page, passkey,
 * wallet and Bench's relay), and the script's read-back
 * (scripts/lib/dlmm-devnet-pull.ts: dlmmPullChecks): what the page showed
 * before it ("trusted with", from the market's snapshot, and the claim box)
 * against what the pool paid out and the owner received; the price on the
 * floor; Bench's payer as it was, or higher by exactly the gifts; the pull's
 * event from the program's call to itself.
 */
async function pullOnDlmm(owner: GeneratedMember, token: DlmmToken) {
  const config = await pageConfig();
  const global = await readGlobal();
  check(
    "the server's passkey origin is the one in the global settings",
    config.origin === originOf(global),
    config.origin
  );
  // The owner pays the pull's fee and the tip (since step 10, part 6); a
  // wallet short of its minimum plus those gets the difference first.
  const rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();
  const tokenAccountRent = await rpc
    .getMinimumBalanceForRentExemption(165n)
    .send();
  const tip = config.tip ? BigInt(config.tip.lamports) : 0n;
  const needs = pullWalletNeeds({
    walletMinimum: rentMinimum,
    tipLamports: tip,
  });
  const held = await balance(token.wallet);
  if (held < needs) {
    await sendAs(payerSigner, [
      transferSol(payer.address, token.wallet, needs - held),
    ]);
    say(
      `the owner's wallet held ${formatSol(held)} SOL: given ${formatSol(needs - held)} SOL for the pull's fee and tip`
    );
  }

  // The page: read from the browser's RPC, before the owner decides. What
  // it shows: "trusted with" as the market's snapshot has it, and the claim
  // box.
  const loaded = await loadPullInput(
    createPullChainReader(serverEnv.PUBLIC_SOLANA_RPC_URL),
    config,
    token.wallet
  );
  if (loaded.status !== "ready")
    return check("the owner's page has a pull ready", false, loaded.status);
  const snapshot = await readMarketSnapshot({
    reader: createAccountReader(rpcUrl),
    listLiveTokens: async () => [{ number: token.number, mint: token.mint }],
  });
  const trustedWith = snapshot.tokens.find(
    (shown) => shown.mint === token.mint
  )?.trustedWithLamports;
  const claimBox = await shownTo(token);
  if (trustedWith === undefined || !claimBox)
    return check(
      "the owner's page shows 'trusted with' and what a claim would pay",
      false
    );
  const record = token.dlmm.record;
  const before = await dlmmPullSnapshot(
    token,
    token.record.pulls,
    loaded.input.pullKeys.counter
  );
  say(
    `before: price ${dlmmPriceLine(before, record)}, trusted with ${formatSol(trustedWith)} SOL, a claim would pay ${formatSol(
      claimBox.owner
    )} SOL (fees ${formatSol(claimBox.fees)} SOL, ${formatSol(claimBox.waiting)} SOL waiting), ${formatTokens(before.vaultTokens)} tokens in the vault, pulls ${token.record.pulls}, counter ${loaded.input.pullKeys.counter}`
  );

  let outcome: PullOutcome;
  try {
    outcome = await pullFrom(owner, loaded.input);
  } catch (error) {
    say(`pull: FAILED (${reasonOf(error)})`);
    if (error instanceof PullRequestError)
      for (const line of (error.logs ?? []).slice(-12)) say(`    ${line}`);
    failures.push("the pull");
    return;
  }
  if (outcome.status !== "landed") {
    say(
      `pull: ${outcome.status}${"signature" in outcome ? ` (${outcome.signature})` : ""}`
    );
    failures.push("the pull");
    return;
  }
  const signature = outcome.signature as Signature;
  say(`pull: ${signature} (${await measured(signature)})`);

  // The read-back. The event comes from the program's call to itself, whole
  // where the node cut the log.
  const landedTx = await served(signature);
  const event = dlmmEventIn(landedTx, token.mint, "pull");
  if (landedTx?.watch.logMessages?.at(-1) === "Log truncated")
    say(
      "the node cut the pull's log: its event is read from the program's call to itself all the same"
    );
  const recorded = (await liveTokenOf(owner))?.record;
  const keys = await readPullKeysState(
    createPullChainReader(rpcUrl),
    BENCH_PROGRAM_ADDRESS,
    token.wallet
  );
  const after = await dlmmPullSnapshot(
    token,
    recorded?.pulls ?? -1,
    keys?.counter ?? -1n
  );
  if (event)
    say(
      `the owner's wallet gained ${formatSol(after.owner - before.owner)} SOL; paid ${formatSol(event.paid)} SOL; fees claimed ${formatSol(
        event.feesClaimed
      )} SOL, Bench's half ${formatSol(event.benchFees)} SOL; the pull's own sale sold ${formatTokens(event.tokensSold)} tokens; the restart's liquidity ${event.restartLiquidity}`
    );
  report(
    dlmmPullChecks({
      mint: token.mint,
      owner: token.wallet,
      record,
      shown: {
        trustedWith,
        fees: claimBox.fees,
        bench: claimBox.bench,
        owner: claimBox.owner,
      },
      before,
      after,
      event,
      fee: landedTx?.fee ?? PULL_FEE_LAMPORTS,
      tip,
      rents: { wallet: rentMinimum, tokenAccount: tokenAccountRent },
    })
  );
  say(
    `after: price ${dlmmPriceLine(after, record)}, ${formatSol(after.reserveYLamports)} SOL in the pool's reserve, ${formatTokens(
      after.vaultTokens
    )} tokens in the vault`
  );
}

/**
 * `--inspect` of a DLMM Pro pull or claim made elsewhere: what was sent,
 * for a pull which key approved it and how, and what the program recorded,
 * its event read from the program's call to itself. False for any other
 * transaction, and for one the node doesn't serve.
 */
async function inspectDlmm(signature: Signature): Promise<boolean> {
  const landedTx = await served(signature);
  if (!landedTx) return false;
  const kinds = landedTx.own
    .filter(({ programAddress }) => programAddress === BENCH_PROGRAM_ADDRESS)
    .map(({ data }) => dlmmInstructionKindOf(data));
  if (kinds.includes("pull")) await inspectDlmmPull(signature, landedTx);
  else if (kinds.includes("claim")) await inspectDlmmClaim(signature, landedTx);
  else return false;
  return true;
}

/** When and how a transaction landed, for the output. */
function landedLine(transaction: Served, what: string): string {
  const { found } = transaction;
  return `landed ${found.blockTime ? new Date(Number(found.blockTime) * 1000).toISOString() : "at an unknown time"} in slot ${found.slot}: version ${found.version}, ${found.meta?.computeUnitsConsumed ?? "?"} compute units, fee ${transaction.fee} lamports, ${what}`;
}

/** A DLMM Pro pull made elsewhere (in a browser, say, with a real passkey), read back from its transaction. */
async function inspectDlmmPull(signature: Signature, transaction: Served) {
  say(`--- the pull ${signature}, on DLMM Pro ---`);
  const { found, watch, own, signers } = transaction;
  say(
    landedLine(
      transaction,
      `${own.length} instructions${own.length > 2 ? " (with a tip)" : ""}`
    )
  );
  check("it landed without an error", !watch.failed);
  check("a version 1 transaction", found.version === 1, `${found.version}`);
  // The owner pays a pull's fee: the first signer, Bench's payer the other.
  check(
    "the owner's wallet paid, and Bench's payer signed too",
    signers.length === 2 && signers[1] === payer.address
  );
  const [passkeyCheck, withdrawAll] = own;
  if (
    passkeyCheck?.programAddress !== SECP256R1_PROGRAM_ADDRESS ||
    withdrawAll?.programAddress !== BENCH_PROGRAM_ADDRESS ||
    dlmmInstructionKindOf(withdrawAll.data) !== "pull"
  )
    return check("the passkey check, then Bench's dlmm_withdraw_all", false);
  let approval;
  try {
    ({ approval } = getDlmmWithdrawAllInstructionDataDecoder().decode(
      withdrawAll.data
    ));
  } catch {
    return check("the second instruction is dlmm_withdraw_all", false);
  }
  // The owner is dlmm_withdraw_all's second account, the mint its eighth.
  const owner = withdrawAll.accounts[1];
  const mint = withdrawAll.accounts[7];
  check("the owner's wallet is the one that paid", owner === signers[0]);
  if (!owner || !mint) return;

  // The passkey: its key, and what the authenticator said about the approval.
  const check1 = passkeyCheck.data;
  const key = check1.subarray(CHECK_PUBLIC_KEY_OFFSET, CHECK_MESSAGE_OFFSET);
  const flags = check1[CHECK_MESSAGE_OFFSET + FLAGS_OFFSET];
  const said = [
    flags & 0x01 ? "user present" : "",
    flags & 0x04 ? "user verified" : "",
    flags & 0x08 ? "a passkey that can be synced" : "",
    flags & 0x10 ? "backed up" : "",
  ].filter(Boolean);
  const format =
    approval.clientData.__kind === "Standard"
      ? "the standard client data"
      : approval.clientData.__kind === "ChromeExtra"
        ? "client data with Chrome's extra member"
        : `client data sent in full (${approval.clientData.fields[0].length} bytes)`;
  say(
    `approved by the passkey ${bytesToHex(key).slice(0, 16)}… with ${format}; the authenticator says: ${said.join(", ")}`
  );
  const keys = await readPullKeysState(
    createPullChainReader(rpcUrl),
    BENCH_PROGRAM_ADDRESS,
    owner
  );
  check(
    "the approving key is one of the owner's pull keys",
    Boolean(keys?.keys.some((registered) => sameKey(registered, key)))
  );
  let ownerMember: GeneratedMember | undefined;
  for (const member of members)
    if ((await memberWallet(member.id)) === owner) ownerMember = member;
  if (ownerMember) {
    const software = await createSoftwarePasskeyFromSeed(
      originOf(await readGlobal()),
      ownerMember.xUserId
    );
    say(
      `the owner is ${ownerMember.handle}; the key ${sameKey(software.publicKey, key) ? "is this script's software passkey" : "is not a software passkey of these scripts: a real passkey"}`
    );
  }

  if (watch.logMessages?.at(-1) === "Log truncated")
    say(
      "the node cut its log: the event is read from the program's call to itself"
    );
  const event = dlmmEventIn(transaction, mint, "pull");
  if (!event)
    return check(
      "the pull's event can be read from the program's call to itself",
      false
    );
  check(
    "the event names the owner",
    event.owner === owner,
    `pull number ${event.pulls} of the token ${event.mint}`
  );
  say(
    `paid to the owner ${formatSol(event.paid)} SOL; fees claimed ${formatSol(event.feesClaimed)} SOL, Bench's half ${formatSol(event.benchFees)} SOL; the pull's own sale sold ${formatTokens(event.tokensSold)} tokens; kept for the owner ${formatSol(event.kept)} SOL; the restart's liquidity ${event.restartLiquidity}`
  );
}

/** A DLMM Pro claim made elsewhere (in a browser, say), read back from its transaction. */
async function inspectDlmmClaim(signature: Signature, transaction: Served) {
  say(`--- the claim ${signature}, on DLMM Pro ---`);
  const { found, watch, own, signers } = transaction;
  say(landedLine(transaction, `${own.length} instruction(s)`));
  check("it landed without an error", !watch.failed);
  check("a version 1 transaction", found.version === 1, `${found.version}`);
  const [claim] = own;
  check(
    "it is Bench's dlmm_claim_fees and nothing else",
    own.length === 1 &&
      claim.programAddress === BENCH_PROGRAM_ADDRESS &&
      dlmmInstructionKindOf(claim.data) === "claim"
  );
  // dlmm_claim_fees's sixth account is the mint, its tenth the wrapped-SOL account.
  const mint = claim.accounts[5];
  const pullWsol = claim.accounts[9];
  const event = mint ? dlmmEventIn(transaction, mint, "claim") : null;
  if (!event)
    return check(
      "the claim's event can be read from the program's call to itself",
      false
    );
  check(
    "Bench's payer paid, and the owner's wallet is the one other signer",
    signers.length === 2 &&
      signers[0] === payer.address &&
      signers[1] === event.owner
  );
  let ownerMember: GeneratedMember | undefined;
  for (const member of members)
    if ((await memberWallet(member.id)) === event.owner) ownerMember = member;
  say(
    `the owner is ${ownerMember ? ownerMember.handle : "no generated member"}; the token ${event.mint}`
  );
  say(
    `paid to the owner ${formatSol(event.paid)} SOL; fees claimed ${formatSol(event.feesClaimed)} SOL, Bench's half ${formatSol(event.benchFees)} SOL`
  );
  check(
    "Bench's half is half of the fees, rounded down",
    event.benchFees === event.feesClaimed / 2n
  );
  // The balances the transaction itself lists, before and after.
  const [benchFees] = await findBenchFeesPda();
  const change = (address: Address | undefined): bigint | null => {
    const index = address ? watch.accountKeys.indexOf(address) : -1;
    const pre = found.meta?.preBalances[index];
    const post = found.meta?.postBalances[index];
    return index < 0 || pre === undefined || post === undefined
      ? null
      : BigInt(post) - BigInt(pre);
  };
  check(
    "the owner's wallet gained what the event says",
    change(event.owner) === event.paid,
    `${change(event.owner)} lamports`
  );
  check(
    "Bench's fee account gained Bench's half",
    change(benchFees) === event.benchFees,
    `${change(benchFees)} lamports`
  );
  // Lamports the wrapped-SOL account's address held before the claim: up to
  // that account's rent they end with the fee payer, the rest with the
  // owner, inside `paid`.
  const wsolAt = pullWsol ? watch.accountKeys.indexOf(pullWsol) : -1;
  const sentAhead =
    wsolAt < 0 ? 0n : BigInt(found.meta?.preBalances[wsolAt] ?? 0);
  const wsolRent = await createAccountReader(rpcUrl).minimumBalance(165);
  const toPayer = sentAhead < wsolRent ? sentAhead : wsolRent;
  if (sentAhead > 0n)
    say(
      `sent to the wrapped-SOL address beforehand: ${sentAhead} lamports; ${toPayer} of them went to the fee payer (the account's rent is ${wsolRent}), ${sentAhead - toPayer} to the owner, within what was paid`
    );
  check(
    "the owner was paid everything but Bench's half of the fees, and what waited or was sent ahead",
    event.paid >= event.feesClaimed - event.benchFees + (sentAhead - toPayer),
    `${event.paid - (event.feesClaimed - event.benchFees) - (sentAhead - toPayer)} lamports had waited in the token's SOL vault`
  );
  check(
    "Bench's payer paid the fee, nothing else",
    change(payer.address) === toPayer - transaction.fee,
    `${(change(payer.address) ?? 0n) - toPayer} lamports`
  );
}

// ---------------------------------------------------------------- the run

try {
  if (steps.length === 0) await survey();
  for (const step of steps) {
    if (step.kind === "buy") await buy(step);
    else if (step.kind === "sell") await sell(step);
    else if (step.kind === "outside") await outside(step);
    else if (step.kind === "send") await send(step);
    else if (step.kind === "gift") await gift(step);
    else if (step.kind === "pull") await pull(memberNamed(step.owner));
    else if (step.kind === "collect") await collect(memberNamed(step.owner));
    else if (step.kind === "expect-collect-refusal")
      await expectCollectRefusal(memberNamed(step.owner));
    else if (step.kind === "claim") await claim(memberNamed(step.owner));
    else if (step.kind === "expect-claim-refusal")
      await expectClaimRefusal(memberNamed(step.owner));
    else if (step.kind === "sweep") await sweep();
    else await inspect(step.signature as Signature);
  }
  if (steps.length > 0)
    say(
      failures.length === 0
        ? "all checks passed"
        : `FAILED: ${failures.join("; ")}`
    );
  process.exit(failures.length === 0 ? 0 : 1);
} catch (error) {
  // Names no wallet; the RPC URL stays out (it may carry an API key).
  console.error(
    `[${TAG}] stopped: ${error instanceof Error ? error.name : "error"}${
      error instanceof Error && !/https?:\/\//i.test(error.message)
        ? `: ${error.message}`
        : ""
    }`
  );
  process.exit(1);
}
