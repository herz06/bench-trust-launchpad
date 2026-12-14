/**
 * The close, the launch and the payout on a real cluster (devnet), with
 * generated members only (build step 5): a generated owner closes their
 * trusted sale, Bench's payer launches the token and pays the depositors
 * out, and the script reads everything back and checks it against the
 * template (docs/creator-withdrawal-model.md, Presale and launch; Closing the
 * trusted sale).
 *
 *   npm run close-and-launch:devnet
 *       the survey: the launch settings (with where new launches go and the
 *       DLMM Pro settings) and every generated member's token, trusted sale
 *       and connections. Sends nothing.
 *   npm run close-and-launch:devnet -- --deposit <from>:<owner>:<SOL>[:<level>]
 *       <from> deposits into <owner>'s trusted sale, through Bench's prepare
 *       and relay code (to shape a sale before closing it). <level> is the
 *       order's trust level in SOL (the biggest the sale may grow while the
 *       order still buys), or `none`, the default: no limit. A deposit to an
 *       order that holds SOL already seals it anew with this level; 0 SOL
 *       changes only the level.
 *   npm run close-and-launch:devnet -- --withdraw <from>:<owner>
 *       <from> takes back all they deposited in <owner>'s trusted sale,
 *       through the same code; the sale's total must fall by exactly their
 *       ticket's amount, and the ticket be left empty. An empty ticket stays
 *       until its last approval has expired (at most 15 minutes); then
 *       `npm run trusted-sale:devnet -- --close-due` closes it.
 *   npm run close-and-launch:devnet -- --expect-refusal <owner>
 *       while launches aren't open: a close must be refused, by Bench's
 *       prepare and by the program. The close is only simulated; a pull key
 *       is registered first if the owner has none.
 *   npm run close-and-launch:devnet -- --expect-reopened <owner>
 *       within a day of a lapsed close: a new close must be refused, by
 *       Bench's prepare and by the program. The close is only simulated and
 *       no pull key is registered: nothing is sent.
 *   npm run close-and-launch:devnet -- --close <owner>
 *       the owner's pull key (registered if they have none) and the close
 *       through Bench's prepare and relay, and nothing after it: the launch
 *       and the payouts are left to the settle job (`npm run settle-sales`),
 *       as where a close's own follow-up didn't get through.
 *   npm run close-and-launch:devnet -- --launch <owner>
 *       the owner's pull key (registered if they have none), the close
 *       through Bench's prepare and relay, the launch and the payouts
 *       through the launcher, and the script's own read-back. For a token
 *       that is closed or live already (after `--close` and the settle job),
 *       it goes on from there and reads everything back. The launcher's
 *       DLMM Pro launch (both steps in one transaction where they fit, else
 *       one after the other; the second alone where the token's pool exists
 *       already), and the script says which it took and how many of a
 *       transaction's 64 calls each step made. Its read-back
 *       (scripts/lib/dlmm-devnet-launch.ts): the pool, its range and
 *       the position against the template in Bench's DLMM Pro settings and
 *       in the token's DLMM Pro record; the pool the pool of the token and
 *       wrapped SOL through the config the record names (Bench's, the one
 *       in the settings, where this run created it), created by the token
 *       state, its partner the program's PDA with no share, and closed to
 *       everyone but the token state; the first step moving only the
 *       launch's guard out of Bench's vault, into the pool; the tokens the
 *       trusted sale bought; the launch's own events (from the program's calls to
 *       itself) and DLMM Pro's event of the trusted sale's buy, with
 *       Meteora's tenth of its fee; and what Bench's payer paid for it, to
 *       the lamport. A token whose pool was created before Bench had its
 *       config is read back as the launch pool it is (Meteora's fifth).
 *       Nothing is sent, the close included, unless the DLMM Pro settings
 *       name a config and are ready for today's M0.
 *   npm run close-and-launch:devnet -- --outsider <from>:<owner>
 *       nobody else can create a token's pool on DLMM Pro: <from>, any
 *       generated member but the owner, tries to create the pool of
 *       <owner>'s token through Bench's config with DLMM Pro's own
 *       instruction, as a stranger would (scripts/lib/dlmm-outside-pool.ts).
 *       Simulated only: nothing is sent, nothing has to exist beforehand
 *       and nothing is left behind. While the token's pool doesn't exist,
 *       DLMM Pro must refuse both ways <from> can name the config's pool
 *       creator authority: their own signature, which isn't the config's
 *       (InvalidPoolCreatorAuthority, 6046), and the program's PDA without
 *       its signature (Anchor's AccountNotSigner, 3010). Once the pool
 *       exists, its address must be in use, and the pool the token state's.
 *       An attempt that would have landed is a failure in capitals: a
 *       stranger could take the token's pool address, and the token could
 *       never launch on DLMM Pro. The moment that matters is a closed sale
 *       before its launch, so put it between `--close` and `--launch`, and
 *       once more after `--launch`:
 *         --close dn5 --outsider dn7:dn5 --launch dn5 --outsider dn7:dn5
 *       <from>'s wallet must hold the rent of the pool's four accounts,
 *       which DLMM Pro creates before it looks at who signed (less than
 *       0.009 SOL at 5,080 lamports a byte). None of it is spent.
 *
 * Members are named by their handle (`dn3` for `fake_dn3`). The steps run in
 * the order given and may be repeated; a `--launch` picks up where an earlier
 * run stopped.
 *
 * What stands in for what:
 * - The owner signs their close with their fake-Turnkey wallet, where their
 *   browser would sign with its Turnkey session, and the browser's own
 *   client (app/lib/close-sale/client.ts) hands its requests to the routes'
 *   handlers in this process, where its browser would post them. Everything
 *   else about the close is the app's own: Bench prepares it on a recent
 *   blockhash, the relay checks it again, adds bench_payer's signature and
 *   sends it until it lands or its blockhash runs out
 *   (app/lib/server/close-sale-relay.ts), and the client asks again, or
 *   prepares and signs again, by the browser's rules.
 * - The pull key is a software passkey derived from the owner's X id
 *   (software-passkey.dev.ts), so a later script can approve a pull with it.
 *   Anyone could: generated members only.
 * - The launch, its read-back and the payouts are the launcher's
 *   (app/lib/server/launcher.ts), sent by Bench's payer. The script then
 *   reads everything back itself, with its own checks.
 *
 * It never opens launches: that is `scripts/open-launches.ts`, which can't be
 * undone.
 *
 * Settings come from .env.local (SOLANA_RPC_URL, BENCH_PAYER_KEYPAIR_PATH,
 * DATABASE_URL, and for `--deposit` and `--withdraw`
 * APPROVAL_SIGNER_KEYPAIR_PATH). A variable
 * set on the command line wins over the file: to rehearse on a local chain
 * that forks devnet, set SOLANA_RPC_URL to it. Dev builds with the fake
 * Turnkey organization only, on a local database: never real members.
 */
import {
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  estimateResourceLimitsFactory,
  getAddressDecoder,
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
  type TransactionSigner,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  fetchMaybeDlmmSettings,
  fetchMaybeLaunchRecord,
  fetchMaybePullKeys,
  fetchMaybeTicket,
  fetchMaybeTokenState,
  findDlmmSettingsPda,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getFillBookSize,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
  type Global,
} from "../app/generated/bench";
import {
  BENCH_LOADED_DATA_LIMIT,
  SEVERAL_PROGRAMS_LOADED_DATA_LIMIT,
} from "../app/lib/chain/loaded-data";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "../app/lib/chain/transactions";
import {
  closeTrustedSale,
  CloseSaleRequestError,
  type FetchLike,
} from "../app/lib/close-sale/client";
import { decodeDlmmPool } from "../app/lib/dlmm/accounts";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
  findDlmmPoolCreatorAddress,
  findDlmmPositionNftMintAddress,
} from "../app/lib/dlmm/bench-addresses";
import {
  dlmmConfigOf,
  dlmmSettingsReadiness,
} from "../app/lib/dlmm/bench-settings";
import { dlmmRangeTemplate } from "../app/lib/dlmm/launch-template";
import { solToLamports, TOTAL_SUPPLY } from "../app/lib/launch-template";
import { tokenMarketCapLamports } from "../app/lib/market/numbers";
import {
  approvalExpiry,
  KEY_APPROVAL_LIFETIME,
  KeyApprovalStep,
  pullKeyChallenge,
  sameKey,
} from "../app/lib/pull-keys/encoding";
import { createSoftwarePasskeyFromSeed } from "../app/lib/pull-keys/software-passkey.dev";
import { createPullChainReader, readChainTime } from "../app/lib/pull/chain";
import { buildRegisterPullKeyTransaction } from "../app/lib/pull-keys/transactions";
import {
  approvalInstruction,
  approvalSigner,
  signKeyApproval,
} from "../app/lib/server/approval-signer";
import { benchPayer } from "../app/lib/server/bench-payer";
import {
  createSenderRpc,
  simulateBenchTransaction,
} from "../app/lib/server/bench-sender";
import {
  CloseSaleError,
  prepareCloseSale,
} from "../app/lib/server/close-sale-relay";
import {
  handleCloseSalePrepare,
  handleCloseSaleRelay,
  type CloseSaleHandlerDependencies,
} from "../app/lib/server/close-sale-handlers";
import { createCloseSaleDependencies } from "../app/lib/server/close-sale-runtime";
import { DLMM_LAUNCH_COST_LAMPORTS } from "../app/lib/server/dlmm-launch-chain";
import {
  findFillBookAddress,
  findFillOrdersAddress,
  readFillBook,
  readFillOrders,
  REVEAL_DEADLINE_SECONDS,
} from "../app/lib/server/fill-chain";
import { serverEnv } from "../app/lib/server/env";
import { checkClusterAtStart } from "../app/lib/server/server-keys-start";
import { fakeTurnkeyWalletSigner } from "../app/lib/server/fake-turnkey.dev";
import {
  buildCloseSaleInstruction,
  effectivePhase,
  listUnpaidTickets,
  readDlmmPoolRecord,
  type UnpaidTicket,
} from "../app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  unclaimableReason,
  type LauncherDependencies,
} from "../app/lib/server/launcher";
import { createLauncherDependencies } from "../app/lib/server/launcher-runtime";
import { relayPullKeyTransaction } from "../app/lib/server/pull-key-relay";
import {
  createRelayRpc,
  RELAY_READ_TIMEOUT_MS,
} from "../app/lib/server/relay-rpc";
import { saleRoundThrough } from "../app/lib/chain/sale-round";
import { tokensWaitingIn } from "../app/lib/chain/ticket-seal";
import {
  createAccountReader,
  type ChainAccount,
} from "../app/lib/server/token-chain";
import {
  findTicketAddress,
  prepareTrustedSaleTransaction,
  relayTrustedSaleTransaction,
  TrustedSaleError,
} from "../app/lib/server/trusted-sale-relay";
import { createTrustedSaleDependencies } from "../app/lib/server/trusted-sale-runtime";
import { memberWallet } from "../app/lib/server/wallets";
import {
  dlmmEventOf,
  dlmmRunsOf,
  tokenAmountOf,
  type Check,
} from "./lib/dlmm-devnet";
import {
  dlmmBetweenStepsChecks,
  dlmmFillChecks,
  dlmmFirstStepChecks,
  dlmmLaunchCallsLine,
  dlmmLaunchChecks,
  dlmmLaunchCostChecks,
  dlmmLaunchEventChecks,
  dlmmLaunchPathOf,
  dlmmRecordAddressesOf,
  dlmmSettingsChecks,
  dlmmStepOf,
  dlmmSwapEventsOf,
  ownInstructionsOf,
  vaultMovesOf,
  type DlmmLaunchPath,
  type FillBookOrder,
  type TopInstruction,
} from "./lib/dlmm-devnet-launch";
import {
  findOutsidePoolAddresses,
  getOutsidePoolAttempt,
  OUTSIDE_POOL_CASES,
  outsidePoolCreatorChecks,
  outsidePoolFreeChecks,
  outsidePoolInUseChecks,
  outsidePoolRefusalChecks,
  sameAccountsExist,
  type AttemptOutcome,
} from "./lib/dlmm-outside-pool";
import {
  generatedConnections,
  generatedMembers,
  generatedMembersOnlyRefusal,
  memberSecret,
  signAsMember,
  type GeneratedMember,
} from "./lib/generated-members";
import { isSealableLevel, NO_LIMIT } from "../app/lib/trusted-sale/seal";

const TAG = "close-and-launch:devnet";
/** What a token's DLMM Pro record holds where it names no config (a pool from before Bench had its config): 32 zero bytes. */
const NO_CONFIG = "11111111111111111111111111111111" as Address;
const LAMPORTS_PER_SOL = 1_000_000_000n;
const USAGE =
  "usage: npm run close-and-launch:devnet -- [--deposit <from>:<owner>:<SOL>[:<level SOL | none>]] [--withdraw <from>:<owner>] [--expect-refusal <owner>] [--expect-reopened <owner>] [--close <owner>] [--launch <owner>] [--outsider <from>:<owner>] …";

/**
 * For the simulated close of `--expect-refusal`: `close_sale` used 9,006
 * compute units in the program's tests; the program itself is what the
 * transaction loads.
 */
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const CLOSE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = BENCH_LOADED_DATA_LIMIT;

/**
 * The chain's clock for the pull-key relay, read as the routes read it
 * (app/lib/server/pull-key-approval.ts: chainClock). The script can't take
 * that module's own: it reaches the session's cookies (`next/headers`, by
 * way of passkey-store.ts), which Node can't load outside Next, and since
 * 2026-11-28 that stopped this script before its first line.
 */
function chainClock(rpcUrl: string): () => Promise<bigint> {
  const reader = createAccountReader(rpcUrl, {
    timeoutMs: RELAY_READ_TIMEOUT_MS,
  });
  return () =>
    readChainTime({ account: (address) => reader.getAccount(address) });
}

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

// ---------------------------------------------------------------- arguments and guards

type Step =
  | {
      kind: "deposit";
      from: string;
      owner: string;
      lamports: bigint;
      /** The order's trust level in lamports; NO_LIMIT for none. */
      level: bigint;
    }
  | { kind: "withdraw"; from: string; owner: string }
  | { kind: "expect-refusal"; owner: string }
  | { kind: "expect-reopened"; owner: string }
  | { kind: "close"; owner: string }
  | { kind: "launch"; owner: string }
  | { kind: "outsider"; from: string; owner: string };

function parseSteps(args: readonly string[]): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value) refuse(`${flag} needs a value; ${USAGE}`);
    if (flag === "--launch") steps.push({ kind: "launch", owner: value });
    else if (flag === "--close") steps.push({ kind: "close", owner: value });
    else if (flag === "--expect-refusal")
      steps.push({ kind: "expect-refusal", owner: value });
    else if (flag === "--expect-reopened")
      steps.push({ kind: "expect-reopened", owner: value });
    else if (flag === "--deposit") {
      const [from, owner, sol, levelText, ...rest] = value.split(":");
      if (!from || !owner || !sol || rest.length > 0)
        refuse(`--deposit takes <from>:<owner>:<SOL>[:<level>]; ${USAGE}`);
      let lamports: bigint;
      try {
        lamports = solToLamports(sol);
      } catch {
        refuse(`--deposit: ${sol} isn't an amount of SOL`);
      }
      let level = NO_LIMIT;
      if (levelText !== undefined && levelText !== "none") {
        try {
          level = solToLamports(levelText);
        } catch {
          refuse(`--deposit: ${levelText} isn't a trust level in SOL`);
        }
        if (!isSealableLevel(level))
          refuse(`--deposit: a trust level is at least 0.001 SOL`);
      }
      steps.push({ kind: "deposit", from, owner, lamports, level });
    } else if (flag === "--withdraw") {
      const [from, owner, ...rest] = value.split(":");
      if (!from || !owner || rest.length > 0)
        refuse(`--withdraw takes <from>:<owner>; ${USAGE}`);
      steps.push({ kind: "withdraw", from, owner });
    } else if (flag === "--outsider") {
      const [from, owner, ...rest] = value.split(":");
      if (!from || !owner || rest.length > 0)
        refuse(`--outsider takes <from>:<owner>; ${USAGE}`);
      steps.push({ kind: "outsider", from, owner });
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
const sender = createSenderRpc(rpcUrl);
const payer = await benchPayer();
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

/** A token account's mint, owner and amount (the same layout in SPL Token and Token-2022). */
async function tokenAccount(address: Address) {
  const found = await account(address);
  if (!found || found.data.length < 72) return null;
  const key = (at: number) =>
    getAddressDecoder().decode(found.data.subarray(at, at + 32));
  return {
    program: found.owner,
    mint: key(0),
    owner: key(32),
    amount: getU64Decoder().decode(found.data, 64),
  };
}

/** What a landed transaction used: compute units, size and fee. */
async function measured(signature: Signature): Promise<string> {
  // A node may know a signature's status a moment before the transaction.
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await rpc
      .getTransaction(signature, {
        ...confirmed,
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    if (found) {
      const bytes = getBase64Encoder().encode(found.transaction[0]).length;
      return `${found.meta?.computeUnitsConsumed ?? "?"} compute units, ${bytes} bytes, fee ${found.meta?.fee ?? "?"} lamports`;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return "not measured: the node doesn't serve the transaction yet";
}

/** The signatures of everything the launcher sent, in order: the script measures what landed of it. */
const sentByLauncher: Signature[] = [];

/** The launcher as the app wires it (launcher-runtime.ts), its sends noted. */
async function launcherDependencies(): Promise<LauncherDependencies> {
  const deps = await createLauncherDependencies({ benchPayer: payer, rpcUrl });
  return {
    ...deps,
    sender: {
      ...deps.sender,
      rpc: {
        ...deps.sender.rpc,
        send: async (transaction) => {
          const signature = getSignatureFromTransaction(
            getTransactionDecoder().decode(
              getBase64Encoder().encode(transaction)
            )
          );
          if (!sentByLauncher.includes(signature))
            sentByLauncher.push(signature);
          await deps.sender.rpc.send(transaction);
        },
      },
    },
  };
}

/** Prints what each transaction the launcher landed since `mark` used. */
async function sayLanded(label: string, mark: number) {
  for (const signature of sentByLauncher.slice(mark)) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    // A transaction signed again under a later blockhash never lands itself.
    if (!status || status.err) continue;
    say(`${label}: ${signature} (${await measured(signature)})`);
  }
}

async function readGlobal(): Promise<Global> {
  const [address] = await findGlobalPda();
  return (await fetchGlobal(rpc, address, confirmed)).data;
}

/** Bench's DLMM Pro settings (`["dlmm_settings"]`: the template), or null until the admin set some. */
async function readDlmmSettings(): Promise<DlmmSettings | null> {
  const [address] = await findDlmmSettingsPda();
  const found = await fetchMaybeDlmmSettings(rpc, address, confirmed);
  return found.exists ? found.data : null;
}

/**
 * The DLMM Pro settings in one line, with whether a launch could run on
 * them: the template, and the config every pool is created through.
 */
function dlmmSettingsLine(settings: DlmmSettings | null, global: Global) {
  if (!settings) return "DLMM Pro settings: none";
  return `DLMM Pro settings (${dlmmSettingsReadiness(settings)}): template ${
    settings.startingMarketCap === 0n
      ? "not set"
      : `for M0 ${formatSol(settings.startingMarketCap)} SOL${global.templateFrozen ? " (frozen)" : ""}, tick spacing ${settings.tickSpacing}, floor tick ${settings.floorTick}, a pull's order ${formatSol(settings.orderLamports)} SOL`
  }; config ${dlmmConfigOf(settings) ?? "not set"}`;
}

// ---------------------------------------------------------------- the generated members

const members = await generatedMembers();
const connected = await generatedConnections(members);

function memberNamed(name: string): GeneratedMember {
  const handle = name.toLowerCase().replace(/^fake_/, "");
  const member = members.find((candidate) => candidate.handle === handle);
  if (!member) refuse(`no generated member ${name}`);
  return member;
}

/** The token state at `address` as the chain has it now, or null. */
async function tokenStateAt(address: Address) {
  const found = await fetchMaybeTokenState(rpc, address, confirmed);
  return found.exists ? found.data : null;
}

/** A generated member's token as the chain has it, or null without one. */
async function tokenOf(member: GeneratedMember) {
  const wallet = await memberWallet(member.id);
  if (!wallet) return null;
  const [statePda] = await findTokenStatePda({ owner: wallet });
  const state = await tokenStateAt(statePda);
  return state ? { wallet, statePda, state } : null;
}

const PHASES = {
  [SalePhase.Open]: "open",
  [SalePhase.Closed]: "closed",
  [SalePhase.Live]: "live",
} as const;
const now = () => BigInt(Math.floor(Date.now() / 1000));

// ---------------------------------------------------------------- the survey

async function survey() {
  const global = await readGlobal();
  say(`launches ${global.launchesOpen ? "open" : "NOT open"}`);
  say(dlmmSettingsLine(await readDlmmSettings(), global));
  say(
    `Bench's payer ${payer.address}: ${formatSol(await balance(payer.address))} SOL`
  );
  say(`generated members: ${members.length}`);
  for (const member of members) {
    const token = await tokenOf(member);
    const peers = connected.get(member.id) ?? [];
    if (!token) {
      say(`${member.handle} (member ${member.id}): no token`);
      continue;
    }
    const { wallet, state } = token;
    const [pullKeysPda] = await findPullKeysPda({ owner: wallet });
    const pullKeys = await fetchMaybePullKeys(rpc, pullKeysPda, confirmed);
    const tickets = new Map(
      (await listUnpaidTickets(rpcUrl, state.mint)).map((ticket) => [
        ticket.depositor,
        ticket.amount,
      ])
    );
    const peerLines = await Promise.all(
      peers.map(async (peer) => {
        const peerWallet = await memberWallet(peer.id);
        const amount = peerWallet ? tickets.get(peerWallet) : undefined;
        return `${peer.handle}${amount ? ` (${formatSol(amount)} SOL in)` : ""}`;
      })
    );
    say(
      `${member.handle} (member ${member.id}): TT ${state.number}, ${
        PHASES[effectivePhase(state, now())]
      }, ${formatSol(state.presaleTotal)} SOL from ${state.depositors} depositor(s), pull keys ${
        pullKeys.exists ? pullKeys.data.keyCount : "none"
      }, wallet ${wallet} with ${formatSol(await balance(wallet))} SOL; connected to ${
        peerLines.join(", ") || "nobody generated"
      }`
    );
  }
}

// ---------------------------------------------------------------- a deposit or a take-back

/** A depositor's ticket in a mint's trusted sale; null if there is none. */
async function ticketOf(mint: Address, depositor: Address) {
  const found = await fetchMaybeTicket(
    rpc,
    await findTicketAddress(mint, depositor),
    confirmed
  );
  return found.exists ? found.data : null;
}

/**
 * `--deposit` and `--withdraw`: <from> deposits into <owner>'s trusted sale,
 * or takes back all they deposited, through Bench's prepare and relay code.
 * A take-back is read back: the sale's total fell by exactly the ticket's
 * amount, with one depositor fewer, and the ticket is left empty.
 */
async function trustedSaleStep(
  step: Extract<Step, { kind: "deposit" | "withdraw" }>
) {
  const from = memberNamed(step.from);
  const owner = memberNamed(step.owner);
  const label =
    step.kind === "deposit"
      ? `${from.handle} → sale of ${owner.handle}: deposit ${formatSol(step.lamports)} SOL, ${
          step.level === NO_LIMIT
            ? "no limit"
            : `trust level ${formatSol(step.level)} SOL`
        }`
      : `${from.handle} → sale of ${owner.handle}: take back all deposited`;
  const token = await tokenOf(owner);
  const wallet = await memberWallet(from.id);
  if (!token || !wallet) {
    say(
      `${label}: ${token ? `${from.handle} has no wallet` : `${owner.handle} has no token`}`
    );
    failures.push(label);
    return;
  }
  const mint = token.state.mint;
  try {
    const ticket =
      step.kind === "withdraw" ? await ticketOf(mint, wallet) : null;
    // As the routes wire it (no rate limit for this script).
    const deps = await createTrustedSaleDependencies(() => true);
    const { transaction } = await prepareTrustedSaleTransaction(
      from,
      step.kind === "deposit"
        ? {
            action: "deposit",
            mint,
            lamports: step.lamports,
            level: step.level,
            // As the member's browser derives it: their wallet's signature
            // of a fixed transaction, hashed.
            secret: await memberSecret(
              from,
              mint,
              wallet,
              // The sale's round, as the browser reads it (H-24).
              await saleRoundThrough(deps.accounts, mint)
            ),
            typed: null,
          }
        : { action: "withdraw", mint },
      deps
    );
    const result = await relayTrustedSaleTransaction(
      from,
      await signAsMember(from, transaction),
      deps
    );
    say(`${label}: ${result.signature}`);
    if (step.kind === "deposit") return;
    const taken = ticket?.amount ?? 0n;
    const after = await tokenOf(owner);
    say(`  ${from.handle}'s ticket held ${formatSol(taken)} SOL`);
    check(
      "the sale's total fell by exactly the ticket's amount",
      after?.state.presaleTotal === token.state.presaleTotal - taken,
      `${formatSol(token.state.presaleTotal)} → ${formatSol(after?.state.presaleTotal ?? 0n)} SOL`
    );
    check(
      "one depositor fewer",
      after?.state.depositors === token.state.depositors - 1,
      `${token.state.depositors} → ${after?.state.depositors}`
    );
    const left = await ticketOf(mint, wallet);
    check(
      "the ticket is left, empty, until its approval expires",
      left !== null && left.amount === 0n,
      left ? `${left.amount} lamports` : "no ticket"
    );
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
  }
}

/** Why something failed, for the output: a relay's code, else the error without any URL. */
function reasonOf(error: unknown): string {
  if (error instanceof TrustedSaleError) return error.code;
  if (error instanceof CloseSaleError) return error.code;
  if (!(error instanceof Error)) return "error";
  // The RPC URL may carry an API key: a message that names a URL stays out.
  return /https?:\/\//i.test(error.message)
    ? error.name
    : `${error.name}: ${error.message}`;
}

// ---------------------------------------------------------------- the pull key

/**
 * The owner's pull key: the software passkey derived from their X id,
 * registered through Bench's own builder and relay if they have none. A
 * generated member has no sign-in passkey for POST /api/pull-keys/approval
 * to approve, so Bench's approval of the key (since 2026-11-26) is signed
 * here with this environment's approval key (approvalSigner(): its keypair
 * file on devnet), as that route would sign it, and goes first.
 */
async function ensurePullKey(
  owner: GeneratedMember,
  wallet: Address,
  global: Global
): Promise<boolean> {
  const origin = new TextDecoder().decode(
    Uint8Array.from(global.passkeyOrigin).subarray(0, global.passkeyOriginLen)
  );
  const passkey = await createSoftwarePasskeyFromSeed(origin, owner.xUserId);
  const [pullKeysPda] = await findPullKeysPda({ owner: wallet });
  const existing = await fetchMaybePullKeys(rpc, pullKeysPda, confirmed);
  if (existing.exists) {
    const keys = existing.data.keys.slice(0, existing.data.keyCount);
    const seeded = keys.some((key) =>
      sameKey(Uint8Array.from(key), passkey.publicKey)
    );
    say(
      `pull key: ${keys.length} registered${seeded ? " (the software passkey of this script)" : " (not this script's software passkey)"}`
    );
    return true;
  }
  // From the cluster's clock, which the program holds the expiry to.
  const chainNow = await readChainTime(createPullChainReader(rpcUrl));
  const expiresAt = approvalExpiry(chainNow);
  const proof = await passkey.approve(
    pullKeyChallenge(
      BENCH_PROGRAM_ADDRESS,
      wallet,
      passkey.publicKey,
      expiresAt
    ),
    expiresAt
  );
  try {
    const approvalKey = await approvalSigner();
    const approval = await signKeyApproval(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        owner: wallet,
        key: passkey.publicKey,
        step: KeyApprovalStep.FirstKey,
        expiresAt: chainNow + BigInt(KEY_APPROVAL_LIFETIME),
      },
      approvalKey
    );
    const unsigned = await buildRegisterPullKeyTransaction(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        benchPayer: payer.address,
        owner: wallet,
        lifetime: (await rpc.getLatestBlockhash(confirmed).send()).value,
        estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
      },
      {
        key: passkey.publicKey,
        proof,
        benchApproval: {
          instructionData: Uint8Array.from(approvalInstruction(approval).data!),
        },
      }
    );
    const { signature } = await relayPullKeyTransaction(
      { memberId: owner.id, transaction: await signAsMember(owner, unsigned) },
      {
        memberWallet: (memberId) => memberWallet(memberId),
        benchPayer: payer,
        rpc: createRelayRpc(rpcUrl),
        approvalSigner: async () => approvalKey.address,
        chainTime: chainClock(rpcUrl),
        allow: () => true,
      }
    );
    say(`pull key registered: ${signature} (${await measured(signature)})`);
    return true;
  } catch (error) {
    say(
      `pull key: registration failed (${error instanceof Error ? error.name : "error"})`
    );
    failures.push("register the pull key");
    return false;
  }
}

// ---------------------------------------------------------------- a close while launches are closed

async function closeTransaction(owner: GeneratedMember, wallet: Address) {
  return {
    instructions: [await buildCloseSaleInstruction(wallet)],
    signers: [await fakeTurnkeyWalletSigner(owner.xUserId)],
    computeUnitLimit: CLOSE_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: CLOSE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  };
}

async function expectRefusal(owner: GeneratedMember) {
  say(`--- ${owner.handle}: a close while launches aren't open ---`);
  const global = await readGlobal();
  const token = await tokenOf(owner);
  if (!token) return check(`${owner.handle} has a token`, false);
  if (global.launchesOpen)
    return check("launches aren't open yet", false, "they are");
  // Without pull keys the close fails earlier, on its accounts.
  if (!(await ensurePullKey(owner, token.wallet, global))) return;
  // Bench refuses before the owner signs anything.
  const prepared = await prepareCloseSale(
    owner,
    await createCloseSaleDependencies(() => true)
  ).then(
    () => "prepared",
    (error) => reasonOf(error)
  );
  check(
    "Bench's prepare refuses with launches_not_open",
    prepared === "launches_not_open",
    prepared
  );
  // And so does the program, for a close that isn't Bench's.
  const simulation = await simulateBenchTransaction(
    await closeTransaction(owner, token.wallet),
    { rpc: sender, benchPayer: payer }
  );
  const logs = simulation.logs ?? [];
  check(
    "the program refuses the close with LaunchesNotOpen",
    !simulation.ok && logs.some((line) => line.includes("LaunchesNotOpen")),
    logs.find((line) => line.includes("Error")) ?? "no error in the logs"
  );
}

// ---------------------------------------------------------------- a close within a day of a lapse

const isoTime = (seconds: bigint) =>
  new Date(Number(seconds) * 1000).toISOString();

/**
 * `--expect-reopened`: a sale whose close lapsed less than a day ago
 * (docs/creator-withdrawal-model.md, rule 5: the lapse, and the day after
 * it). A new close must be refused by Bench's prepare, before the owner
 * signs anything, and by the program, for a close that isn't Bench's. The
 * close is only simulated and no pull key is registered: nothing is sent.
 */
async function expectReopened(owner: GeneratedMember) {
  say(`--- ${owner.handle}: a close within a day of a lapsed close ---`);
  const global = await readGlobal();
  const token = await tokenOf(owner);
  if (!token) return check(`${owner.handle} has a token`, false);
  if (!global.launchesOpen)
    return check("launches are open", false, "they aren't");
  const state = token.state;
  say(
    `TT ${state.number} (mint ${state.mint}): ${PHASES[state.phase]} on the chain, closed at ${isoTime(state.closedAt)}; ${PHASES[effectivePhase(state, now())]} by the lapse; now ${isoTime(now())}`
  );
  check(
    "the close has lapsed: the sale counts as open",
    state.phase === SalePhase.Closed &&
      effectivePhase(state, now()) === SalePhase.Open
  );
  // A sale that was closed has a pull key: its close needed one.
  const [pullKeysPda] = await findPullKeysPda({ owner: token.wallet });
  const pullKeys = await fetchMaybePullKeys(rpc, pullKeysPda, confirmed);
  if (!pullKeys.exists)
    return check("the owner has a pull key", false, "none registered");
  // Bench refuses before the owner signs anything.
  const prepared = await prepareCloseSale(
    owner,
    await createCloseSaleDependencies(() => true)
  ).then(
    () => "prepared",
    (error) => reasonOf(error)
  );
  check(
    "Bench's prepare refuses with reopened",
    prepared === "reopened",
    prepared
  );
  // And so does the program, for a close that isn't Bench's.
  const simulation = await simulateBenchTransaction(
    await closeTransaction(owner, token.wallet),
    { rpc: sender, benchPayer: payer }
  );
  const logs = simulation.logs ?? [];
  check(
    "the program refuses the close with SaleJustReopened",
    !simulation.ok && logs.some((line) => line.includes("SaleJustReopened")),
    logs.find((line) => line.includes("Error")) ?? "no error in the logs"
  );
}

// ---------------------------------------------------------------- close, launch, pay out, read back

/**
 * The owner's close as their browser runs it (app/lib/close-sale/client.ts:
 * closeTrustedSale), its requests handed to the routes' handlers with
 * Bench's own prepare and relay (no rate limit for this script): a recent
 * blockhash, the owner's one signature, bench_payer's after the relay's
 * checks. The browser's own rules, as they are: each close prepared is held
 * to the owner's wallet and Bench's payer as the chain's settings name it
 * (`global`) before it is signed; an answer that leaves the close open is
 * asked about again 5 seconds later with the same bytes; a close whose
 * blockhash ran out is prepared and signed again, three at most; a new close
 * refused because the sale closed meanwhile asks about the last one. Nothing
 * launches from this relay: the script launches through the launcher below,
 * to tell the costs apart.
 */
async function closeThroughRelay(
  owner: GeneratedMember,
  wallet: Address,
  global: Global
): Promise<boolean> {
  const handlerDeps: CloseSaleHandlerDependencies = {
    sameOrigin: () => true,
    // Generated members have finished signing up and accepted the terms.
    sessionUser: async () => ({
      id: owner.id,
      xUserId: owner.xUserId,
      onboardedAt: new Date(),
    }),
    isNetworkMember: async () => true,
    acceptedTerms: async () => true,
    allow: () => true,
    // The script's own closes on devnet: the site's pause isn't theirs.
    closesPaused: () => false,
    dependencies: () => createCloseSaleDependencies(() => true),
  };
  // The browser's requests, as the routes take them. A request's own time
  // limit ends it, as in the browser: the relay goes on meanwhile.
  const fetch: FetchLike = async (path, init) => {
    const request = new Request(`http://localhost${path}`, init);
    const handled =
      path === "/api/close-sale/prepare"
        ? handleCloseSalePrepare(request, handlerDeps)
        : path === "/api/close-sale/relay"
          ? handleCloseSaleRelay(request, handlerDeps)
          : Promise.reject(new Error(`no route ${path}`));
    const response = await new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
        { once: true }
      );
      handled.then(resolve, reject);
    });
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as {
      status?: string;
      error?: { code?: string };
    } | null;
    say(
      `close: ${path.endsWith("/prepare") ? "prepare" : "relay"} answered ${response.status} ${body?.error?.code ?? body?.status ?? (path.endsWith("/prepare") ? "prepared" : "?")}`
    );
    return response;
  };
  try {
    const outcome = await closeTrustedSale(
      { wallet, benchPayer: global.benchPayer },
      {
        fetch,
        signTransaction: (wire) => signAsMember(owner, wire),
      }
    );
    say(
      outcome.signature
        ? `close: ${outcome.signature} (${await measured(outcome.signature as Signature)})`
        : "close: the sale is closed (not known to be by this signature)"
    );
    return true;
  } catch (error) {
    if (
      error instanceof CloseSaleRequestError &&
      error.code === "not_confirmed"
    )
      say(
        "close: whether it landed isn't known. It can land until its blockhash runs out, about a minute: run this step again then"
      );
    else {
      say(
        `close: FAILED (${error instanceof CloseSaleRequestError ? error.code : reasonOf(error)})`
      );
      if (error instanceof CloseSaleRequestError)
        for (const line of (error.logs ?? []).slice(-12)) say(`    ${line}`);
    }
    failures.push("close");
    return false;
  }
}

/** The pull key and the close, and nothing after it: the settle job launches and pays out. */
async function closeSale(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): close only ---`);
  const token = await tokenOf(owner);
  if (!token) return check(`${owner.handle} has a token`, false);
  const global = await readGlobal();
  if (
    !global.launchesOpen ||
    dlmmSettingsReadiness(await readDlmmSettings()) !== "ready"
  )
    return check(
      "launches are open and the template is set",
      false,
      "run the admin scripts first (set-dlmm-template, open-launches)"
    );
  if (!(await ensurePullKey(owner, token.wallet, global))) return;
  const presale = token.state.presaleTotal;
  say(
    `TT ${token.state.number} (mint ${token.state.mint}): ${PHASES[effectivePhase(token.state, now())]}, ${formatSol(presale)} SOL from ${token.state.depositors} depositor(s)`
  );
  if (effectivePhase(token.state, now()) !== SalePhase.Open)
    return check("the trusted sale is open", false, "nothing to close");
  if (presale === 0n)
    return check("the trusted sale holds deposits", false, "it's empty");
  if (!(await closeThroughRelay(owner, token.wallet, global))) return;
  const state = await tokenStateAt(token.statePda);
  check("the sale is closed", state?.phase === SalePhase.Closed);
  check("the close froze the amount", state?.presaleTotal === presale);
  say("left to the settle job: npm run settle-sales -- --run --max-sol <SOL>");
}

async function launchSale(owner: GeneratedMember) {
  say(`--- ${owner.handle} (member ${owner.id}): close, launch, pay out ---`);
  const token = await tokenOf(owner);
  if (!token) return check(`${owner.handle} has a token`, false);
  return await launchSaleOnDlmm(owner, token, await readGlobal());
}

async function associatedAccount(owner: Address, mint: Address) {
  const [address] = await findAssociatedTokenPda({
    owner,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return address;
}

/**
 * Every depositor's tokens and refund, the closed tickets, the payout vault
 * and the fill's book, after the payouts (Bench's own accounts of the
 * token). Each order's tokens are its share of the fill's weights
 * (`floor(weight * bought / total weight)`; an order nobody revealed has
 * none) and its refund what the fill didn't take, back in its wallet.
 *
 * A share the depositor's token account can't take safely isn't paid into
 * it: it waits in the payout vault, counted in the ticket, which stays open
 * until the settle job's claim (payout.rs; the second review's H-04). On
 * devnet that is every deposit from before a first deposit opened the
 * depositor's account (H-11, 2026-11-27): the read-back took those for wrong
 * until 2026-12-10.
 */
async function readBackPayouts(input: {
  mint: Address;
  a: { launchRecord: Address; payoutVault: Address; tokenVault: Address };
  presale: bigint;
  bought: bigint;
  unpaid: readonly UnpaidTicket[];
  paysEveryone: boolean;
  vaultAfterLaunch: bigint;
  /** The close's orders as the launch left them; null for a launch from before the fill. */
  fill: { orders: readonly FillBookOrder[]; totalWeight: bigint } | null;
  walletsBefore: ReadonlyMap<Address, bigint>;
  fillAt: { book: Address; orders: Address };
}) {
  const { mint, a, presale, bought, unpaid, paysEveryone, vaultAfterLaunch } =
    input;
  let paid = 0n;
  let refunded = 0n;
  let wrong = 0;
  /** The shares that wait in the payout vault, and how many tickets count them. */
  let waiting = 0n;
  let waitingTickets = 0;
  for (const ticket of unpaid) {
    const order = input.fill?.orders.find(
      (entry) => entry.ticket === ticket.address
    );
    const share = input.fill
      ? order && input.fill.totalWeight > 0n
        ? (order.weight * bought) / input.fill.totalWeight
        : 0n
      : (ticket.amount * bought) / presale;
    const refund = input.fill ? ticket.amount - (order?.fill ?? 0n) : 0n;
    paid += share;
    refunded += refund;
    const destination = await associatedAccount(ticket.depositor, mint);
    const held = await tokenAccount(destination);
    const before = input.walletsBefore.get(ticket.depositor);
    const refundRight =
      before !== undefined &&
      (await balance(ticket.depositor)) - before === refund;
    const left = await fetchMaybeTicket(rpc, ticket.address, confirmed);
    const waits = left.exists ? tokensWaitingIn(left.data.seal) : null;
    if (left.exists && waits !== null) {
      // The whole share waits, no refund beside it in the ticket, and the
      // account still can't take it: the launcher's own reading of the
      // program's rule, which the settle job claims by.
      const reason = unclaimableReason({
        wallet: await account(ticket.depositor),
        account: await account(destination),
        depositor: ticket.depositor,
        mint,
      });
      waiting += waits;
      waitingTickets += 1;
      if (
        share === 0n ||
        waits !== share ||
        left.data.amount !== 0n ||
        reason === null ||
        !refundRight
      )
        wrong += 1;
      continue;
    }
    const tokensRight =
      share === 0n
        ? (held?.amount ?? 0n) === 0n
        : held?.amount === share && held.owner === ticket.depositor;
    if (!tokensRight || left.exists || !refundRight) wrong += 1;
  }
  check(
    waitingTickets === 0
      ? `each of the ${unpaid.length} depositor(s) holds their share of the fill's tokens, has what the fill didn't take back in SOL, and their ticket is closed`
      : `each of the ${unpaid.length} depositor(s) holds their share of the fill's tokens with their ticket closed, or the share waits for them, counted in their ticket, because their token account can't take it; and each has what the fill didn't take back in SOL`,
    wrong === 0,
    wrong === 0
      ? `${paid - waiting} base units paid${waitingTickets > 0 ? `, ${waiting} waiting for ${waitingTickets} depositor(s)` : ""}, ${formatSol(refunded)} SOL refunded`
      : `${wrong} wrong`
  );
  const record = await fetchMaybeLaunchRecord(rpc, a.launchRecord, confirmed);
  const unpaidLeft = record.exists ? record.data.unpaidTickets : -1;
  check("no ticket is left unpaid", unpaidLeft === 0, `${unpaidLeft} left`);
  if (!record.exists || unpaidLeft !== 0) return;
  if (waitingTickets === 0)
    check(
      "the payout vault is closed",
      (await account(a.payoutVault)) === null
    );
  else {
    check(
      "the payout vault stays open with the shares that wait, as the launch record counts them, and nothing else",
      (await tokenAccount(a.payoutVault))?.amount === waiting &&
        record.data.parkedTokens === waiting,
      `${waiting} base units`
    );
    say(
      "left to the settle job, once each of those depositors has a token account of their own that can take their share: npm run settle-sales -- --run --max-sol <SOL>"
    );
  }
  if (input.fill)
    check(
      "the fill's book and its orders are closed, their rent back to Bench's payer",
      (await account(input.fillAt.book)) === null &&
        (await account(input.fillAt.orders)) === null
    );
  if (!paysEveryone) return;
  // Flooring leaves less than one base unit per depositor.
  const dust = bought - paid;
  const vault = (await tokenAccount(a.tokenVault))?.amount;
  check(
    "the rounding dust went to the token vault",
    vault === vaultAfterLaunch + dust && dust < BigInt(unpaid.length),
    `${dust} base units`
  );
}

// ---------------------------------------------------------------- the launch on DLMM Pro

/** Prints and counts the named checks of a read-back (scripts/lib/dlmm-devnet*.ts). */
function report(checks: readonly Check[]) {
  for (const { name, ok, detail } of checks) check(name, ok, detail);
}

/** The words for each way the launcher's DLMM Pro launch goes (docs/dlmm-pro.md, section 2, item 2). */
const DLMM_LAUNCH_PATHS: Record<DlmmLaunchPath, string> = {
  "one-transaction": "both steps in one transaction",
  "two-transactions":
    "one after the other: the pool's creation, then the launch (together they would have made more than a transaction's 64 calls)",
  "second-step-alone":
    "the second step alone: the token's pool was created earlier",
};

/** `getTransaction` with the "json" encoding, as far as it is read here: what transactions.ts reads, and the fee. */
type JsonTransaction = RpcTransaction & {
  meta: (NonNullable<RpcTransaction["meta"]> & { fee: bigint | number }) | null;
};

/**
 * A transaction that landed, as the node serves it: every instruction that
 * ran in it, the program's calls to itself among them
 * (app/lib/chain/transactions.ts), its own instructions, each of them with
 * the calls made inside it where the node lists those (`steps`), and its
 * fee; null if the node doesn't serve it.
 */
async function servedTransaction(signature: Signature) {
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
      const own: TopInstruction[] = (
        found.transaction.message.instructions ?? []
      ).map((instruction) => ({
        programAddress: watch.accountKeys[instruction.programIdIndex],
        data: new Uint8Array(getBase58Encoder().encode(instruction.data)),
      }));
      return {
        watch,
        own,
        steps: ownInstructionsOf(
          watch.instructions,
          found.meta?.innerInstructions
        ),
        fee: BigInt(found.meta?.fee ?? 0),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

/**
 * The launcher's transactions since `mark` that landed, with an error or
 * without (a landed transaction is charged its fee either way), as the node
 * serves them; and how many landed that the node doesn't serve.
 */
async function landedSince(mark: number) {
  const landed: NonNullable<Awaited<ReturnType<typeof servedTransaction>>>[] =
    [];
  let unserved = 0;
  for (const signature of sentByLauncher.slice(mark)) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    // A transaction signed again under a later blockhash never lands itself.
    if (!status) continue;
    const served = await servedTransaction(signature);
    if (served) landed.push(served);
    else unserved += 1;
  }
  return { landed, unserved };
}

/**
 * The accounts of `mint`'s DLMM Pro launch: Bench's own accounts of the
 * token, the pool's as the token's DLMM Pro record names them where its
 * pool exists (it keeps those whatever the settings say now) and as the
 * settings make them otherwise, through the config they name; and, for
 * what the launch costs, the accounts it leaves, the pool's SOL reserve,
 * and its two helpers (`launch_payer`, which pays DLMM Pro's rent, and
 * `launch_wsol`, which the first step creates and the second wraps the
 * trusted sale's SOL in), which the second step closes.
 */
async function dlmmLaunchAccounts(
  mint: Address,
  wallet: Address,
  settings: DlmmSettings,
  record: DlmmPoolRecord | null
) {
  const a = await findDlmmLaunchAddresses({
    mint,
    owner: wallet,
    floorArrayIndex: settings.floorArrayIndex,
    topArrayIndex: settings.topArrayIndex,
    config: settings.poolConfig,
  });
  const pool = record ? await dlmmPoolAccountsOf(record) : a;
  return {
    ...a,
    ...pool,
    kept: [
      a.dlmmPoolRecord,
      a.positionNftMint,
      pool.positionNftAccount,
      pool.position,
      pool.pool,
      pool.oracle,
      pool.reserveX,
      pool.tickArrayLower,
      pool.tickArrayUpper,
      a.launchRecord,
      a.payoutVault,
    ],
    helpers: [a.launchPayer, a.launchWsol],
  };
}

/**
 * `--launch`: the pull key and the close, the launcher's DLMM Pro launch,
 * the script's own read-back of it, then the payouts. Before anything is
 * sent, the close included: launches open, and Bench's DLMM Pro settings
 * holding a template and naming a config, unless the token's pool exists
 * already (its second step takes everything from the token's record).
 */
async function launchSaleOnDlmm(
  owner: GeneratedMember,
  token: NonNullable<Awaited<ReturnType<typeof tokenOf>>>,
  global: Global
) {
  const { wallet, statePda } = token;
  const mint = token.state.mint;
  const reader = createAccountReader(rpcUrl);
  if (!global.launchesOpen)
    return check(
      "launches are open",
      false,
      "run the admin scripts first (set-dlmm-template, open-launches)"
    );
  const settings = await readDlmmSettings();
  if (await readDlmmPoolRecord(reader, mint))
    say(
      "the token's pool was created earlier (its DLMM Pro record exists): the second step goes alone, on the template the pool was created with"
    );
  else {
    const ready = dlmmSettingsChecks(settings);
    report(ready);
    if (ready.some(({ ok }) => !ok)) return;
  }
  // A pool is only ever created through the settings.
  if (!settings) return check("Bench's DLMM Pro settings exist", false);
  const atStart = await balance(payer.address);
  const readState = () => tokenStateAt(statePda);

  // 1. The pull key: no token goes live without one.
  if (!(await ensurePullKey(owner, wallet, global))) return;
  const afterKey = await balance(payer.address);

  // 2. The close: prepared and relayed by Bench on a recent blockhash,
  //    signed once by the owner; Bench's payer pays the fee.
  let state = (await readState()) ?? token.state;
  const presale = state.presaleTotal;
  say(
    `TT ${state.number} (mint ${mint}): ${PHASES[effectivePhase(state, now())]}, ${formatSol(presale)} SOL from ${state.depositors} depositor(s)`
  );
  if (effectivePhase(state, now()) === SalePhase.Open) {
    if (presale === 0n)
      return check("the trusted sale holds deposits", false, "it's empty");
    if (!(await closeThroughRelay(owner, wallet, global))) return;
    state = (await readState()) ?? state;
    check("the sale is closed", state.phase === SalePhase.Closed);
    check("the close froze the amount", state.presaleTotal === presale);
  }
  const afterClose = await balance(payer.address);

  // 3. The launch, by the launcher: both steps in one transaction where they
  //    fit, else one after the other, or the second alone. What lies at the
  //    accounts it creates is read first: Bench's payer is held to it.
  const createdEarlier = await readDlmmPoolRecord(reader, mint);
  const a = await dlmmLaunchAccounts(mint, wallet, settings, createdEarlier);
  const costed = [payer.address, ...a.kept, a.reserveY, ...a.helpers];
  const before = await reader.getAccounts([...costed, a.tokenVault]);
  const vaultBefore = tokenAmountOf(before[costed.length]?.data);
  // The close's fill book (step 15): its rent is the payer's, the refunds
  // the launch moves into it aren't.
  const closedAt = state.closedAt;
  const fillAt = {
    book: await findFillBookAddress(mint, closedAt),
    orders: await findFillOrdersAddress(mint, closedAt),
  };
  const fillBefore = await reader.getAccounts([fillAt.book, fillAt.orders]);
  // The pool exists and the launch hasn't run: the chain shows what the
  // first step left. An address that only holds lamports someone sent there
  // is no token account.
  if (createdEarlier && state.phase !== SalePhase.Live)
    report(
      dlmmBetweenStepsChecks({
        vaultTokens: vaultBefore,
        wsol: before[costed.indexOf(a.launchWsol)] ?? null,
        launchPayer: a.launchPayer,
      })
    );
  const launcher = await launcherDependencies();
  let mark = sentByLauncher.length;
  const launch = await launchToken({ owner: wallet, mint }, launcher);
  await sayLanded("launch", mark);
  if (launch.status === "failed" && launch.kind !== "read-back-failed") {
    say(`launch: FAILED (${launch.kind})`);
    failures.push("launch");
    return;
  }
  if (launch.status === "already-live") say("launch: already live");
  check(
    "the launcher's read-back holds",
    launch.status !== "failed",
    launch.status === "failed" ? (launch.checks ?? []).join(", ") : ""
  );
  const sent = await landedSince(mark);
  const succeeded = sent.landed.filter(({ watch }) => !watch.failed);
  const path = dlmmLaunchPathOf(succeeded.map(({ own }) => own));
  if (sent.landed.length > 0 || sent.unserved > 0) {
    check(
      "the launch went one of DLMM Pro's three ways",
      path !== null && sent.unserved === 0,
      path
        ? DLMM_LAUNCH_PATHS[path]
        : `${sent.landed.length} transaction(s) that no DLMM Pro launch sends, ${sent.unserved} the node doesn't serve`
    );
    if (path) say(`launch: ${DLMM_LAUNCH_PATHS[path]}`);
  }
  for (const { steps } of succeeded)
    say(
      `launch: ${steps ? dlmmLaunchCallsLine(steps) : "the node doesn't list this transaction's calls"}`
    );
  const createdNow = path === "one-transaction" || path === "two-transactions";
  // The accounts it left, before anything else moves them: the cost first.
  const after = await reader.getAccounts(costed);
  const fillAfter = await reader.getAccounts([fillAt.book, fillAt.orders]);
  // What the first step did with the supply, from its own calls: the state
  // between the steps is on the chain only where they went one by one.
  if (createdNow) {
    const firstStep = dlmmStepOf(
      succeeded.flatMap(({ steps }) => steps ?? []),
      mint,
      "create-pool"
    );
    report(
      dlmmFirstStepChecks({
        vaultBefore,
        moves: firstStep ? vaultMovesOf(firstStep.called, a.tokenVault) : null,
        reserveX: a.reserveX,
      })
    );
  }

  // The read-back, from the token's DLMM Pro record and what it names.
  const record = await readDlmmPoolRecord(reader, mint);
  const launchRecord = await fetchMaybeLaunchRecord(
    rpc,
    a.launchRecord,
    confirmed
  );
  if (!launchRecord.exists) return check("the launch record exists", false);
  const bought = launchRecord.data.tokensBought;
  // What the launch bought with: the fill's total; a launch from before
  // the fill bought with the whole sale.
  const buy =
    launchRecord.data.filledTotal > 0n
      ? launchRecord.data.filledTotal
      : presale;

  // The fill, while its book is there: the last payout closes it.
  const book = await readFillBook(reader, mint, closedAt);
  const bookOrders = book
    ? await readFillOrders(reader, mint, closedAt, book.count)
    : null;
  if (book)
    report(
      dlmmFillChecks({
        presale,
        depositors: state.depositors,
        filledTotal: launchRecord.data.filledTotal,
        floorSqrtPrice: record?.floorSqrtPrice ?? null,
        book,
        orders: bookOrders?.orders ?? null,
        bookLamports: fillAfter[0]?.lamports ?? 0n,
        bookRent: await reader.minimumBalance(getFillBookSize()),
        unrevealedAllowed: now() >= closedAt + REVEAL_DEADLINE_SECONDS,
      })
    );
  else
    say(
      "  the fill's book is closed already: the token's payouts are done (its fill isn't read back)"
    );
  const pool = record ? await dlmmPoolAccountsOf(record) : a;
  const [
    poolAccount,
    floorTickArray,
    topTickArray,
    position,
    positionNftAccount,
    tokenVault,
    reserveX,
    payoutVault,
    ...helpers
  ] = await reader.getAccounts([
    pool.pool,
    pool.tickArrayLower,
    pool.tickArrayUpper,
    pool.position,
    pool.positionNftAccount,
    a.tokenVault,
    pool.reserveX,
    a.payoutVault,
    ...a.helpers,
  ]);
  const positionNftMint = await findDlmmPositionNftMintAddress(mint);
  report(
    dlmmLaunchChecks({
      mint,
      tokenState: statePda,
      positionNftMint,
      poolCreator: await findDlmmPoolCreatorAddress(),
      presale,
      buy,
      state: await readState(),
      launchRecord: launchRecord.data,
      record,
      derived: record
        ? await dlmmRecordAddressesOf(record, mint, statePda, positionNftMint)
        : null,
      settings,
      createdNow,
      pool: poolAccount,
      floorTickArray,
      topTickArray,
      position,
      positionNftAccount,
      tokenVault,
      reserveX,
      payoutVault,
      helpersLeft: helpers.some((found) => found !== null),
    })
  );
  // What the launch wrote of itself, read from the program's calls to
  // itself in what landed, never from the log.
  if (succeeded.length > 0) {
    const runs = succeeded.flatMap(
      ({ watch }) => dlmmRunsOf(watch.instructions, mint) ?? []
    );
    report(
      dlmmLaunchEventChecks({
        mint,
        presale,
        buy,
        createdNow,
        record,
        launchRecord: launchRecord.data,
        created: dlmmEventOf(runs, "create-pool"),
        launched: dlmmEventOf(runs, "launch"),
        swaps: succeeded.flatMap(({ watch }) =>
          dlmmSwapEventsOf(watch.instructions ?? [], pool.pool)
        ),
      })
    );
  }
  if (record && poolAccount) {
    const t = dlmmRangeTemplate(record.floorTick, record.tickSpacing);
    say(
      `  a token starts at ${formatSol(t.snappedStartingMarketCap)} SOL of market cap (floor tick ${t.floorTick}, top tick ${t.topTick}, tick spacing ${t.tickSpacing}, fee step ${t.feeSqrtPriceStepBps}); opening market cap ${formatSol(
        tokenMarketCapLamports(decodeDlmmPool(poolAccount.data).sqrtPrice)
      )} SOL; the depositors hold ${(bought * 10_000n) / TOTAL_SUPPLY} bps of the supply`
    );
  }
  // What it cost Bench's payer, to the lamport: only for what was sent now.
  if (sent.landed.length > 0) {
    const lamports = (accounts: readonly (ChainAccount | null)[], at: number) =>
      accounts[at]?.lamports ?? 0n;
    const kept = a.kept.length;
    const cost = dlmmLaunchCostChecks({
      payer: { before: lamports(before, 0), after: lamports(after, 0) },
      fees: sent.landed.reduce((sum, { fee }) => sum + fee, 0n),
      kept: a.kept.map((_, i) => ({
        before: lamports(before, 1 + i),
        after: lamports(after, 1 + i),
      })),
      reserveY: {
        before: lamports(before, 1 + kept),
        after: lamports(after, 1 + kept),
        wrappedAfter: tokenAmountOf(after[1 + kept]?.data) ?? 0n,
      },
      helpers: a.helpers.map((_, i) => ({
        before: lamports(before, 2 + kept + i),
        after: lamports(after, 2 + kept + i),
      })),
      fill: {
        book: {
          before: lamports(fillBefore, 0),
          after: lamports(fillAfter, 0),
        },
        orders: {
          before: lamports(fillBefore, 1),
          after: lamports(fillAfter, 1),
        },
        refunds: book?.refunds ?? 0n,
      },
    });
    report(cost.checks);
    say(
      `  the launch cost Bench's payer ${formatSol(cost.spent)} SOL, its transactions' fees included (the launcher sets ${formatSol(DLMM_LAUNCH_COST_LAMPORTS)} SOL aside for a launch's rent; this cluster's rent decides)`
    );
  }
  const afterLaunch = await balance(payer.address);
  const vaultAfterLaunch = tokenAmountOf(tokenVault?.data) ?? 0n;

  // 4. The payouts, by the launcher: batches of 8, each depositor's token
  //    account created in front. The launch record says how many tickets
  //    are left to pay.
  const unpaid =
    launchRecord.data.unpaidTickets === 0
      ? []
      : await listUnpaidTickets(rpcUrl, mint);
  if (unpaid.length === 0) say("payouts: nothing left to pay");
  // Only a run that pays every depositor can tell the rounding dust apart.
  const paysEveryone =
    unpaid.length > 0 && unpaid.length === launchRecord.data.unpaidTickets;
  // The depositors' wallets before: their refunds come back into them.
  const walletsBefore = new Map<Address, bigint>();
  for (const ticket of unpaid)
    walletsBefore.set(ticket.depositor, await balance(ticket.depositor));
  if (launchRecord.data.unpaidTickets > 0) {
    mark = sentByLauncher.length;
    const payout = await payOutToken({ owner: wallet, mint }, launcher);
    await sayLanded("payout", mark);
    say(
      `payouts: ${payout.status}${payout.status === "failed" ? ` (${payout.kind})` : ""}, ${payout.paid} ticket(s) paid`
    );
    check("the launcher paid every depositor", payout.status === "complete");
    if (payout.status !== "complete") return;
  }
  const afterPayouts = await balance(payer.address);
  await readBackPayouts({
    mint,
    a,
    presale,
    bought,
    unpaid,
    paysEveryone,
    vaultAfterLaunch,
    fill:
      book && bookOrders
        ? { orders: bookOrders.orders, totalWeight: book.totalWeight }
        : null,
    walletsBefore,
    fillAt,
  });

  say(
    `Bench's payer paid: pull key ${formatSol(atStart - afterKey)} SOL, close ${formatSol(
      afterKey - afterClose
    )}, launch ${formatSol(afterClose - afterLaunch)}, payouts ${formatSol(
      afterLaunch - afterPayouts
    )} (negative: rent came back); in all ${formatSol(atStart - afterPayouts)} SOL`
  );
}

// ---------------------------------------------------------------- an outsider's attempt on a token's pool

/** `instructions` in a version 1 transaction of `signer`'s, simulated with fixed limits and never sent: how the node says it would end, with its log. */
async function simulateAs(
  signer: TransactionSigner,
  instructions: readonly Instruction[]
): Promise<AttemptOutcome> {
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

/** What the node's log says of a refusal: its last lines that name an error, an address in use, or a payer short of lamports. */
function sayRefusal(outcome: AttemptOutcome) {
  for (const line of (outcome.logs ?? [])
    .filter((line) => /Error|already in use|insufficient lamports/.test(line))
    .slice(-2))
    say(`    ${line}`);
}

/**
 * `--outsider`: a generated member who isn't the owner tries to create the
 * pool of the owner's token through Bench's config, as a stranger would
 * (scripts/lib/dlmm-outside-pool.ts says why it matters). Every attempt is
 * one simulated transaction, signed by the outsider's own wallet: nothing
 * is sent, nothing has to exist beforehand, nothing is left behind.
 * - The token's pool doesn't exist yet (before its launch's first step):
 *   its address is free, and DLMM Pro refuses both ways the outsider can
 *   name the config's pool creator authority.
 * - The pool exists (after the first step, and after the launch): its
 *   address is in use, and the pool there is the one the token state
 *   created.
 * A token whose pool was created before Bench had its config keeps its
 * launch pool, at another address: only that pool's creator is checked.
 */
async function outsiderStep(step: Extract<Step, { kind: "outsider" }>) {
  const from = memberNamed(step.from);
  const owner = memberNamed(step.owner);
  say(
    `--- ${from.handle} as an outsider: the pool of ${owner.handle}'s token on DLMM Pro (simulated only, nothing is sent) ---`
  );
  if (from.id === owner.id)
    return check(
      "the outsider isn't the token's owner",
      false,
      "name another generated member"
    );
  const token = await tokenOf(owner);
  if (!token) return check(`${owner.handle} has a token`, false);
  const wallet = await memberWallet(from.id);
  if (!wallet) return check(`${from.handle} has a wallet`, false);
  const signer = await fakeTurnkeyWalletSigner(from.xUserId);
  if (signer.address !== wallet)
    return check(
      `${from.handle}'s wallet is the one this script signs with`,
      false
    );
  const { state, statePda } = token;
  const mint = state.mint;
  const reader = createAccountReader(rpcUrl);
  const record = await readDlmmPoolRecord(reader, mint);
  // The config the token's pool is created through: the record's where the
  // pool exists, the settings' where it doesn't yet.
  const config =
    record && record.config !== NO_CONFIG
      ? record.config
      : record
        ? null
        : dlmmConfigOf(await readDlmmSettings());
  say(
    `TT ${state.number} (mint ${mint}): ${PHASES[effectivePhase(state, now())]}, ${
      record ? "its pool exists" : "no pool yet"
    }; the outsider's wallet ${wallet} holds ${formatSol(await balance(wallet))} SOL`
  );
  if (record && !config) {
    say(
      "  its pool was created before Bench had its config: a launch pool, at an address the config doesn't give"
    );
    return report(
      outsidePoolCreatorChecks({
        pool: await reader.getAccount(record.pool),
        tokenState: statePda,
      })
    );
  }
  if (!config)
    return check(
      "Bench's DLMM Pro settings name the config the token's pool is created through",
      false,
      "the admin sets it first (scripts/set-dlmm-config.ts)"
    );
  const { pool, oracle, reserveX, reserveY } = await findOutsidePoolAddresses({
    mint,
    config,
  });
  // Where an attempt that was sent would have created an account.
  const watched = [pool, oracle, reserveX, reserveY];
  const before = await reader.getAccounts(watched);

  if (record) {
    // An account can't be created where the pool lives, which DLMM Pro
    // asks for before it looks at who signed.
    const { instructions, attemptAt } = await getOutsidePoolAttempt({
      mint,
      config,
      outsider: signer,
      authority: "own-signature",
    });
    const outcome = await simulateAs(signer, instructions);
    report(outsidePoolInUseChecks({ pool, attemptAt, outcome }));
    sayRefusal(outcome);
    report(outsidePoolCreatorChecks({ pool: before[0], tokenState: statePda }));
  } else {
    if (state.phase === SalePhase.Live)
      return check(
        "the token hasn't launched yet, or launched on DLMM Pro",
        false,
        "it is a retired token (app/lib/amm/venue.ts): no launch of Bench's needs a pool address"
      );
    const free = outsidePoolFreeChecks({ pool: before[0] });
    report(free);
    if (free.some(({ ok }) => !ok)) return;
    for (const attempt of OUTSIDE_POOL_CASES) {
      const { instructions, attemptAt } = await getOutsidePoolAttempt({
        mint,
        config,
        outsider: signer,
        authority: attempt.authority,
      });
      const outcome = await simulateAs(signer, instructions);
      report(outsidePoolRefusalChecks({ attempt, attemptAt, outcome }));
      sayRefusal(outcome);
    }
  }
  check(
    "nothing was sent: no account was created at the pool's address or at its oracle's and reserves'",
    sameAccountsExist(before, await reader.getAccounts(watched))
  );
}

// ---------------------------------------------------------------- the run

try {
  if (steps.length === 0) await survey();
  for (const step of steps) {
    if (step.kind === "deposit" || step.kind === "withdraw")
      await trustedSaleStep(step);
    else if (step.kind === "expect-refusal")
      await expectRefusal(memberNamed(step.owner));
    else if (step.kind === "expect-reopened")
      await expectReopened(memberNamed(step.owner));
    else if (step.kind === "close") await closeSale(memberNamed(step.owner));
    else if (step.kind === "outsider") await outsiderStep(step);
    else await launchSale(memberNamed(step.owner));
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
