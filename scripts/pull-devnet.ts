/**
 * The pull on a real cluster (devnet), with generated members only (build
 * step 6): a generated owner pulls their token's liquidity the way an
 * owner's browser does, Bench's relay checks, signs and submits it, and the
 * script reads everything back (docs/creator-withdrawal-model.md, Pull and
 * restart; Pull without warning).
 *
 *   npm run pull:devnet
 *       the survey: the treasury and the fees collected, and every generated
 *       member's live token: its price against the pool's minimum, the SOL
 *       in the owner's position, the pulls so far, the pull keys, and its
 *       fees: what is unclaimed in the position, what waits for the owner,
 *       and what a claim would pay them. Sends nothing.
 *   npm run pull:devnet -- --buy <trader>:<owner>:<SOL>
 *       <trader> buys <owner>'s token on its pool for <SOL>, from their own
 *       wallet (which pays its own fee, as every trade does).
 *   npm run pull:devnet -- --sell <trader>:<owner>:<tokens | all | near-minimum>
 *       <trader> sells that many tokens, everything they hold, or what
 *       brings the price just close enough to the minimum for a restart
 *       that is owed (less than 0.1% of the vault away).
 *   npm run pull:devnet -- --outside <trader>:<owner>:<SOL>
 *       <trader> puts the tokens they hold, with up to <SOL> of their own,
 *       into a position of their own in <owner>'s pool: outside liquidity.
 *   npm run pull:devnet -- --pull <owner>
 *       the pull: what the owner's page loads, the passkey's approval, the
 *       wallet's signature, then Bench's relay as the route wires it; and
 *       the script's own read-back.
 *   npm run pull:devnet -- --expect-refusal <owner>
 *       while a restart is owed: the owner's page offers no pull, and one
 *       sent anyway is refused by Bench before anything is signed.
 *   npm run pull:devnet -- --send <from>:<to>:<SOL | all>
 *       <from> sends SOL from their wallet to <to>'s, paying their own fee;
 *       `all` leaves their wallet empty, for the claims an empty wallet
 *       can't take.
 *   npm run pull:devnet -- --gift <from>:<owner>:<SOL>
 *       <from> sends SOL to the address of the wrapped-SOL account that a
 *       claim or a collection of <owner>'s token creates, as anyone can. The
 *       next one must go through all the same; its read-back says where the
 *       lamports went.
 *   npm run pull:devnet -- --collect <owner>
 *       Bench collects its half of the fees of <owner>'s token now, whatever
 *       it is, with the settle job's own code (which waits for 0.01 SOL):
 *       `collect_fees`, sent by Bench's payer alone. The owner's half stays
 *       in the token's SOL vault.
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
 * the order given and may be repeated. A restart that a pull left owed, and
 * forwarding Bench's fees once enough has collected, are the settle job's:
 * `npm run settle-sales`.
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
 * - The traders are generated members too, trading with plain DAMM v2
 *   instructions (scripts/lib/damm-trades.ts), as anyone can.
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
  decompileTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getU64Decoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type FixedSizeDecoder,
  type Instruction,
  type ReadonlyUint8Array,
  type Signature,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import {
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  fetchMaybeLaunchRecord,
  fetchMaybePullKeys,
  fetchMaybeTokenState,
  FEES_CLAIMED_EVENT_DISCRIMINATOR,
  FEES_COLLECTED_EVENT_DISCRIMINATOR,
  findBenchFeesPda,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getFeesClaimedEventDecoder,
  getFeesCollectedEventDecoder,
  getPulledEventDecoder,
  getWithdrawAllInstructionDataDecoder,
  parseClaimFeesInstruction,
  PULLED_EVENT_DISCRIMINATOR,
  SalePhase,
  type FeesClaimedEvent,
  type Global,
  type PulledEvent,
} from "../app/generated/bench";
import {
  createFeeChainReader,
  loadClaimable,
} from "../app/lib/claim-fees/chain";
import {
  claimFees,
  ClaimFeesRequestError,
  type ClaimFeesOutcome,
} from "../app/lib/claim-fees/client";
import { decodeDammPool, decodeDammPosition } from "../app/lib/damm-pool";
import { solToLamports } from "../app/lib/launch-template";
import { trustedWithLamports } from "../app/lib/market/numbers";
import {
  bytesToHex,
  sameKey,
  SECP256R1_PROGRAM_ADDRESS,
} from "../app/lib/pull-keys/encoding";
import { createSoftwarePasskeyFromSeed } from "../app/lib/pull-keys/software-passkey.dev";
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
import { fakeTurnkeyWalletSigner } from "../app/lib/server/fake-turnkey.dev";
import { readFeeState } from "../app/lib/server/fee-chain";
import { findLaunchRecordAddress } from "../app/lib/server/launch-chain";
import { readProgramData } from "../app/lib/server/program-logs";
import { handlePullRelay } from "../app/lib/server/pull-handler";
import {
  createPullRelayDependencies,
  readPullConfig,
} from "../app/lib/server/pull-runtime";
import {
  buildCollectFeesInstruction,
  COLLECT_COMPUTE_UNIT_LIMIT,
  COLLECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  collectFees,
  readCollectedFees,
  sweepTreasury,
  type UpkeepDependencies,
} from "../app/lib/server/pull-upkeep";
import {
  createAccountReader,
  LAMPORTS_PER_SIGNATURE,
} from "../app/lib/server/token-chain";
import { memberWallet } from "../app/lib/server/wallets";
import {
  findTraderAccounts,
  getFundTraderInstructions,
  getOutsidePositionInstructions,
  getSwapInstruction,
  getTransferInstruction,
  type PoolRef,
  tokenOnlyLiquidity,
  tokensToMinimum,
} from "./lib/damm-trades";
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
  "usage: npm run pull:devnet -- [--buy <trader>:<owner>:<SOL>] [--sell <trader>:<owner>:<tokens|all|near-minimum>] [--outside <trader>:<owner>:<SOL>] [--send <from>:<to>:<SOL|all>] [--gift <from>:<owner>:<SOL>] [--pull <owner>] [--expect-refusal <owner>] [--collect <owner>] [--expect-collect-refusal <owner>] [--claim <owner>] [--expect-claim-refusal <owner>] [--sweep] [--inspect <signature>] …";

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
      amount: bigint | "all" | "near-minimum";
    }
  | { kind: "outside"; trader: string; owner: string; lamports: bigint }
  | { kind: "send"; from: string; to: string; amount: bigint | "all" }
  | { kind: "gift"; from: string; owner: string; lamports: bigint }
  | { kind: "pull"; owner: string }
  | { kind: "expect-refusal"; owner: string }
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
    else if (flag === "--expect-refusal")
      steps.push({ kind: "expect-refusal", owner: value });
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
      else if (amount === "all" || amount === "near-minimum")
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

/**
 * One of the program's events from a landed transaction's logs; null if it
 * logged none of this kind. Only a line the program wrote in its own call
 * frame counts (app/lib/server/program-logs.ts): another program can print a
 * look-alike.
 */
async function eventOf<Event>(
  signature: Signature,
  discriminator: ReadonlyUint8Array,
  decoder: FixedSizeDecoder<Event>
): Promise<Event | null> {
  const found = await landed(signature);
  const { data } = readProgramData(found?.meta?.logMessages ?? []);
  for (const bytes of data)
    if (
      bytes.length === decoder.fixedSize &&
      discriminator.every((byte, i) => bytes[i] === byte)
    )
      return decoder.decode(bytes);
  return null;
}

/** The pull's own account of itself: its `Pulled` event. */
const pulledEvent = (signature: Signature): Promise<PulledEvent | null> =>
  eventOf(signature, PULLED_EVENT_DISCRIMINATOR, getPulledEventDecoder());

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

/** Instructions in one version 1 transaction paid and signed by `signer`, its budget measured by simulation. */
async function sendAs(
  signer: TransactionSigner,
  instructions: readonly Instruction[]
): Promise<Signature> {
  const { value: lifetime } = await rpc.getLatestBlockhash(confirmed).send();
  const message = await estimateAndSetResourceLimitsFactory(
    estimateResourceLimitsFactory({ rpc })
  )(
    pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) => fillTransactionMessageProvisoryResourceLimits(m)
    )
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

/** A generated member's live token: its wallet, mint, record, pool and the accounts a pull names. Null unless live. */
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
  return {
    wallet,
    mint,
    number: state.data.number,
    record: record.data,
    ref: { mint, pool } satisfies PoolRef,
    accounts: await findPullAccounts({ owner: wallet, mint, pool }),
  };
}
type LiveToken = NonNullable<Awaited<ReturnType<typeof liveTokenOf>>>;

/** The token's pool, the program's position in it, and the vaults, as the chain has them now. */
async function market(token: LiveToken) {
  const a = token.accounts;
  const [poolAccount, positionAccount] = await Promise.all([
    account(token.ref.pool),
    account(a.position),
  ]);
  if (!poolAccount || !positionAccount)
    throw new Error("the pool or the position can't be read");
  const pool = decodeDammPool(poolAccount.data);
  const position = decodeDammPosition(positionAccount.data);
  const vault = await tokenAmount(a.tokenVault);
  return {
    pool,
    position,
    /** The unsold tokens in the program's vault. */
    vault,
    /** What the pool holds in SOL, Meteora's own share of the fees included. */
    poolSol: await tokenAmount(a.dammTokenBVault),
    saleVault: await balance(a.saleVault),
    /**
     * "Trusted with": what the owner's pull would take out of the pool for
     * them now, besides the fees it claims (app/lib/market/numbers.ts).
     */
    trustedWith: trustedWithLamports({
      pool,
      position,
      vaultTokens: vault,
      restartPending: token.record.restartPending,
    }),
  };
}

/** How far the price is above the pool's minimum, for the output. */
function priceLine(pool: { sqrtPrice: bigint; sqrtMinPrice: bigint }): string {
  if (pool.sqrtPrice === pool.sqrtMinPrice) return "at the pool's minimum";
  // The price is the square of the square-root price.
  const ratio =
    (pool.sqrtPrice * pool.sqrtPrice * 1_000_000n) /
    (pool.sqrtMinPrice * pool.sqrtMinPrice);
  return `${Number(ratio) / 1_000_000} times the pool's minimum`;
}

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
    const m = await market(token);
    const [pullKeysPda] = await findPullKeysPda({ owner: token.wallet });
    const pullKeys = await fetchMaybePullKeys(rpc, pullKeysPda, confirmed);
    const passkey = await createSoftwarePasskeyFromSeed(origin, member.xUserId);
    const seeded =
      pullKeys.exists &&
      pullKeys.data.keys
        .slice(0, pullKeys.data.keyCount)
        .some((key) => sameKey(Uint8Array.from(key), passkey.publicKey));
    say(
      `${member.handle} (member ${member.id}): TT ${token.number}, price ${priceLine(m.pool)}, trusted with ${formatSol(
        m.trustedWith
      )} SOL (what a pull would take), ${formatTokens(m.vault)} tokens in the vault, pulls ${token.record.pulls}${
        token.record.restartPending ? ", RESTART OWED" : ""
      }, pull keys ${
        pullKeys.exists
          ? `${pullKeys.data.keyCount} (counter ${pullKeys.data.counter}${seeded ? ", this script's software passkey among them" : ", NOT this script's software passkey"})`
          : "none"
      }, wallet ${token.wallet} with ${formatSol(await balance(token.wallet))} SOL`
    );
    // What a collection would bring Bench, and a claim the owner.
    const fees = await readFeeState(createAccountReader(rpcUrl), {
      owner: token.wallet,
      mint: token.mint,
      pool: token.ref.pool,
    });
    say(
      `    fees: ${formatSol(fees.fees)} SOL unclaimed in the position (${formatSol(fees.bench)} SOL of it Bench's half), ${formatSol(
        fees.waiting
      )} SOL waiting for the owner in the token's SOL vault; a claim would pay the owner ${formatSol(fees.owner)} SOL`
    );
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
  const { token, signer, held } = parties;
  try {
    const before = await held();
    const signature = await sendAs(signer, [
      ...(await getFundTraderInstructions({
        trader: signer,
        mint: token.mint,
        lamports: step.lamports,
      })),
      await getSwapInstruction(token.ref, {
        trader: signer,
        side: "buy",
        amount: step.lamports,
      }),
    ]);
    say(
      `${label}: ${signature}; ${formatTokens((await held()) - before)} tokens; price now ${priceLine(
        (await market(token)).pool
      )}`
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

async function sell(step: Extract<Step, { kind: "sell" }>) {
  const label = `${step.trader} sells ${step.owner}'s token (${typeof step.amount === "bigint" ? formatTokens(step.amount) : step.amount})`;
  const parties = await tradeParties(label, step.trader, step.owner);
  if (!parties) return;
  const { token, signer, held } = parties;
  try {
    const holds = await held();
    let amount: bigint;
    if (step.amount === "all") amount = holds;
    else if (step.amount === "near-minimum") {
      // What still has to be sold for the price to reach the minimum, less
      // a gap the restart's own finishing sell (at most 0.1% of the vault)
      // closes.
      const m = await market(token);
      amount = tokensToMinimum(m.pool) - m.vault / 5_000n;
    } else amount = step.amount;
    if (amount <= 0n || amount > holds) {
      say(
        `${label}: ${amount <= 0n ? "nothing to sell" : `needs ${formatTokens(amount)} tokens, the trader holds ${formatTokens(holds)}`}`
      );
      failures.push(label);
      return;
    }
    const signature = await sendAs(signer, [
      await getSwapInstruction(token.ref, {
        trader: signer,
        side: "sell",
        amount,
      }),
    ]);
    say(
      `${label}: ${signature}; ${formatTokens(amount)} tokens; price now ${priceLine(
        (await market(token)).pool
      )}`
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

async function outside(step: Extract<Step, { kind: "outside" }>) {
  const label = `${step.trader} adds outside liquidity to ${step.owner}'s pool`;
  const parties = await tradeParties(label, step.trader, step.owner);
  if (!parties) return;
  const { token, signer, held } = parties;
  try {
    const tokens = await held();
    const { pool } = await market(token);
    if (tokens === 0n || pool.sqrtPrice === pool.sqrtMinPrice) {
      say(
        `${label}: ${tokens === 0n ? "the trader holds no tokens" : "the price is at the minimum, where a position takes no SOL"}`
      );
      failures.push(label);
      return;
    }
    // A little less than those tokens are worth at the current price, so
    // rounding can't ask for more than the trader holds.
    const liquidity =
      (tokenOnlyLiquidity(tokens, pool.sqrtPrice, pool.sqrtMaxPrice) / 100n) *
      99n;
    const position = await getOutsidePositionInstructions(token.ref, {
      owner: signer,
      nftMint: await generateKeyPairSigner(),
      liquidity,
    });
    const signature = await sendAs(signer, [
      ...(await getFundTraderInstructions({
        trader: signer,
        mint: token.mint,
        lamports: step.lamports,
      })),
      ...position.instructions,
    ]);
    say(
      `${label}: ${signature}; position ${position.position} with liquidity ${liquidity} (the program's own: ${
        (await market(token)).position.unlockedLiquidity
      })`
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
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
 * Lamports sent to the address of the wrapped-SOL account that a claim or a
 * collection of the owner's token creates, as anyone can do beforehand. The
 * address holds nothing between two of them, so a first payment must cover a
 * System account's rent minimum.
 */
async function gift(step: Extract<Step, { kind: "gift" }>) {
  const label = `${step.from} sends ${formatSol(step.lamports)} SOL to the wrapped-SOL address of ${step.owner}'s token`;
  const parties = await tradeParties(label, step.from, step.owner);
  if (!parties) return;
  const { token, signer } = parties;
  try {
    const signature = await sendAs(signer, [
      getTransferInstruction({
        from: signer,
        to: token.accounts.pullWsol,
        lamports: step.lamports,
      }),
    ]);
    say(
      `${label}: ${signature}; the address now holds ${formatSol(await balance(token.accounts.pullWsol))} SOL`
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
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
        dependencies: createPullRelayDependencies,
      }),
    now: () => now,
  });
}

async function pull(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): the pull ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  const config = await pageConfig();
  const global = await readGlobal();
  check(
    "the server's passkey origin is the one in the global settings",
    config.origin === originOf(global),
    config.origin
  );
  // The owner pays the pull's fee and the tip since step 10 (part 6): a
  // wallet short of its minimum plus those gets the difference first, from
  // Bench's payer, as an owner would deposit it, before the page reads it.
  const rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();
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

  // The page: read from the browser's RPC, before the owner decides.
  const loaded = await loadPullInput(
    createPullChainReader(serverEnv.PUBLIC_SOLANA_RPC_URL),
    config,
    token.wallet
  );
  if (loaded.status !== "ready")
    return check("the owner's page has a pull ready", false, loaded.status);

  const a = token.accounts;
  const [benchFees] = await findBenchFeesPda();
  const before = {
    market: await market(token),
    owner: await balance(token.wallet),
    payer: await balance(payer.address),
    benchFees: await balance(benchFees),
  };
  say(
    `before: price ${priceLine(before.market.pool)}, trusted with ${formatSol(before.market.trustedWith)} SOL, ${formatSol(
      before.market.poolSol
    )} SOL in the pool, ${formatTokens(before.market.vault)} tokens in the vault, pulls ${token.record.pulls}, counter ${loaded.input.pullKeys.counter}`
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

  // The read-back.
  const event = await pulledEvent(signature);
  const after = {
    market: await market(token),
    owner: await balance(token.wallet),
    payer: await balance(payer.address),
    benchFees: await balance(benchFees),
  };
  const record = (await liveTokenOf(owner))?.record;
  const keys = await readPullKeysState(
    createPullChainReader(rpcUrl),
    BENCH_PROGRAM_ADDRESS,
    token.wallet
  );
  if (!event || !record)
    return check("the pull's event and the launch record can be read", false);
  const ownerGained = after.owner - before.owner;
  say(
    `the owner's wallet gained ${formatSol(ownerGained)} SOL; fees claimed ${formatSol(event.feesClaimed)} SOL, Bench's half ${formatSol(
      event.benchFees
    )} SOL; the drop sold ${formatTokens(event.tokensSold)} tokens; kept for the next pull ${formatSol(event.kept)} SOL`
  );
  check(
    "the event names this token, its owner and the next pull number",
    event.mint === token.mint &&
      event.owner === token.wallet &&
      event.pulls === token.record.pulls + 1
  );
  check(
    "the pool paid out exactly what 'trusted with' said before the pull, besides the fees the pull claimed (no trade in between)",
    before.market.poolSol - after.market.poolSol - event.feesClaimed ===
      before.market.trustedWith,
    `${before.market.poolSol - after.market.poolSol - event.feesClaimed} lamports against ${before.market.trustedWith}`
  );
  check(
    "the owner's wallet gained what the event says was paid, less the fee and the tip it paid",
    ownerGained === event.paid - PULL_FEE_LAMPORTS - tip,
    `${ownerGained} lamports`
  );
  check(
    "Bench's fee account gained Bench's half of the claimed fees",
    after.benchFees - before.benchFees === event.benchFees &&
      (event.benchFees === event.feesClaimed / 2n || event.benchFees === 0n),
    `${event.benchFees} of ${event.feesClaimed} lamports`
  );
  check(
    "Bench's payer paid nothing: it only lent the wrapped-SOL account's rent, which came back",
    before.payer === after.payer,
    `${before.payer - after.payer} lamports`
  );
  check(
    "the token's SOL vault holds its rent and what was kept, nothing more",
    after.market.saleVault === rentMinimum + event.kept,
    `${after.market.saleVault} lamports`
  );
  check(
    "the wrapped-SOL account of the pull is gone again",
    (await account(a.pullWsol)) === null
  );
  check(
    "the position's anchor is untouched",
    after.market.position.permanentLockedLiquidity ===
      before.market.position.permanentLockedLiquidity
  );
  check(
    "the record counts the pull, and the pull keys' counter moved by one",
    record.pulls === token.record.pulls + 1 &&
      record.lastPullAt > 0n &&
      keys?.counter === loaded.input.pullKeys.counter + 1n
  );
  if (event.restartPending) {
    // Outside liquidity took the half of the vault the drop may sell.
    say(
      "the price drop met outside liquidity: the restart is owed (the settle job finishes it once holders have sold the price down)"
    );
    check(
      "the drop sold half the vault, and the price is still above the minimum",
      event.tokensSold === (after.market.vault + event.tokensSold) / 2n &&
        after.market.pool.sqrtPrice > after.market.pool.sqrtMinPrice
    );
    check(
      "the position holds only its anchor, and the record says a restart is owed",
      after.market.position.unlockedLiquidity === 0n &&
        record.restartPending &&
        event.restartLiquidity === 0n
    );
  } else {
    check(
      "the price is exactly the pool's minimum",
      after.market.pool.sqrtPrice === after.market.pool.sqrtMinPrice
    );
    check(
      "the position is restarted with the vault's tokens, which keeps only dust",
      after.market.position.unlockedLiquidity === event.restartLiquidity &&
        event.restartLiquidity > 0n &&
        after.market.vault < 1_000n &&
        !record.restartPending,
      `${after.market.vault} base units left`
    );
  }
  say(
    `after: price ${priceLine(after.market.pool)}, ${formatSol(after.market.poolSol)} SOL left in the pool, ${formatTokens(
      after.market.vault
    )} tokens in the vault`
  );
}

/** While a restart is owed: no pull is offered, and one sent anyway is refused before Bench signs. */
async function expectRefusal(owner: GeneratedMember) {
  say(`--- ${owner.handle}: a pull while the restart is owed ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  if (!token.record.restartPending)
    return check("a restart is owed", false, "none is");
  const config = await pageConfig();
  const loaded = await loadPullInput(
    createPullChainReader(serverEnv.PUBLIC_SOLANA_RPC_URL),
    config,
    token.wallet
  );
  check(
    "the owner's page offers no pull",
    loaded.status === "restart-pending",
    loaded.status
  );
  const keys = await readPullKeysState(
    createPullChainReader(rpcUrl),
    BENCH_PROGRAM_ADDRESS,
    token.wallet
  );
  if (!keys) return check("the owner has pull keys", false);
  const payerBefore = await balance(payer.address);
  const answer = await pullFrom(owner, {
    config,
    owner: token.wallet,
    mint: token.mint,
    pool: token.ref.pool,
    pullKeys: keys,
    lifetime: (await rpc.getLatestBlockhash(confirmed).send()).value,
    // What the page reads with the rest (app/lib/pull/chain.ts): the
    // chain's clock, and the owner's wallet against its minimum.
    chainTime: await chainNow(),
    walletLamports: await balance(token.wallet),
    walletMinimum: await rpc.getMinimumBalanceForRentExemption(0n).send(),
  }).then(
    (outcome) => outcome.status,
    (error) => reasonOf(error)
  );
  check(
    "Bench refuses a pull sent anyway, with restart_pending",
    answer === "restart_pending",
    answer
  );
  check(
    "Bench's payer paid nothing, and the record still counts the same pulls",
    (await balance(payer.address)) === payerBefore &&
      (await liveTokenOf(owner))?.record.pulls === token.record.pulls
  );
}

// ---------------------------------------------------------------- a pull made elsewhere

/** Where the precompile's one signature and its key sit in the passkey check (app/lib/pull-keys/encoding.ts). */
const CHECK_PUBLIC_KEY_OFFSET = 2 + 14 + 64;
const CHECK_MESSAGE_OFFSET = CHECK_PUBLIC_KEY_OFFSET + 33;
/** WebAuthn's authenticator data: 32 bytes of RP ID hash, then the flags. */
const FLAGS_OFFSET = 32;

/**
 * A pull that landed, read back from its transaction: a browser's, say, with
 * a real passkey. What was sent, which key approved it and how its client
 * data looked, and what the program recorded of it.
 */
async function inspect(signature: Signature) {
  const found = await landed(signature);
  if (!found) return check("the node serves the transaction", false);
  const claimed = await eventOf(
    signature,
    FEES_CLAIMED_EVENT_DISCRIMINATOR,
    getFeesClaimedEventDecoder()
  );
  if (claimed) return inspectClaim(signature, found, claimed);
  say(`--- the pull ${signature} ---`);
  const wire = getBase64Encoder().encode(found.transaction[0]);
  const transaction = getTransactionDecoder().decode(wire);
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    return check("a version 1 transaction", false, `${compiled.version}`);
  const instructions = decompileTransactionMessage(compiled)
    .instructions as readonly Instruction[];
  const [passkeyCheck, withdrawAll] = instructions;
  const signers = Object.keys(transaction.signatures);
  say(
    `landed ${found.blockTime ? new Date(Number(found.blockTime) * 1000).toISOString() : "at an unknown time"} in slot ${found.slot}: version 1, ${wire.length} bytes, ${found.meta?.computeUnitsConsumed ?? "?"} compute units, fee ${found.meta?.fee ?? "?"} lamports, ${instructions.length} instructions${instructions.length > 2 ? " (with a tip)" : ""}`
  );
  check("it landed without an error", !found.meta?.err);
  check(
    "Bench's payer paid, and one more wallet signed",
    signers.length === 2 && signers[0] === payer.address
  );
  if (
    passkeyCheck?.programAddress !== SECP256R1_PROGRAM_ADDRESS ||
    withdrawAll?.programAddress !== BENCH_PROGRAM_ADDRESS ||
    !passkeyCheck.data ||
    !withdrawAll.data
  )
    return check("the passkey check, then Bench's withdraw_all", false);
  let approval;
  try {
    ({ approval } = getWithdrawAllInstructionDataDecoder().decode(
      withdrawAll.data
    ));
  } catch {
    return check("the second instruction is withdraw_all", false);
  }
  // The owner is withdraw_all's second account, after the payer.
  const owner = withdrawAll.accounts?.[1]?.address;
  check("the owner's wallet is the other signer", owner === signers[1]);
  if (!owner) return;

  // The passkey: its key, and what the authenticator said about the approval.
  const check1 = new Uint8Array(passkeyCheck.data);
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
  // Whose pull, and whether these scripts could have made it.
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

  const event = await pulledEvent(signature);
  if (!event) return check("the pull's event can be read", false);
  check(
    "the event names the owner",
    event.owner === owner,
    `pull number ${event.pulls} of the token ${event.mint}`
  );
  say(
    `paid to the owner ${formatSol(event.paid)} SOL; fees claimed ${formatSol(event.feesClaimed)} SOL, Bench's half ${formatSol(event.benchFees)} SOL; the drop sold ${formatTokens(event.tokensSold)} tokens; kept for the next pull ${formatSol(event.kept)} SOL; restart ${event.restartPending ? "owed" : "done in the same transaction"}`
  );
}

/**
 * A claim that landed, read back from its transaction: a browser's, say,
 * signed through the Turnkey session. What was sent, what the program
 * recorded, and what the balances it lists did.
 */
async function inspectClaim(
  signature: Signature,
  found: NonNullable<Awaited<ReturnType<typeof landed>>>,
  event: FeesClaimedEvent
) {
  say(`--- the claim ${signature} ---`);
  const wire = getBase64Encoder().encode(found.transaction[0]);
  const transaction = getTransactionDecoder().decode(wire);
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    return check("a version 1 transaction", false, `${compiled.version}`);
  const instructions = decompileTransactionMessage(compiled)
    .instructions as readonly Instruction[];
  const signers = Object.keys(transaction.signatures);
  say(
    `landed ${found.blockTime ? new Date(Number(found.blockTime) * 1000).toISOString() : "at an unknown time"} in slot ${found.slot}: version 1, ${wire.length} bytes, ${found.meta?.computeUnitsConsumed ?? "?"} compute units, fee ${found.meta?.fee ?? "?"} lamports, ${instructions.length} instruction(s)`
  );
  check("it landed without an error", !found.meta?.err);
  check(
    "it is Bench's claim_fees and nothing else",
    instructions.length === 1 &&
      instructions[0].programAddress === BENCH_PROGRAM_ADDRESS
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
  const change = (address: Address): bigint | null => {
    const index = compiled.staticAccounts.indexOf(address);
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
  let pullWsol: Address | undefined;
  try {
    pullWsol = parseClaimFeesInstruction(
      instructions[0] as Parameters<typeof parseClaimFeesInstruction>[0]
    ).accounts.pullWsol.address;
  } catch {
    return check("the instruction reads as claim_fees", false);
  }
  const pullWsolIndex = pullWsol
    ? compiled.staticAccounts.indexOf(pullWsol)
    : -1;
  const sentAhead =
    pullWsolIndex < 0
      ? 0n
      : BigInt(found.meta?.preBalances[pullWsolIndex] ?? 0n);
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
    found.meta?.fee !== undefined &&
      change(payer.address) === toPayer - BigInt(found.meta.fee),
    `${(change(payer.address) ?? 0n) - toPayer} lamports`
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

/** What a claim or a collection can change, read before and after. */
async function feeSnapshot(token: LiveToken) {
  const [benchFees] = await findBenchFeesPda();
  return {
    fees: await readFeeState(createAccountReader(rpcUrl), {
      owner: token.wallet,
      mint: token.mint,
      pool: token.ref.pool,
    }),
    market: await market(token),
    owner: await balance(token.wallet),
    payer: await balance(payer.address),
    benchFees: await balance(benchFees),
    /** Lamports someone sent to the wrapped-SOL account's address beforehand; 0 as a rule. */
    sentAhead: await balance(token.accounts.pullWsol),
  };
}
type FeeSnapshot = Awaited<ReturnType<typeof feeSnapshot>>;

/**
 * Where lamports go that were sent to the wrapped-SOL account's address
 * before a claim or a collection (fees.rs): they aren't fees. The fee payer
 * lends only what the account's rent still lacks and gets the whole rent
 * back, so up to that rent they end with the fee payer; the rest is unwrapped
 * into the token's SOL vault with the fees, and so is the owner's.
 */
async function sentAheadGoes(before: FeeSnapshot) {
  const rent = await createAccountReader(rpcUrl).minimumBalance(165);
  const toPayer = before.sentAhead < rent ? before.sentAhead : rent;
  const split = { toPayer, toOwner: before.sentAhead - toPayer };
  if (before.sentAhead > 0n)
    say(
      `sent to the wrapped-SOL address beforehand: ${before.sentAhead} lamports; ${split.toPayer} of them go to the fee payer (the account's rent is ${rent}), ${split.toOwner} to the owner`
    );
  return split;
}

/** Neither a claim nor a collection may move the price, the liquidity or a token. */
function checkUntouched(before: FeeSnapshot, after: FeeSnapshot) {
  check(
    "the price, the pool's liquidity and the position's didn't move",
    after.market.pool.sqrtPrice === before.market.pool.sqrtPrice &&
      after.market.pool.liquidity === before.market.pool.liquidity &&
      after.market.position.unlockedLiquidity ===
        before.market.position.unlockedLiquidity &&
      after.market.position.permanentLockedLiquidity ===
        before.market.position.permanentLockedLiquidity
  );
  check(
    "no token moved in or out of the program's vault",
    after.market.vault === before.market.vault
  );
  check(
    "the pool paid out exactly the position's fees",
    before.market.poolSol - after.market.poolSol === before.fees.fees,
    `${before.market.poolSol - after.market.poolSol} lamports`
  );
  check(
    "nothing is left unclaimed in the position",
    after.fees.fees === 0n,
    `${after.fees.fees} lamports`
  );
}

/** Bench's collection for one token now, with the settle job's own code and no threshold. */
async function collect(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): Bench collects its half ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  const before = await feeSnapshot(token);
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

  const after = await feeSnapshot(token);
  const event = await eventOf(
    signature,
    FEES_COLLECTED_EVENT_DISCRIMINATOR,
    getFeesCollectedEventDecoder()
  );
  check(
    "the program's event says what was collected",
    event !== null &&
      event.mint === token.mint &&
      event.feesClaimed === before.fees.fees &&
      event.benchFees === before.fees.bench &&
      event.kept === before.fees.fees - before.fees.bench,
    event
      ? `fees ${event.feesClaimed}, Bench ${event.benchFees}, kept ${event.kept}`
      : "no event"
  );
  check(
    "Bench's fee account gained Bench's half of the position's fees",
    after.benchFees - before.benchFees === before.fees.bench &&
      before.fees.bench === before.fees.fees / 2n,
    `${after.benchFees - before.benchFees} lamports`
  );
  check(
    "the owner's half waits in the token's SOL vault",
    after.fees.waiting - before.fees.waiting ===
      before.fees.fees - before.fees.bench + ahead.toOwner,
    `${after.fees.waiting - before.fees.waiting} lamports more`
  );
  check("the owner's wallet didn't move", after.owner === before.owner);
  checkUntouched(before, after);
  check(
    "a claim would now pay the owner what waits",
    after.fees.owner === after.fees.waiting,
    `${after.fees.owner} lamports`
  );
  // One signature, and the priority fee the job starts with.
  const spent = before.payer - after.payer + ahead.toPayer;
  check(
    "Bench's payer paid the fee, nothing else",
    spent <= 5_000n + 200_000n && spent >= 5_000n,
    `${spent} lamports`
  );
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
  const before = await feeSnapshot(token);
  check(
    "the position holds nothing for Bench",
    before.fees.bench === 0n,
    `${before.fees.fees} lamports of fees in the position`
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

  const simulated = await sendBenchTransaction(
    {
      instructions: [
        await buildCollectFeesInstruction({
          payer: payer.address,
          owner: token.wallet,
          mint: token.mint,
          pool: token.ref.pool,
        }),
      ],
      signers: [],
      computeUnitLimit: COLLECT_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: COLLECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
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
    "the program refuses one built anyway (NothingToCollect), in simulation",
    simulated.status === "failed" &&
      simulated.kind === "simulation-failed" &&
      (simulated.logs ?? []).some((line) =>
        line.includes(`Error Number: ${BENCH_ERROR__NOTHING_TO_COLLECT}.`)
      ),
    simulated.status === "failed" ? simulated.kind : simulated.status
  );
  const after = await feeSnapshot(token);
  check(
    "nothing moved",
    after.owner === before.owner &&
      after.payer === before.payer &&
      after.benchFees === before.benchFees &&
      after.fees.waiting === before.fees.waiting
  );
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
    dependencies: () => createClaimFeesDependencies(allow),
  });
  return claimFees(askedClaimOf(token), {
    signTransaction: (wire) => signAsMember(owner, wire),
    fetch: (path, init) => {
      const request = new Request(new URL(String(path), origin), init);
      return String(path).endsWith("/prepare")
        ? handleClaimFeesPrepare(request, handlerDeps(allowClaimFeesPrepare))
        : handleClaimFeesRelay(request, handlerDeps(allowClaimFeesRelay));
    },
  });
}

/** What the owner's page has read for a claim: their wallet, their token and its pool. */
const askedClaimOf = (token: LiveToken) => ({
  wallet: token.wallet,
  mint: token.mint,
  pool: token.ref.pool,
});

/** What the owner's page shows before they claim, read from the browser's RPC. */
async function shownTo(token: LiveToken) {
  return loadClaimable(
    createFeeChainReader(serverEnv.PUBLIC_SOLANA_RPC_URL),
    BENCH_PROGRAM_ADDRESS,
    { owner: token.wallet, mint: token.mint, pool: token.ref.pool }
  );
}

async function claim(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): the claim ---`);
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  const before = await feeSnapshot(token);
  const shown = await shownTo(token);
  say(
    `before: ${formatSol(before.fees.fees)} SOL unclaimed in the position (${formatSol(before.fees.bench)} SOL Bench's half), ${formatSol(
      before.fees.waiting
    )} SOL waiting; the wallet holds ${formatSol(before.owner)} SOL`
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

  const after = await feeSnapshot(token);
  const event = await eventOf(
    signature,
    FEES_CLAIMED_EVENT_DISCRIMINATOR,
    getFeesClaimedEventDecoder()
  );
  check(
    "Bench told the owner what the claim would pay",
    outcome.payout.owner === before.fees.owner &&
      outcome.payout.bench === before.fees.bench,
    `${outcome.payout.owner} lamports to the owner, ${outcome.payout.bench} to Bench`
  );
  check(
    "the program's event says the same",
    event !== null &&
      event.mint === token.mint &&
      event.owner === token.wallet &&
      event.feesClaimed === before.fees.fees &&
      event.benchFees === before.fees.bench &&
      // What was sent ahead isn't fees, but the owner is paid its rest.
      event.paid === before.fees.owner + ahead.toOwner,
    event
      ? `fees ${event.feesClaimed}, Bench ${event.benchFees}, paid ${event.paid}`
      : "no event"
  );
  check(
    ahead.toOwner > 0n
      ? "the owner's wallet gained what their page showed, and what was sent ahead beyond the rent"
      : "the owner's wallet gained exactly what their page showed",
    after.owner - before.owner === before.fees.owner + ahead.toOwner,
    `${after.owner - before.owner} lamports`
  );
  check(
    "Bench's fee account gained Bench's half of the position's fees",
    after.benchFees - before.benchFees === before.fees.bench,
    `${after.benchFees - before.benchFees} lamports`
  );
  check(
    "nothing waits in the token's SOL vault any more",
    after.fees.waiting === 0n,
    `${after.fees.waiting} lamports`
  );
  checkUntouched(before, after);
  check(
    "Bench's payer paid the fee for two signatures, nothing else",
    before.payer - after.payer + ahead.toPayer === 10_000n,
    `${before.payer - after.payer + ahead.toPayer} lamports`
  );
}

/** A claim Bench must refuse before the owner signs: nothing is prepared, signed or sent. */
async function expectClaimRefusal(owner: GeneratedMember) {
  say(
    `--- ${owner.handle} (member ${owner.id}): a claim Bench must refuse ---`
  );
  const token = await liveTokenOf(owner);
  if (!token) return check(`${owner.handle} has a live token`, false);
  const before = await feeSnapshot(token);
  const shown = await shownTo(token);
  say(
    `a claim would pay ${formatSol(before.fees.owner)} SOL into a wallet that holds ${formatSol(before.owner)} SOL (rent minimum ${formatSol(before.fees.rentMinimum)} SOL)`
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
  const after = await feeSnapshot(token);
  check(
    "nothing moved",
    after.owner === before.owner &&
      after.payer === before.payer &&
      after.benchFees === before.benchFees &&
      after.fees.fees >= before.fees.fees &&
      after.fees.waiting === before.fees.waiting
  );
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
    else if (step.kind === "inspect")
      await inspect(step.signature as Signature);
    else await expectRefusal(memberNamed(step.owner));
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
