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
 *   npm run close-and-launch:devnet -- --deposit <from>:<owner>:<SOL>
 *       <from> deposits into <owner>'s trusted sale, through Bench's prepare
 *       and relay code (to shape a sale before closing it).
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
 *       it goes on from there and reads everything back. On the AMM new
 *       launches go to: while that is DLMM Pro, the launcher's DLMM Pro
 *       launch (both steps in one transaction where they fit, else one
 *       after the other; the second alone where the token's pool exists
 *       already), and the script says which it took and how many of a
 *       transaction's 64 calls each step made. Its read-back is then DLMM
 *       Pro's (scripts/lib/dlmm-devnet-launch.ts): the pool, its range and
 *       the position against the template in Bench's DLMM Pro settings and
 *       in the token's DLMM Pro record; the pool the launch pool of the
 *       token and wrapped SOL, created by the token state, with no partner
 *       and closed to everyone but the token state; Bench's vault holding
 *       the whole supply again once the first step had shown DLMM Pro one
 *       base unit of it, and the accounts that step used gone; the tokens
 *       the trusted sale bought; the launch's own events (from the
 *       program's calls to itself) and DLMM Pro's event of the trusted
 *       sale's buy, with Meteora's fifth of its fee; and what Bench's payer
 *       paid for it, to the lamport. Nothing is sent, the close included,
 *       unless the DLMM Pro settings are ready for today's M0.
 *   npm run close-and-launch:devnet -- --outsider <from>:<owner>
 *       nobody else can create a token's pool on DLMM Pro: <from>, any
 *       generated member but the owner, tries to create the launch pool of
 *       <owner>'s token with DLMM Pro's own instruction, as a stranger
 *       would (scripts/lib/dlmm-outside-pool.ts). Simulated only: nothing
 *       is sent, nothing has to exist beforehand and nothing is left
 *       behind, because each simulated transaction first creates <from>'s
 *       own token account for the mint, which stays empty, and wraps a few
 *       lamports. While the token's pool doesn't exist, DLMM Pro must
 *       refuse each of the three things <from> can show in the token's
 *       place: their own empty token account (InvalidTokenOwnerProof,
 *       6007), Bench's vault (2015) and their wrapped SOL (2014). Once the
 *       pool exists, the address must be in use, and the pool the token
 *       state's. An attempt that would have landed is a failure in
 *       capitals: a stranger could take the token's one pool address, and
 *       the token could never launch on DLMM Pro. The moment that matters
 *       is a closed sale before its launch, so put it between `--close`
 *       and `--launch`, and once more after `--launch`:
 *         --close dn5 --outsider dn7:dn5 --launch dn5 --outsider dn7:dn5
 *       <from>'s wallet must hold the rent of what such a transaction
 *       creates before DLMM Pro looks at what it is shown, the pool's four
 *       accounts and <from>'s two (0.0116 SOL at 5,080 lamports a byte).
 *       None of it is spent.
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
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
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
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
  type Global,
} from "../app/generated/bench";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "../app/lib/chain/transactions";
import {
  closeTrustedSale,
  CloseSaleRequestError,
  type FetchLike,
} from "../app/lib/close-sale/client";
import { decodeDammPool, decodeDammPosition } from "../app/lib/damm-pool";
import { decodeDlmmPool } from "../app/lib/dlmm/accounts";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
  findDlmmPositionNftMintAddress,
} from "../app/lib/dlmm/bench-addresses";
import { dlmmSettingsReadiness } from "../app/lib/dlmm/bench-settings";
import { dlmmRangeTemplate } from "../app/lib/dlmm/launch-template";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  WSOL_MINT_ADDRESS,
  type LaunchAddresses,
} from "../app/lib/launch-addresses";
import {
  DAMM_MAX_SQRT_PRICE,
  FEE_CLIFF_NUMERATOR,
  launchTemplate,
  openingSqrtPrice,
  presaleFee,
  presaleTokens,
  solToLamports,
  TOTAL_SUPPLY,
  type LaunchTemplate,
} from "../app/lib/launch-template";
import { tokenMarketCapLamports } from "../app/lib/market/numbers";
import {
  approvalExpiry,
  pullKeyChallenge,
  sameKey,
} from "../app/lib/pull-keys/encoding";
import { createSoftwarePasskeyFromSeed } from "../app/lib/pull-keys/software-passkey.dev";
import { createPullChainReader, readChainTime } from "../app/lib/pull/chain";
import { buildRegisterPullKeyTransaction } from "../app/lib/pull-keys/transactions";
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
import { serverEnv } from "../app/lib/server/env";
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
  type LauncherDependencies,
} from "../app/lib/server/launcher";
import { createLauncherDependencies } from "../app/lib/server/launcher-runtime";
import { relayPullKeyTransaction } from "../app/lib/server/pull-key-relay";
import { createRelayRpc } from "../app/lib/server/relay-rpc";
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
  outsidePoolVaultChecks,
  sameAccountsExist,
  type AttemptOutcome,
} from "./lib/dlmm-outside-pool";
import {
  generatedConnections,
  generatedMembers,
  generatedMembersOnlyRefusal,
  signAsMember,
  type GeneratedMember,
} from "./lib/generated-members";

const TAG = "close-and-launch:devnet";
const LAMPORTS_PER_SOL = 1_000_000_000n;
const USAGE =
  "usage: npm run close-and-launch:devnet -- [--deposit <from>:<owner>:<SOL>] [--withdraw <from>:<owner>] [--expect-refusal <owner>] [--expect-reopened <owner>] [--close <owner>] [--launch <owner>] [--outsider <from>:<owner>] …";

/**
 * For the simulated close of `--expect-refusal`: `close_sale` used 9,006
 * compute units in the program's tests; the program itself is what the
 * transaction loads (0.65 MB).
 */
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const CLOSE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;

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
  | { kind: "deposit"; from: string; owner: string; lamports: bigint }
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
      const [from, owner, sol, ...rest] = value.split(":");
      if (!from || !owner || !sol || rest.length > 0)
        refuse(`--deposit takes <from>:<owner>:<SOL>; ${USAGE}`);
      let lamports: bigint;
      try {
        lamports = solToLamports(sol);
      } catch {
        refuse(`--deposit: ${sol} isn't an amount of SOL`);
      }
      steps.push({ kind: "deposit", from, owner, lamports });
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

/** The template the global settings hold, or null while it isn't set. */
function templateOf(global: Global): LaunchTemplate | null {
  if (global.startingMarketCap === 0n) return null;
  return launchTemplate(global.startingMarketCap);
}

/** Where new launches go, as `set_launch_amm` last set it (DAMM v2 until then). */
function launchAmmName(launchAmm: number): string {
  if (launchAmm === AMM_DAMM_V2) return "DAMM v2";
  if (launchAmm === AMM_DLMM_PRO) return "DLMM Pro";
  return `an AMM this app doesn't know (${launchAmm})`;
}

/** Bench's DLMM Pro settings (`["dlmm_settings"]`), or null until the admin set some. */
async function readDlmmSettings(): Promise<DlmmSettings | null> {
  const [address] = await findDlmmSettingsPda();
  const found = await fetchMaybeDlmmSettings(rpc, address, confirmed);
  return found.exists ? found.data : null;
}

/**
 * The DLMM Pro settings in one line, with whether a DLMM Pro launch could
 * run on them today. They are the template alone: a token's pool is a
 * launch pool, which DLMM Pro creates without a config.
 */
function dlmmSettingsLine(settings: DlmmSettings | null, global: Global) {
  if (!settings) return "DLMM Pro settings: none";
  return `DLMM Pro settings (${dlmmSettingsReadiness(settings, global.startingMarketCap)}): template ${
    settings.startingMarketCap === 0n
      ? "not set"
      : `for M0 ${formatSol(settings.startingMarketCap)} SOL, tick spacing ${settings.tickSpacing}, floor tick ${settings.floorTick}, a pull's order ${formatSol(settings.orderLamports)} SOL`
  }`;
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
  const template = templateOf(global);
  say(
    `launches ${global.launchesOpen ? "open" : "NOT open"}; template ${
      template
        ? `M0 ${formatSol(global.startingMarketCap)} SOL${global.templateFrozen ? " (frozen)" : ""}`
        : "not set"
    }; DAMM v2 config ${global.dammConfig}`
  );
  say(`new launches go to ${launchAmmName(global.launchAmm)}`);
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
      ? `${from.handle} → sale of ${owner.handle}: deposit ${formatSol(step.lamports)} SOL`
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
        ? { action: "deposit", mint, lamports: step.lamports }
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
 * registered through Bench's own builder and relay if they have none.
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
  const expiresAt = approvalExpiry(
    await readChainTime(createPullChainReader(rpcUrl))
  );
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
    const unsigned = await buildRegisterPullKeyTransaction(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        benchPayer: payer.address,
        owner: wallet,
        lifetime: (await rpc.getLatestBlockhash(confirmed).send()).value,
        estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
      },
      { key: passkey.publicKey, proof }
    );
    const { signature } = await relayPullKeyTransaction(
      { memberId: owner.id, transaction: await signAsMember(owner, unsigned) },
      {
        memberWallet: (memberId) => memberWallet(memberId),
        benchPayer: payer,
        rpc: createRelayRpc(rpcUrl),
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
  if (!global.launchesOpen || !templateOf(global))
    return check(
      "launches are open and the template is set",
      false,
      "run the admin scripts first (set-damm-config, set-template, open-launches)"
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
  const { wallet, statePda } = token;
  const mint = token.state.mint;
  const global = await readGlobal();
  // The launcher launches on the AMM new launches go to; on DLMM Pro the
  // read-back is DLMM Pro's.
  if (global.launchAmm === AMM_DLMM_PRO)
    return await launchSaleOnDlmm(owner, token, global);
  const template = templateOf(global);
  if (!global.launchesOpen || !template)
    return check(
      "launches are open and the template is set",
      false,
      "run the admin scripts first (set-damm-config, set-template, open-launches)"
    );
  const a = await findLaunchAddresses({ mint, dammConfig: global.dammConfig });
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

  // 3. The launch, by the launcher: one instruction sent by Bench's payer
  //    alone, then the launcher's own read-back against the template.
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
  const afterLaunch = await balance(payer.address);
  const record = await fetchMaybeLaunchRecord(rpc, a.launchRecord, confirmed);
  if (!record.exists) return check("the launch record exists", false);
  const bought = record.data.tokensBought;
  // Read the pool before anything else: once it trades, its price moves.
  await readBackLaunch({ owner: statePda, mint, a, template, presale, bought });
  const vaultAfterLaunch = (await tokenAccount(a.tokenVault))?.amount ?? 0n;

  // 4. The payouts, by the launcher: batches of 8, each depositor's token
  //    account created in front. The launch record says how many tickets
  //    are left to pay.
  const unpaid =
    record.data.unpaidTickets === 0
      ? []
      : await listUnpaidTickets(rpcUrl, mint);
  if (unpaid.length === 0) say("payouts: nothing left to pay");
  // Only a run that pays every depositor can tell the rounding dust apart.
  const paysEveryone =
    unpaid.length > 0 && unpaid.length === record.data.unpaidTickets;
  if (record.data.unpaidTickets > 0) {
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
  });

  say(
    `Bench's payer paid: pull key ${formatSol(atStart - afterKey)} SOL, close ${formatSol(
      afterKey - afterClose
    )}, launch ${formatSol(afterClose - afterLaunch)}, payouts ${formatSol(
      afterLaunch - afterPayouts
    )} (negative: rent came back); in all ${formatSol(atStart - afterPayouts)} SOL`
  );
}

async function associatedAccount(owner: Address, mint: Address) {
  const [address] = await findAssociatedTokenPda({
    owner,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return address;
}

/** The pool, the position and the vaults right after the launch, against the template. */
async function readBackLaunch(input: {
  owner: Address;
  mint: Address;
  a: LaunchAddresses;
  template: LaunchTemplate;
  presale: bigint;
  bought: bigint;
}) {
  const { owner: tokenState, mint, a, template, presale, bought } = input;
  const state = await tokenStateAt(tokenState);
  check("the token is live", state?.phase === SalePhase.Live);
  check("the frozen amount is unchanged", state?.presaleTotal === presale);

  const expected = presaleTokens(template, presale);
  const off = bought > expected ? bought - expected : expected - bought;
  check(
    "the presale bought the curve's tokens",
    off <= 2n,
    `${bought} bought, ${expected} expected`
  );

  const poolAccount = await account(a.pool);
  if (!poolAccount || poolAccount.owner !== DAMM_V2_PROGRAM_ADDRESS)
    return check("the pool exists at its address", false);
  const pool = decodeDammPool(poolAccount.data);
  check(
    "the pool pairs the token with wrapped SOL",
    pool.tokenAMint === mint && pool.tokenBMint === WSOL_MINT_ADDRESS
  );
  check(
    "the pool's vaults are the derived ones",
    pool.tokenAVault === a.dammTokenAVault &&
      pool.tokenBVault === a.dammTokenBVault
  );
  check(
    "the range runs from the template's price to DAMM v2's maximum",
    pool.sqrtMinPrice === template.sqrtMinPrice &&
      pool.sqrtMaxPrice === DAMM_MAX_SQRT_PRICE
  );
  check(
    "the pool holds the template's liquidity",
    pool.liquidity === template.launchLiquidity
  );
  check(
    "the anchor is locked for good",
    pool.permanentLockLiquidity === template.anchorLiquidity
  );
  check(
    "the fee schedule is the template's",
    pool.fee.cliffFeeNumerator === FEE_CLIFF_NUMERATOR &&
      pool.fee.baseFeeMode === 3 &&
      pool.fee.numberOfPeriod === 19 &&
      pool.fee.sqrtPriceStepBps === template.feeSqrtPriceStepBps &&
      pool.fee.schedulerExpirationDuration === 0xffff_ffff &&
      pool.fee.reductionFactor === 600_000n &&
      pool.initSqrtPrice === template.sqrtMinPrice,
    `step ${pool.fee.sqrtPriceStepBps}, Meteora ${pool.protocolFeePercent}%, referral ${pool.referralFeePercent}% of that`
  );
  check(
    "fees are in SOL only and trading is open",
    pool.collectFeeMode === 1 &&
      pool.activationType === 1 &&
      pool.poolStatus === 0
  );
  check("the token state created the pool", pool.creator === tokenState);
  const opening = openingSqrtPrice(template, presale);
  check(
    "the opening price is the presale's",
    pool.sqrtPrice === opening,
    pool.sqrtPrice === opening
      ? `sqrt price ${opening}`
      : `sqrt price ${pool.sqrtPrice}, expected ${opening}: someone may have traded already`
  );

  const positionAccount = await account(a.position);
  if (!positionAccount || positionAccount.owner !== DAMM_V2_PROGRAM_ADDRESS)
    return check("the position exists at its address", false);
  const position = decodeDammPosition(positionAccount.data);
  check(
    "the position is this pool's, under the derived NFT mint",
    position.pool === a.pool && position.nftMint === a.positionNftMint
  );
  check(
    "the position holds all the liquidity, its anchor locked",
    position.permanentLockedLiquidity === template.anchorLiquidity &&
      position.unlockedLiquidity ===
        template.launchLiquidity - template.anchorLiquidity &&
      position.vestedLiquidity === 0n
  );
  const nft = await tokenAccount(a.positionNftAccount);
  check(
    "the position's NFT belongs to the token state",
    nft?.owner === tokenState && nft.amount === 1n
  );

  const solVault = await tokenAccount(a.dammTokenBVault);
  check(
    "the pool got the whole presale",
    solVault?.amount === presale,
    `${formatSol(solVault?.amount ?? 0n)} SOL`
  );
  const left = (await tokenAccount(a.tokenVault))?.amount ?? 0n;
  const inPool = (await tokenAccount(a.dammTokenAVault))?.amount;
  check(
    "the supply is in the pool",
    inPool !== undefined && left <= 1_000n,
    `${left} base units left in the token vault`
  );
  check(
    "the launch's helper accounts are gone",
    (await account(a.launchPayer)) === null &&
      (await account(a.launchWsol)) === null
  );
  // (M0 + S)^2 / M0, with S the presale after the pool's fee.
  const net = presale - presaleFee(presale);
  const m0 = template.startingMarketCap;
  say(
    `  opening market cap ${formatSol(((m0 + net) * (m0 + net)) / m0)} SOL; the depositors hold ${
      (bought * 10_000n) / TOTAL_SUPPLY
    } bps of the supply`
  );
}

/** Every depositor's tokens, the closed tickets and the payout vault, after the payouts (Bench's own accounts of the token: the same on either AMM). */
async function readBackPayouts(input: {
  mint: Address;
  a: Pick<LaunchAddresses, "launchRecord" | "payoutVault" | "tokenVault">;
  presale: bigint;
  bought: bigint;
  unpaid: readonly UnpaidTicket[];
  paysEveryone: boolean;
  vaultAfterLaunch: bigint;
}) {
  const { mint, a, presale, bought, unpaid, paysEveryone, vaultAfterLaunch } =
    input;
  let paid = 0n;
  let wrong = 0;
  for (const ticket of unpaid) {
    const share = (ticket.amount * bought) / presale;
    paid += share;
    const held = await tokenAccount(
      await associatedAccount(ticket.depositor, mint)
    );
    const closed = (await account(ticket.address)) === null;
    if (held?.amount !== share || held.owner !== ticket.depositor || !closed)
      wrong += 1;
  }
  check(
    `each of the ${unpaid.length} depositor(s) holds their floored share and their ticket is closed`,
    wrong === 0,
    wrong === 0 ? `${paid} base units paid` : `${wrong} wrong`
  );
  const record = await fetchMaybeLaunchRecord(rpc, a.launchRecord, confirmed);
  const left = record.exists ? record.data.unpaidTickets : -1;
  check("no ticket is left unpaid", left === 0, `${left} left`);
  if (left !== 0) return;
  check("the payout vault is closed", (await account(a.payoutVault)) === null);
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
 * settings make them otherwise; and, for what the launch costs, the
 * accounts it leaves, the pool's SOL reserve, and its three helpers
 * (`launch_payer`, and the two that hold what the first step shows DLMM
 * Pro), which exist only inside the launch.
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
    helpers: [a.launchPayer, a.launchTokens, a.launchWsol],
  };
}

/**
 * `--launch` while new launches go to DLMM Pro: the pull key and the close
 * as on DAMM v2, the launcher's DLMM Pro launch, the script's own
 * read-back of it, then the payouts. Before anything is sent, the close
 * included: launches open, and Bench's DLMM Pro settings ready for today's
 * starting market cap, unless the token's pool exists already (its second
 * step takes everything from the token's record).
 */
async function launchSaleOnDlmm(
  owner: GeneratedMember,
  token: NonNullable<Awaited<ReturnType<typeof tokenOf>>>,
  global: Global
) {
  const { wallet, statePda } = token;
  const mint = token.state.mint;
  const reader = createAccountReader(rpcUrl);
  say("new launches go to DLMM Pro");
  if (!global.launchesOpen || global.startingMarketCap === 0n)
    return check(
      "launches are open and the template is set",
      false,
      "run the admin scripts first (set-damm-config, set-template, open-launches)"
    );
  const settings = await readDlmmSettings();
  if (await readDlmmPoolRecord(reader, mint))
    say(
      "the token's pool was created earlier (its DLMM Pro record exists): the second step goes alone, on the template the pool was created with"
    );
  else {
    const ready = dlmmSettingsChecks(settings, global.startingMarketCap);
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

  // 2. The close, as on DAMM v2.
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
  // The pool exists and the launch hasn't run: the chain shows what the
  // first step left. An address that only holds lamports someone sent there
  // is no token account.
  if (createdEarlier && state.phase !== SalePhase.Live)
    report(
      dlmmBetweenStepsChecks({
        vaultTokens: vaultBefore,
        shownLeft: [a.launchTokens, a.launchWsol].some(
          (address) =>
            before[costed.indexOf(address)]?.owner === TOKEN_PROGRAM_ADDRESS
        ),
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
      presale,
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
    });
    report(cost.checks);
    say(
      `  the launch cost Bench's payer ${formatSol(cost.spent)} SOL, its transactions' fees included (the launcher sets ${formatSol(DLMM_LAUNCH_COST_LAMPORTS)} SOL aside for a launch's rent; this cluster's rent decides)`
    );
  }
  const afterLaunch = await balance(payer.address);
  const vaultAfterLaunch = tokenAmountOf(tokenVault?.data) ?? 0n;

  // 4. The payouts, by the launcher, as on DAMM v2.
  const unpaid =
    launchRecord.data.unpaidTickets === 0
      ? []
      : await listUnpaidTickets(rpcUrl, mint);
  if (unpaid.length === 0) say("payouts: nothing left to pay");
  // Only a run that pays every depositor can tell the rounding dust apart.
  const paysEveryone =
    unpaid.length > 0 && unpaid.length === launchRecord.data.unpaidTickets;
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
        loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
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
 * launch pool of the owner's token, as a stranger would
 * (scripts/lib/dlmm-outside-pool.ts says why it matters). Every attempt is
 * one simulated transaction, signed by the outsider's own wallet, that
 * first creates their two token accounts and wraps a few lamports: nothing
 * is sent, nothing has to exist beforehand, nothing is left behind.
 * - The token's pool doesn't exist yet (before its launch's first step):
 *   Bench's vault holds the whole supply, and DLMM Pro refuses each of the
 *   three things the outsider can show in the token's place.
 * - The pool exists (after the first step, and after the launch, when the
 *   outsider may hold tokens): its address is in use, and the pool there is
 *   the one the token state created.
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
  const { pool, tokens, wsol, vault } = await findOutsidePoolAddresses({
    mint,
    outsider: wallet,
  });
  // Where an attempt that was sent would have created an account.
  const watched = [pool, tokens, wsol];
  const before = await reader.getAccounts(watched);
  const record = await readDlmmPoolRecord(reader, mint);
  say(
    `TT ${state.number} (mint ${mint}): ${PHASES[effectivePhase(state, now())]}, ${
      record ? "its pool exists" : "no pool yet"
    }; the outsider's wallet ${wallet} holds ${formatSol(await balance(wallet))} SOL`
  );

  if (record) {
    // Whatever the outsider shows and holds, an account can't be created
    // where the pool lives.
    const { instructions, attemptAt } = await getOutsidePoolAttempt({
      mint,
      outsider: signer,
      proof: "own-account",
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
        "it launched on DAMM v2: its holders can create its DLMM Pro launch pool, and no launch of Bench's needs that address"
      );
    const free = outsidePoolFreeChecks({ pool: before[0] });
    report(free);
    if (free.some(({ ok }) => !ok)) return;
    report(
      outsidePoolVaultChecks({
        vaultTokens: tokenAmountOf((await reader.getAccount(vault))?.data),
      })
    );
    for (const attempt of OUTSIDE_POOL_CASES) {
      const { instructions, attemptAt } = await getOutsidePoolAttempt({
        mint,
        outsider: signer,
        proof: attempt.proof,
      });
      const outcome = await simulateAs(signer, instructions);
      report(outsidePoolRefusalChecks({ attempt, attemptAt, outcome }));
      sayRefusal(outcome);
    }
  }
  check(
    "nothing was sent: no account was created at the pool's address or for the outsider's two token accounts",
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
