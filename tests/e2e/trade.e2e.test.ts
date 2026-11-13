/**
 * Trades end to end on a surfnet (build step 9), against the real Meteora
 * DAMM v2 program. Every trade is made the way a member's browser makes it:
 * quoted from the pool account read just before (app/lib/trade/quote.ts),
 * built with that quote's minimum (app/lib/trade/instructions.ts), signed by
 * the trader alone, who pays the fee, and sent as a version 1 transaction
 * whose two resource limits a simulation measured. No Bench server and no
 * Bench program is in a trade's path. Bench's backend only brings the tokens
 * to life here: two owners' tokens are opened, deposited into, closed,
 * launched and paid out, as in the pull's test.
 *
 * - Buys and sells from 0.001 SOL to 100 SOL fill exactly as quoted: what
 *   the trader received, the fee and the price afterwards. A first buy
 *   creates both of the trader's accounts; a buy that crosses a fee step
 *   pays the fee of the price it started at.
 * - After each trade the wallet's SOL is what it was, less what was paid (or
 *   plus what was received), less the network fee, less the token account's
 *   rent the first time. No wrapped-SOL account is left.
 * - A sale of everything closes the token account: its rent is back.
 * - A trade whose price moved against it by just under 2.5% since the quote
 *   still fills. One whose price moved by just over is refused by the
 *   program, and costs the fee and nothing else.
 * - A sale that brings nothing has no quote and isn't built: the program
 *   would fill it, and takes the tokens for nothing when it is sent without
 *   a minimum.
 * - A wallet holding exactly what `tradeCosts` says can trade, and with one
 *   lamport less it can't. Wrapped SOL the member already held is unwrapped
 *   by the trade. What `tradeCosts` leaves out, the wallet's own rent
 *   minimum, stops a trade before any program runs.
 * - A trade that names a referral account which doesn't exist fails. Once
 *   the account exists it receives a fifth of Meteora's fifth of each fee,
 *   and changes nothing for the trader. A trade that names none still fills.
 * - The token's own owner can trade like anyone: the program doesn't know
 *   them from a holder. That they don't is the page's rule.
 * - After a pull the pool is at its minimum price, where the program takes
 *   no sale and `maxSellTokens` says 0; after the next buy it takes exactly
 *   what `maxSellTokens` says, and not one base unit more.
 * - One trade goes all the way through the page's own code
 *   (app/lib/trade/client.ts: the chain check, the checks of the screen,
 *   the simulation, the limits, the send and the following), with someone
 *   else's buy landing while the wallet signs. It fills as the pool quoted
 *   when it ran: the limits a trade is sent with are what its simulation
 *   used plus headroom, since the same swap uses more compute units once
 *   the pool has moved.
 *
 * Runs against the surfnet in TRADE_E2E_RPC and skips without it. It uses
 * Surfpool's cheatcodes, so a surfnet only, never devnet itself: on a fresh
 * one, set TRADE_E2E_PROGRAM_SO to the built program, which the test loads
 * with Metaplex's and Meteora's mainnet programs and Bench's devnet DAMM v2
 * config from the fixtures; a surfnet that has them already works too (after
 * the other e2e tests in the same run, as CI runs them). The global settings
 * are created if missing; if they exist, the test makes its own key their
 * admin, then sets its own bench_payer, approval key and treasury. It never
 * moves the surfnet's clock.
 *
 *   TRADE_E2E_RPC=http://127.0.0.1:8899 \
 *   TRADE_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import { getCreateAssociatedTokenIdempotentInstructionAsync } from "@solana-program/token";
import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  decompileTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase58Encoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getBooleanDecoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getStructDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  getU128Decoder,
  getU64Decoder,
  getU8Decoder,
  lamports,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type Transaction,
  createSignerFromKeyPair,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  fetchMaybeLaunchRecord,
  fetchMaybeTokenState,
  findGlobalPda,
  findTokenStatePda,
  getInitializeGlobalInstructionAsync,
  getOpenLaunchesInstructionAsync,
  getSetApprovalSignerInstruction,
  getAcceptBenchPayerInstruction,
  getSetBenchPayerInstruction,
  getSetDammConfigInstructionAsync,
  getSetTemplateInstructionAsync,
  getSetTreasuryInstructionAsync,
  SalePhase,
} from "@/app/generated/bench";
import { decodeDammPool, type DammPool } from "@/app/lib/damm-pool";
import {
  findLaunchAddresses,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "@/app/lib/launch-addresses";
import { launchTemplate } from "@/app/lib/launch-template";
import { approvalExpiry, pullKeyChallenge } from "@/app/lib/pull-keys/encoding";
import {
  createSoftwarePasskey,
  type SoftwarePasskey,
} from "@/app/lib/pull-keys/software-passkey.dev";
import {
  buildRegisterPullKeyTransaction,
  computeUnitBudget,
  loadedDataBudget,
  TransactionSimulationError,
} from "@/app/lib/pull-keys/transactions";
import { createPullChainReader, loadPullInput } from "@/app/lib/pull/chain";
import {
  pullLiquidity,
  type FetchLike,
  type PullPageConfig,
} from "@/app/lib/pull/client";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import {
  createSenderRpc,
  sendBenchTransaction,
} from "@/app/lib/server/bench-sender";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeTurnkeyWalletSigner,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "@/app/lib/server/fake-turnkey.dev";
import { buildCloseSaleInstruction } from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  type LauncherDependencies,
  type TokenRef,
} from "@/app/lib/server/launcher";
import { createLauncherDependencies } from "@/app/lib/server/launcher-runtime";
import { createFakePermanentStorage } from "@/app/lib/server/permanent-storage-fake.dev";
import { handlePullRelay } from "@/app/lib/server/pull-handler";
import { relayPullKeyTransaction } from "@/app/lib/server/pull-key-relay";
import {
  createPullRpc,
  createPullSubmitter,
} from "@/app/lib/server/pull-runtime";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import {
  createAccountReader,
  TOKEN_METADATA_PROGRAM_ADDRESS,
} from "@/app/lib/server/token-chain";
import { FAKE_STORAGE_IMAGE } from "@/app/lib/server/token-metadata";
import {
  openToken,
  type OpeningDependencies,
  type OpeningMember,
} from "@/app/lib/server/token-opening";
import type { DepositRequester } from "@/app/lib/server/trusted-sale-access";
import {
  prepareTrustedSaleTransaction,
  relayTrustedSaleTransaction,
  type TrustedSaleDependencies,
} from "@/app/lib/server/trusted-sale-relay";
import { checkWalletWithTurnkey } from "@/app/lib/server/turnkey-wallet";
import { createTradeChainReader } from "@/app/lib/trade/chain";
import { makeTrade } from "@/app/lib/trade/client";
import {
  findPoolAccounts,
  findTraderAccounts,
  getTradeInstructions,
  getTransferInstruction,
  TRADE_FEE_LAMPORTS,
  tradeCosts,
  type PoolRef,
  type TradeInput,
} from "@/app/lib/trade/instructions";
import {
  feeNumerator,
  maxSellTokens,
  minimumOut,
  quoteBuy,
  quoteSell,
  type TradeQuote,
} from "@/app/lib/trade/quote";
import {
  findReferralAccount,
  isReferralAccount,
} from "@/app/lib/trade/referral";
import { createTradeNetwork } from "@/app/lib/trade/send";
import {
  getFundTraderInstructions,
  getSwapInstruction,
} from "../../scripts/lib/damm-trades";
import {
  BENCH_DEVNET_DAMM_CONFIG,
  writeAccount,
  writeDammFixtures,
  writeProgram,
} from "../../scripts/lib/surfnet";

const RPC = process.env.TRADE_E2E_RPC;
const PROGRAM_SO = process.env.TRADE_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.TRADE_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";
/** The origin the test's global settings name on a fresh surfnet (as the other e2e tests). */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 240_000;
const SOL = 1_000_000_000n;
/** The template every token launches with: a starting market cap of 50 SOL. */
const TEMPLATE = launchTemplate(50n * SOL);
/** The deposit into each owner's trusted sale: what the launch buys with. */
const DEPOSIT = 10_000_000n;
/** What the trades are sized by, smallest first: 0.001 SOL to 100 SOL. */
const SIZES = [SOL / 1_000n, SOL / 100n, SOL / 10n, SOL, 10n * SOL, 100n * SOL];
/** A token account's size: what its rent is asked for. */
const TOKEN_ACCOUNT_SIZE = 165n;
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;
/**
 * The limits of a trade that is sent although its simulation fails, to see
 * what the chain does with it: a browser wouldn't send it.
 */
const UNMEASURED_LIMITS = {
  computeUnitLimit: 400_000,
  loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
};

/** DAMM v2's errors a trade can end with (anchor/idls/cp_amm.json). */
const EXCEEDED_SLIPPAGE = { name: "ExceededSlippage", code: 6002 };
const PRICE_RANGE_VIOLATION = { name: "PriceRangeViolation", code: 6015 };
/** Anchor's own error, which DAMM v2 gives for a referral account that isn't there. */
const ACCOUNT_NOT_INITIALIZED = { name: "AccountNotInitialized", code: 3012 };

/** Anchor's tag of an event sent as an instruction, and `EvtSwap2`'s discriminator (anchor/idls/cp_amm.json). */
const EVENT_TAG = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];
const SWAP_EVENT = [189, 66, 51, 168, 38, 80, 117, 153];
/** `EvtSwap2`'s trade directions: the token for SOL, SOL for the token. */
const TOKEN_FOR_SOL = 0;
const SOL_FOR_TOKEN = 1;
/** `swap2`'s mode of a trade made on Bench. */
const EXACT_IN = 0;

/** `EvtSwap2` as DAMM v2 writes it: the swap's parameters and its result, field after field. */
const swapEventDecoder = getStructDecoder([
  ["pool", getAddressDecoder()],
  ["tradeDirection", getU8Decoder()],
  ["collectFeeMode", getU8Decoder()],
  ["hasReferral", getBooleanDecoder()],
  // SwapParameters2
  ["amount0", getU64Decoder()],
  ["amount1", getU64Decoder()],
  ["swapMode", getU8Decoder()],
  // SwapResult2
  ["includedFeeInputAmount", getU64Decoder()],
  ["excludedFeeInputAmount", getU64Decoder()],
  ["amountLeft", getU64Decoder()],
  ["outputAmount", getU64Decoder()],
  ["nextSqrtPrice", getU128Decoder()],
  ["claimingFee", getU64Decoder()],
  ["protocolFee", getU64Decoder()],
  ["compoundingFee", getU64Decoder()],
  ["referralFee", getU64Decoder()],
]);
type SwapEvent = ReturnType<typeof swapEventDecoder.decode>;

/** A trade as a test asks for it: everything of `TradeInput` but who trades. */
type Order = Omit<TradeInput, "trader">;

/** What a trade can change, as the chain has it at one moment. */
type Look = {
  /** The wallet's SOL. */
  sol: bigint;
  /** What the wallet's token account holds; null if there is none. */
  tokens: bigint | null;
  /** The lamports in the wallet's wrapped-SOL account; null if there is none. */
  wsol: bigint | null;
  pool: DammPool;
  poolData: Uint8Array;
  /** What the pool's two vaults hold. */
  vaultTokens: bigint;
  vaultSol: bigint;
  /** The wrapped SOL in the referral account; null if there is none. */
  referral: bigint | null;
};

/** A trade's transaction, signed and not yet sent. */
type Prepared = {
  transaction: Transaction;
  signature: Signature;
  /** Its size as it goes over the wire. */
  bytes: number;
  instructions: number;
};

/** What became of a transaction that was sent. */
type Landed = {
  signature: Signature;
  /** Null if it went through. */
  err: unknown;
  fee: bigint;
  computeUnits: bigint;
  logs: readonly string[];
  version: unknown;
  /** The swaps DAMM v2 reported in it. */
  events: SwapEvent[];
};

/** The error a program ended with, by its name and number in Anchor's own log line; null if the logs hold none. */
function anchorError(
  logs: readonly string[]
): { name: string; code: number } | null {
  for (const line of logs) {
    const found = /Error Code: (\w+)\. Error Number: (\d+)\./.exec(line);
    if (found) return { name: found[1], code: Number(found[2]) };
  }
  return null;
}

/** Which instruction a failed transaction ended in, and with which of its program's errors. */
function instructionError(
  err: unknown
): { index: number; code: number | null } | null {
  const failed = (
    err as { InstructionError?: readonly [number | bigint, unknown] } | null
  )?.InstructionError;
  if (!failed) return null;
  const custom = (failed[1] as { Custom?: number | bigint } | null)?.Custom;
  return {
    index: Number(failed[0]),
    code: custom === undefined ? null : Number(custom),
  };
}

/** The largest value from 0 to `high` that `holds`, where 0 holds, `high` doesn't, and nothing above a value that doesn't. */
function largest(high: bigint, holds: (value: bigint) => boolean): bigint {
  let low = 0n;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (holds(middle)) low = middle;
    else high = middle;
  }
  return low;
}

/** The pool as a buy of `lamports`, or a sale of `tokens`, would leave it: only the price moves. */
const afterBuy = (pool: DammPool, lamportsIn: bigint): DammPool =>
  lamportsIn === 0n
    ? pool
    : { ...pool, sqrtPrice: quoteBuy(pool, lamportsIn)!.nextSqrtPrice };
const afterSale = (pool: DammPool, tokens: bigint): DammPool =>
  tokens === 0n
    ? pool
    : { ...pool, sqrtPrice: quoteSell(pool, tokens)!.nextSqrtPrice };

/** The fewest tokens whose sale brings at least `lamportsOut`, by the quote. */
function tokensFor(pool: DammPool, lamportsOut: bigint): bigint {
  const most = maxSellTokens(pool);
  if ((quoteSell(pool, most)?.amountOut ?? 0n) < lamportsOut)
    throw new Error(`the pool can't pay ${lamportsOut} lamports`);
  // The largest sale that still brings less, and one base unit more.
  return (
    largest(
      most,
      (tokens) =>
        tokens === 0n ||
        (quoteSell(pool, tokens)?.amountOut ?? 0n) < lamportsOut
    ) + 1n
  );
}

const sol = (amount: bigint) =>
  `${amount / SOL}.${(amount % SOL).toString().padStart(9, "0")} SOL`;

const suite = RPC ? describe : describe.skip;

suite(
  "trades end to end: built as a member's browser builds them, signed and paid by the trader alone, filled by the real DAMM v2 exactly as quoted (version 1)",
  () => {
    const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8899");
    const atConfirmed = { commitment: "confirmed" } as const;
    let payer: MessageSigner;
    let approvalKey: MessageSigner;
    let admin: KeyPairSigner;
    /** This run's treasury, and its wrapped-SOL account: where the referral share goes once it exists. */
    let treasury: Address;
    let referral: Address;
    /** What a token account must hold at this cluster's rent. */
    let tokenAccountRent = 0n;
    /** Bench's origin as the global settings name it: the passkeys are made for it. */
    let origin = FRESH_ORIGIN;
    const storage = createFakePermanentStorage();
    const run = randomUUID().slice(0, 8);
    /** Numbers from a random range, so runs on one surfnet don't collide. */
    let nextNumber = randomInt(10_000_000, 90_000_000);

    /** This run's members (memory only), their signers and passkeys, and who is connected to whom. */
    const members = new Map<string, OpeningMember>();
    const signers = new Map<string, KeyPairSigner>();
    const passkeys = new Map<string, SoftwarePasskey>();
    const pairs = new Set<string>();
    const pairKey = (a: string, b: string) => [a, b].sort().join(":");
    /** Two owners (the second one pulls) and one depositor, connected to both. */
    const ids = { first: "", pulled: "", depositor: "" };
    const mints = new Map<string, Address>();
    /** Not members: wallets that trade on the pools, as anyone can. */
    let alice: KeyPairSigner;
    let bob: KeyPairSigner;
    /** Compute units and bytes of the trades the report names. */
    const measured = new Map<string, { computeUnits: bigint; bytes: number }>();
    /** Every trade this run saw land, filled or refused. */
    const landedTrades: Landed[] = [];

    async function confirmed(signature: Signature) {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const {
          value: [status],
        } = await rpc.getSignatureStatuses([signature]).send();
        if (status?.err)
          throw new Error(`${signature}: ${JSON.stringify(status.err)}`);
        if (
          status?.confirmationStatus === "confirmed" ||
          status?.confirmationStatus === "finalized"
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`${signature} wasn't confirmed`);
    }

    async function airdrop(to: Address) {
      await confirmed(await rpc.requestAirdrop(to, lamports(10n * SOL)).send());
    }

    /** Instructions in one version 1 transaction paid by `signer`, budget measured by simulation: the setup's, not a trade's. */
    async function send(
      signer: KeyPairSigner,
      ...instructions: Instruction[]
    ): Promise<Signature> {
      const { value: lifetime } = await rpc
        .getLatestBlockhash(atConfirmed)
        .send();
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
      await confirmed(signature);
      return signature;
    }

    const balance = async (address: Address): Promise<bigint> =>
      BigInt((await rpc.getBalance(address, atConfirmed).send()).value);

    /** An account's owner and data; null if nothing lives there. */
    async function account(address: Address) {
      const { value } = await rpc
        .getAccountInfo(address, { ...atConfirmed, encoding: "base64" })
        .send();
      if (!value) return null;
      return {
        owner: value.owner,
        data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
      };
    }

    /** A token account's amount; null if it doesn't exist. */
    async function tokenAmount(address: Address): Promise<bigint | null> {
      const found = await account(address);
      if (!found || found.data.length < 72) return null;
      return getU64Decoder().decode(found.data, 64);
    }

    /** The surfnet's clock (unix seconds): approvals follow it, not the wall clock. */
    async function chainNow(): Promise<bigint> {
      const found = await account(CLOCK_SYSVAR);
      return Buffer.from(found!.data).readBigInt64LE(32);
    }
    let clock = 0n;

    async function ensureProgram(
      programId: Address,
      path: string | undefined,
      authority: KeyPairSigner
    ): Promise<boolean> {
      if (await account(programId)) return false;
      if (!path)
        throw new Error(
          `${programId} isn't on this surfnet: on a fresh one, set TRADE_E2E_PROGRAM_SO`
        );
      await writeProgram(
        RPC!,
        programId,
        readFileSync(path),
        authority.address
      );
      return true;
    }

    // ------------------------------------------- bringing a token to life

    /** A new member: a fake X account (so a fresh wallet) and the next token number. */
    async function addMember(name: string) {
      const id = randomUUID();
      const xUserId = fakeXUserId(`trade_${run}_${name}`);
      registerFakeTurnkeyAccounts([xUserId]);
      members.set(id, {
        id,
        xUserId,
        tokenNumber: nextNumber++,
        wallet: await fakeTurnkeyWalletDetails(xUserId),
      });
      signers.set(id, await fakeTurnkeyWalletSigner(xUserId));
      return id;
    }
    const walletOf = (id: string) =>
      members.get(id)!.wallet.walletAddress as Address;
    const signerOf = (id: string) => signers.get(id)!;
    /** As Bench's session hands the member to the prepare and relay code. */
    const requester = (id: string): DepositRequester => ({
      id,
      onboardedAt: new Date(),
      walletCiphertext: "sealed",
    });
    const sender = () => ({ rpc: createSenderRpc(RPC!), benchPayer: payer });
    const tokenRef = (ownerId: string): TokenRef => ({
      owner: walletOf(ownerId),
      mint: mints.get(ownerId)!,
    });

    /** The launcher as the app wires it (launcher-runtime.ts), on this surfnet, its clock the surfnet's. */
    const launcher = async (): Promise<LauncherDependencies> => ({
      ...(await createLauncherDependencies({
        benchPayer: payer,
        rpcUrl: RPC!,
      })),
      sender: sender(),
      now: () => clock,
    });

    let openingDeps: OpeningDependencies | undefined;
    const opening = (): OpeningDependencies =>
      (openingDeps ??= {
        loadMember: async (id) => {
          const found = members.get(id);
          return found
            ? { kind: "member", member: found }
            : { kind: "not-found" };
        },
        hasConnection: async (id) =>
          [...pairs].some((pair) => pair.split(":").includes(id)),
        checkWithTurnkey: (m) =>
          checkWalletWithTurnkey(fakeTurnkeyServer().api, m),
        storage,
        image: FAKE_STORAGE_IMAGE,
        accounts: createAccountReader(RPC!),
        sender: sender(),
      });

    /** What the trusted-sale code runs on here: injected members and connections, the real RPC. */
    let saleDeps: TrustedSaleDependencies | undefined;
    const sale = (): TrustedSaleDependencies =>
      (saleDeps ??= {
        accounts: createAccountReader(RPC!),
        memberIdForWallet: async (wallet) =>
          [...members.values()].find((m) => m.wallet.walletAddress === wallet)
            ?.id ?? null,
        areConnected: async (a, b) => pairs.has(pairKey(a, b)),
        // Generated members have accepted the terms.
        acceptedTerms: async () => true,
        memberWallet: async (id) =>
          (members.get(id)?.wallet.walletAddress as Address | undefined) ??
          null,
        allow: () => true,
        benchPayer: payer,
        approvalKey,
        rpc: {
          ...createRelayRpc(RPC!),
          latestBlockhash: () => createSenderRpc(RPC!).latestBlockhash(),
        },
        now: () => clock,
      });

    /** The member signs the transaction with their wallet, as their browser does through Turnkey. */
    async function signAsMember(id: string, wire: string): Promise<string> {
      const transaction = getTransactionDecoder().decode(
        getBase64Encoder().encode(wire)
      );
      const signer = signerOf(id);
      const signature = await signBytes(
        signer.keyPair.privateKey,
        new Uint8Array(transaction.messageBytes)
      );
      const signed: Transaction = {
        ...transaction,
        signatures: { ...transaction.signatures, [signer.address]: signature },
      };
      return getBase64Decoder().decode(getTransactionEncoder().encode(signed));
    }

    /** A deposit from the browser: prepare, sign as the member, relay. */
    async function deposit(
      depositorId: string,
      ownerId: string,
      amount: bigint
    ) {
      clock = await chainNow();
      const { transaction } = await prepareTrustedSaleTransaction(
        requester(depositorId),
        { action: "deposit", mint: mints.get(ownerId)!, lamports: amount },
        sale()
      );
      await relayTrustedSaleTransaction(
        requester(depositorId),
        await signAsMember(depositorId, transaction),
        sale()
      );
    }

    async function tokenState(ownerId: string) {
      const [address] = await findTokenStatePda({ owner: walletOf(ownerId) });
      const state = await fetchMaybeTokenState(rpc, address, atConfirmed);
      if (!state.exists) throw new Error("no token state");
      return { address, ...state.data };
    }

    const addresses = (ownerId: string) =>
      findLaunchAddresses({
        mint: mints.get(ownerId)!,
        dammConfig: BENCH_DEVNET_DAMM_CONFIG,
      });

    /** The token and its pool, as a page takes them from the token's launch record. */
    async function poolRef(ownerId: string): Promise<PoolRef> {
      const record = await fetchMaybeLaunchRecord(
        rpc,
        (await addresses(ownerId)).launchRecord,
        atConfirmed
      );
      if (!record.exists) throw new Error("no launch record");
      return { mint: record.data.mint, pool: record.data.pool };
    }

    /** The owner registers a passkey as their pull key, through Bench's builder and relay. */
    async function registerPullKey(ownerId: string) {
      const passkey = await createSoftwarePasskey(origin);
      const expiresAt = approvalExpiry();
      const proof = await passkey.approve(
        pullKeyChallenge(
          BENCH_PROGRAM_ADDRESS,
          walletOf(ownerId),
          passkey.publicKey,
          expiresAt
        ),
        expiresAt
      );
      const unsigned = await buildRegisterPullKeyTransaction(
        {
          programId: BENCH_PROGRAM_ADDRESS,
          benchPayer: payer.address,
          owner: walletOf(ownerId),
          lifetime: (await rpc.getLatestBlockhash(atConfirmed).send()).value,
          estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
        },
        { key: passkey.publicKey, proof }
      );
      await relayPullKeyTransaction(
        {
          memberId: ownerId,
          transaction: await signAsMember(ownerId, unsigned),
        },
        {
          memberWallet: async (id) => walletOf(id),
          benchPayer: payer,
          rpc: createRelayRpc(RPC!),
          allow: () => true,
        }
      );
      passkeys.set(ownerId, passkey);
    }

    /**
     * From an opened token to a live one: a deposit, the owner's pull key,
     * `close_sale` signed by the owner and paid by Bench's payer, then the
     * launcher's launch and payout.
     */
    async function goLive(ownerId: string, amount: bigint) {
      await deposit(ids.depositor, ownerId, amount);
      await registerPullKey(ownerId);
      const closed = await sendBenchTransaction(
        {
          instructions: [await buildCloseSaleInstruction(walletOf(ownerId))],
          signers: [signerOf(ownerId)],
          computeUnitLimit: CLOSE_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
      if (closed.status !== "confirmed")
        throw new Error(`the sale didn't close: ${closed.status}`);
      clock = await chainNow();
      expect(await launchToken(tokenRef(ownerId), await launcher())).toEqual({
        status: "launched",
      });
      expect(await payOutToken(tokenRef(ownerId), await launcher())).toEqual({
        status: "complete",
        paid: 1,
      });
      expect((await tokenState(ownerId)).phase).toBe(SalePhase.Live);
    }

    /** The owner pulls, as their browser does: the page's loader, the passkey, their wallet, then Bench's relay. */
    async function pull(ownerId: string): Promise<void> {
      const config: PullPageConfig = {
        programId: BENCH_PROGRAM_ADDRESS,
        benchPayer: payer.address,
        rpId: new URL(origin).hostname,
        origin,
        // No Jito on a surfnet, so no tip.
        tip: null,
      };
      const loaded = await loadPullInput(
        createPullChainReader(RPC!),
        config,
        walletOf(ownerId)
      );
      if (loaded.status !== "ready")
        throw new Error(`the page has no pull ready: ${loaded.status}`);
      const bench: FetchLike = async (path, init) => {
        const pullRpc = createPullRpc(RPC!);
        return handlePullRelay(new Request(new URL(path, origin), init), {
          sameOrigin: () => true,
          sessionUser: async () => ({
            id: ownerId,
            xUserId: members.get(ownerId)!.xUserId,
          }),
          isNetworkMember: async () => true,
          dependencies: async () => ({
            accounts: createAccountReader(RPC!),
            memberWallet: async (id) => walletOf(id),
            allow: () => true,
            benchPayer: payer,
            rpc: pullRpc,
            submitter: createPullSubmitter("plain", pullRpc),
            tip: false,
          }),
        });
      };
      clock = await chainNow();
      const outcome = await pullLiquidity(loaded.input, {
        approve: ({ challenge }) => passkeys.get(ownerId)!.assert(challenge),
        signTransaction: (wire) => signAsMember(ownerId, wire),
        fetch: bench,
        now: () => Number(clock) * 1000,
      });
      if (outcome.status !== "landed")
        throw new Error(`the pull didn't land: ${outcome.status}`);
    }

    // ------------------------------------------------------------ trading

    /** A wallet outside Bench holding exactly `lamportsHeld` (the surfnet's cheatcode: any amount, to the lamport). */
    async function wallet(lamportsHeld: bigint): Promise<KeyPairSigner> {
      const signer = await generateKeyPairSigner();
      await writeAccount(RPC!, signer.address, {
        owner: SYSTEM_PROGRAM,
        data: new Uint8Array(0),
        lamports: lamportsHeld,
      });
      return signer;
    }

    /** Everything a trade of `trader` on `ref` can change. */
    async function look(trader: Address, ref: PoolRef): Promise<Look> {
      const [mine, its] = await Promise.all([
        findTraderAccounts(trader, ref.mint),
        findPoolAccounts(ref),
      ]);
      const pool = await account(ref.pool);
      if (!pool) throw new Error("no pool");
      return {
        sol: await balance(trader),
        tokens: await tokenAmount(mine.tokens),
        wsol: (await account(mine.wsol)) ? await balance(mine.wsol) : null,
        pool: decodeDammPool(pool.data),
        poolData: pool.data,
        vaultTokens: (await tokenAmount(its.tokenAVault)) ?? 0n,
        vaultSol: (await tokenAmount(its.tokenBVault)) ?? 0n,
        referral: await tokenAmount(referral),
      };
    }

    /**
     * The referral account a page names: the treasury's wrapped-SOL account
     * if it is there and is what a swap can pay into, otherwise none.
     */
    const referralAsThePage = async (): Promise<Address | null> =>
      isReferralAccount(await account(referral), treasury) ? referral : null;

    /**
     * A trade's transaction as a member's browser makes it: the instructions
     * of `getTradeInstructions` in a version 1 message, the trader its fee
     * payer and only signer, both resource limits measured by a simulation
     * with the headroom Bench's other transactions take. Throws
     * `TransactionSimulationError` if the simulation fails: a browser stops
     * there, with nothing signed. With `limits`, nothing is simulated.
     */
    async function prepare(
      trader: KeyPairSigner,
      ref: PoolRef,
      order: Order,
      limits?: { computeUnitLimit: number; loadedAccountsDataSizeLimit: number }
    ): Promise<Prepared> {
      const instructions = await getTradeInstructions(ref, {
        ...order,
        trader,
      });
      const { value: lifetime } = await rpc
        .getLatestBlockhash(atConfirmed)
        .send();
      const message = pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(trader, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      );
      let budget = limits;
      if (!budget) {
        let simulated;
        try {
          simulated = await estimateResourceLimitsFactory({ rpc })(message);
        } catch (error) {
          throw new TransactionSimulationError(error);
        }
        budget = {
          computeUnitLimit: computeUnitBudget(simulated.computeUnitLimit),
          loadedAccountsDataSizeLimit: loadedDataBudget(
            simulated.loadedAccountsDataSizeLimit
          ),
        };
      }
      const transaction = await signTransactionMessageWithSigners(
        setTransactionMessageConfig(budget, message)
      );
      // The trader's signature and no other; a version 1 message.
      expect(Object.keys(transaction.signatures)).toEqual([trader.address]);
      expect(
        getCompiledTransactionMessageDecoder().decode(transaction.messageBytes)
          .version
      ).toBe(1);
      return {
        transaction,
        signature: getSignatureFromTransaction(transaction),
        bytes: getBase64Encoder().encode(
          getBase64EncodedWireTransaction(transaction)
        ).length,
        instructions: instructions.length,
      };
    }

    /**
     * The swaps DAMM v2 reported among the instructions a transaction's own
     * instructions called: it sends each event as an instruction to itself.
     * The node gives a called instruction's data in base58, or, in a
     * simulation, a known program's instruction already read, without data.
     */
    function swapEvents(
      inner: readonly { instructions: readonly object[] }[] | null | undefined
    ): SwapEvent[] {
      const events: SwapEvent[] = [];
      for (const group of inner ?? [])
        for (const called of group.instructions) {
          if (!("data" in called) || typeof called.data !== "string") continue;
          const data = new Uint8Array(getBase58Encoder().encode(called.data));
          if (
            data.length > 16 &&
            EVENT_TAG.every((byte, i) => data[i] === byte) &&
            SWAP_EVENT.every((byte, i) => data[8 + i] === byte)
          )
            events.push(swapEventDecoder.decode(data, 16));
        }
      return events;
    }

    /** The swap a signed trade would make if it landed now, by the node's simulation of it. */
    async function simulatedSwap(prepared: Prepared): Promise<SwapEvent> {
      const { value } = await rpc
        .simulateTransaction(
          getBase64EncodedWireTransaction(prepared.transaction),
          { ...atConfirmed, encoding: "base64", innerInstructions: true }
        )
        .send();
      expect(value.err).toBeNull();
      const events = swapEvents(value.innerInstructions);
      expect(events.length).toBe(1);
      return events[0];
    }

    /**
     * Sends a signed trade and reads back what became of it, failed or not.
     * Without the node's own simulation first (`skipPreflight`) where the
     * trade is meant to land and fail.
     */
    async function land(
      prepared: Prepared,
      options: { skipPreflight?: boolean } = {}
    ): Promise<Landed> {
      const { signature } = prepared;
      await rpc
        .sendTransaction(
          getBase64EncodedWireTransaction(prepared.transaction),
          { encoding: "base64", skipPreflight: options.skipPreflight ?? false }
        )
        .send();
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const {
          value: [status],
        } = await rpc.getSignatureStatuses([signature]).send();
        if (
          status?.err ||
          status?.confirmationStatus === "confirmed" ||
          status?.confirmationStatus === "finalized"
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return landed(signature);
    }

    /** What became of a transaction that was sent: read back from the chain, failed or not. */
    async function landed(signature: Signature): Promise<Landed> {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const found = await rpc
          .getTransaction(signature, {
            ...atConfirmed,
            encoding: "json",
            maxSupportedTransactionVersion: 1,
          })
          .send();
        if (found?.meta) {
          const result: Landed = {
            signature,
            err: found.meta.err,
            fee: BigInt(found.meta.fee),
            computeUnits: BigInt(found.meta.computeUnitsConsumed ?? 0n),
            logs: found.meta.logMessages ?? [],
            version: found.version,
            events: swapEvents(found.meta.innerInstructions),
          };
          landedTrades.push(result);
          return result;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`${signature} didn't land`);
    }

    /**
     * Holds a trade that filled against its quote: `quote` is the quote from
     * the pool as it stood just before the trade landed (`before.pool`),
     * `order` what was sent. The fill, the fee and the price are the
     * quote's; the tokens and the SOL moved between the trader and the pool
     * and nowhere else; and the wallet paid the network fee, and the token
     * account's rent if this trade created it.
     */
    function expectFill(
      order: Order,
      quote: TradeQuote,
      before: Look,
      after: Look,
      result: Landed
    ) {
      const buy = order.side === "buy";
      expect(result.err).toBeNull();
      expect(result.version).toBe(1);
      expect(result.fee).toBe(TRADE_FEE_LAMPORTS);

      // The instruction that ran is `swap2`. DAMM v2's older `swap` fills an
      // exact-in trade the same way and reports the same event, so only its
      // name in the logs tells the two apart.
      expect(result.logs).toContain("Program log: Instruction: Swap2");
      // DAMM v2's own account of the swap: exact in, with the minimum that
      // was sent, the whole amount taken, and the fill, the fee and the
      // price the quote gave.
      expect(result.events.length).toBe(1);
      const [event] = result.events;
      const fee = event.claimingFee + event.protocolFee + event.referralFee;
      expect({
        tradeDirection: event.tradeDirection,
        amountIn: event.amount0,
        minimumOut: event.amount1,
        swapMode: event.swapMode,
        taken: event.includedFeeInputAmount,
        amountLeft: event.amountLeft,
        amountOut: event.outputAmount,
        feeLamports: fee,
        nextSqrtPrice: event.nextSqrtPrice,
        hasReferral: event.hasReferral,
      }).toEqual({
        tradeDirection: buy ? SOL_FOR_TOKEN : TOKEN_FOR_SOL,
        amountIn: order.amountIn,
        minimumOut: order.minimumOut,
        swapMode: EXACT_IN,
        taken: order.amountIn,
        amountLeft: 0n,
        amountOut: quote.amountOut,
        feeLamports: quote.feeLamports,
        nextSqrtPrice: quote.nextSqrtPrice,
        hasReferral: order.referralAccount !== null,
      });
      expect(quote.amountOut >= order.minimumOut).toBe(true);
      expect(quote.feeNumerator).toBe(feeNumerator(before.pool));

      // The pool: only the price moved, to where the quote said.
      expect(after.pool.sqrtPrice).toBe(quote.nextSqrtPrice);
      expect(after.pool.liquidity).toBe(before.pool.liquidity);

      // The fee: Meteora's fifth, and of that the referral's fifth where a
      // referral account was named; the rest is the positions'.
      const meteora =
        (quote.feeLamports * BigInt(before.pool.protocolFeePercent)) / 100n;
      const referred =
        order.referralAccount === null
          ? 0n
          : (meteora * BigInt(before.pool.referralFeePercent)) / 100n;
      expect(event.referralFee).toBe(referred);
      expect(event.protocolFee).toBe(meteora - referred);
      expect(event.claimingFee).toBe(quote.feeLamports - meteora);
      expect((after.referral ?? 0n) - (before.referral ?? 0n)).toBe(referred);

      // The tokens and the SOL, between the trader and the pool's vaults.
      const held = before.tokens ?? 0n;
      if (buy) {
        expect(after.tokens).toBe(held + quote.amountOut);
        expect(before.vaultTokens - after.vaultTokens).toBe(quote.amountOut);
        // The fee stays in the pool's SOL vault, apart from the referral's
        // share, which is paid out at once.
        expect(after.vaultSol - before.vaultSol).toBe(
          order.amountIn - referred
        );
      } else {
        expect(after.tokens).toBe(
          order.sellsAll ? null : held - order.amountIn
        );
        if (order.sellsAll) expect(held).toBe(order.amountIn);
        expect(after.vaultTokens - before.vaultTokens).toBe(order.amountIn);
        expect(before.vaultSol - after.vaultSol).toBe(
          quote.amountOut + referred
        );
      }

      // The wallet: what was traded, the network fee, and the rent of the
      // token account the first time. The wrapped-SOL account is gone, with
      // everything that was in it.
      const costs = tradeCosts({
        side: order.side,
        hasTokenAccount: before.tokens !== null,
        hasWsolAccount: before.wsol !== null,
        tokenAccountRent,
      });
      expect(costs.needed - costs.returned).toBe(
        TRADE_FEE_LAMPORTS +
          (buy && before.tokens === null ? tokenAccountRent : 0n)
      );
      expect(after.wsol).toBeNull();
      expect(after.sol).toBe(
        before.sol +
          (buy ? -order.amountIn : quote.amountOut) -
          (costs.needed - costs.returned) +
          // What the trade didn't lend: an account it closed and hadn't opened.
          (before.wsol ?? 0n) +
          (order.sellsAll ? tokenAccountRent : 0n)
      );
    }

    /**
     * One trade as a member makes it, which must fill: quoted from the pool
     * as it stands, built with the quote's minimum and the referral account
     * a page would name, simulated, signed and sent. Then held against the
     * quote.
     */
    async function trade(
      trader: KeyPairSigner,
      ref: PoolRef,
      side: "buy" | "sell",
      amountIn: bigint,
      options: { referralAccount?: Address | null; sellsAll?: boolean } = {}
    ) {
      const before = await look(trader.address, ref);
      const quote =
        side === "buy"
          ? quoteBuy(before.pool, amountIn)
          : quoteSell(before.pool, amountIn);
      if (!quote) throw new Error("no quote: the pool wouldn't fill it");
      const order: Order = {
        side,
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount:
          options.referralAccount === undefined
            ? await referralAsThePage()
            : options.referralAccount,
        ...(options.sellsAll ? { sellsAll: true } : {}),
      };
      const prepared = await prepare(trader, ref, order);
      const result = await land(prepared);
      const after = await look(trader.address, ref);
      expectFill(order, quote, before, after, result);
      return { order, quote, before, after, prepared, result };
    }

    /** Notes a trade's compute units and size under `name`, for the report. */
    function note(
      name: string,
      made: { prepared: Prepared; result: Landed }
    ): void {
      measured.set(name, {
        computeUnits: made.result.computeUnits,
        bytes: made.prepared.bytes,
      });
      console.log(
        `[e2e] ${name}: ${made.result.computeUnits} compute units, ${made.prepared.bytes} bytes, ${made.prepared.instructions} instructions, fee ${made.result.fee} lamports`
      );
    }

    /**
     * A trade whose simulation must fail, as a browser would find out before
     * anything is signed: the error the program gave.
     */
    async function simulationRefusal(
      trader: KeyPairSigner,
      ref: PoolRef,
      order: Order
    ) {
      const refused = await prepare(trader, ref, order).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(TransactionSimulationError);
      return anchorError((refused as TransactionSimulationError).logs);
    }

    /**
     * Sends a trade that the program must refuse, and checks that it cost the
     * trader the network fee and changed nothing else: not their tokens, not
     * the pool, and no account of theirs is left behind.
     */
    async function expectRefusal(
      trader: KeyPairSigner,
      ref: PoolRef,
      prepared: Prepared,
      expected: { name: string; code: number; swapIndex: number }
    ): Promise<Landed> {
      const before = await look(trader.address, ref);
      const result = await land(prepared, { skipPreflight: true });
      const after = await look(trader.address, ref);
      expect(instructionError(result.err)).toEqual({
        index: expected.swapIndex,
        code: expected.code,
      });
      expect(anchorError(result.logs)).toMatchObject({
        name: expected.name,
        code: expected.code,
      });
      expect(result.events).toEqual([]);
      expect(result.fee).toBe(TRADE_FEE_LAMPORTS);
      expect(after).toEqual({
        ...before,
        sol: before.sol - TRADE_FEE_LAMPORTS,
      });
      return result;
    }

    beforeAll(async () => {
      // Bench's program, Metaplex, Meteora DAMM v2 and Bench's config: loaded
      // on a fresh surfnet, otherwise there.
      const authority = await generateKeyPairSigner();
      await airdrop(authority.address);
      const loadedBench = await ensureProgram(
        BENCH_PROGRAM_ADDRESS,
        PROGRAM_SO,
        authority
      );
      await ensureProgram(
        TOKEN_METADATA_PROGRAM_ADDRESS,
        METAPLEX_SO,
        authority
      );
      await writeDammFixtures(RPC!, authority.address);

      // The global settings: created with the test's authority, or made the
      // test's to administer (admin at bytes 8..40, after the discriminator).
      const [global] = await findGlobalPda();
      admin = authority;
      const existing = await account(global);
      if (!existing) {
        if (!loadedBench)
          throw new Error(
            "No global settings on this surfnet, and the test didn't load the program"
          );
        await send(
          authority,
          await getInitializeGlobalInstructionAsync({
            authority,
            passkeyOrigin: new TextEncoder().encode(FRESH_ORIGIN),
          })
        );
      } else {
        admin = await generateKeyPairSigner();
        await airdrop(admin.address);
        const data = Uint8Array.from(existing.data);
        data.set(getAddressEncoder().encode(admin.address), 8);
        await writeAccount(RPC!, global, {
          owner: existing.owner,
          data,
          lamports: await balance(global),
        });
      }

      // bench_payer and the approval key: new keys, set in Global by the admin.
      const payerKeys = await generateKeyPair();
      payer = {
        address: await getAddressFromPublicKey(payerKeys.publicKey),
        sign: (message) => signBytes(payerKeys.privateKey, message),
      };
      await airdrop(payer.address);
      await send(
        admin,
        getSetBenchPayerInstruction({
          admin,
          global,
          benchPayer: payer.address,
        })
      );
      // The payer the admin named confirms with its own key (step 10).
      const payerSigner = await createSignerFromKeyPair(payerKeys);
      await send(
        payerSigner,
        getAcceptBenchPayerInstruction({ benchPayer: payerSigner, global })
      );
      const approvalKeys = await generateKeyPair();
      approvalKey = {
        address: await getAddressFromPublicKey(approvalKeys.publicKey),
        sign: (message) => signBytes(approvalKeys.privateKey, message),
      };
      await send(
        admin,
        getSetApprovalSignerInstruction({
          admin,
          global,
          approvalSigner: approvalKey.address,
        })
      );

      // The launch settings, unless an earlier run on this surfnet set them,
      // and this run's own treasury: its wrapped-SOL account, which doesn't
      // exist yet, is the referral account.
      await send(
        admin,
        await getSetDammConfigInstructionAsync({
          admin,
          dammConfig: BENCH_DEVNET_DAMM_CONFIG,
        })
      );
      let settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
      if (!settings.templateFrozen)
        await send(
          admin,
          await getSetTemplateInstructionAsync({
            admin,
            startingMarketCap: TEMPLATE.startingMarketCap,
            sqrtMinPrice: TEMPLATE.sqrtMinPrice,
            feeSqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
          })
        );
      treasury = (await generateKeyPairSigner()).address;
      await send(
        admin,
        await getSetTreasuryInstructionAsync({ admin, treasury })
      );
      referral = await findReferralAccount(treasury);
      if (!settings.launchesOpen)
        await send(admin, await getOpenLaunchesInstructionAsync({ admin }));
      settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
      expect(settings.treasury).toBe(treasury);
      origin = new TextDecoder().decode(
        Uint8Array.from(settings.passkeyOrigin).subarray(
          0,
          settings.passkeyOriginLen
        )
      );
      tokenAccountRent = await rpc
        .getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE)
        .send();

      // The members: two owners and a depositor connected to both. The
      // owners' tokens are opened by step 3's opener, then go live.
      ids.first = await addMember("first");
      ids.pulled = await addMember("pulled");
      ids.depositor = await addMember("depositor");
      const owners = [ids.first, ids.pulled];
      for (const owner of owners) pairs.add(pairKey(owner, ids.depositor));
      await airdrop(walletOf(ids.depositor));
      for (const owner of owners) {
        const outcome = await openToken(owner, opening());
        if (outcome.status !== "opened")
          throw new Error(`the owner's token didn't open: ${outcome.status}`);
        mints.set(owner, (await tokenState(owner)).mint);
        await goLive(owner, DEPOSIT);
      }

      alice = await wallet(400n * SOL);
      bob = await wallet(400n * SOL);
    }, TIMEOUT_MS);

    test(
      "a first buy creates both of the trader's accounts and fills exactly as quoted: 0.001 SOL",
      async () => {
        const ref = await poolRef(ids.first);
        // The pool is the token's own, as its launch left it, and the
        // referral account isn't there: the page names none.
        expect(ref).toEqual({
          mint: mints.get(ids.first)!,
          pool: (await addresses(ids.first)).pool,
        });
        expect(await referralAsThePage()).toBeNull();
        const made = await trade(alice, ref, "buy", SIZES[0]);
        // Neither account was there before; the token account is now, and
        // holds its rent. The wallet paid that rent, the fee and the buy.
        expect(made.before.tokens).toBeNull();
        expect(made.before.wsol).toBeNull();
        expect(made.order.referralAccount).toBeNull();
        const accounts = await findTraderAccounts(alice.address, ref.mint);
        expect(await balance(accounts.tokens)).toBe(tokenAccountRent);
        expect(made.before.sol - made.after.sol).toBe(
          SIZES[0] + TRADE_FEE_LAMPORTS + tokenAccountRent
        );
        expect(made.quote.feeLamports).toBe((SIZES[0] * 15n) / 1_000n);
        note("a first buy", made);
        console.log(
          `[e2e] a token account's rent: ${tokenAccountRent} lamports; a trade's network fee: ${made.result.fee} lamports`
        );
      },
      TIMEOUT_MS
    );

    test(
      "buys from 0.01 SOL to 100 SOL fill exactly as quoted, and cost the wallet the fee and nothing else",
      async () => {
        const ref = await poolRef(ids.first);
        for (const size of SIZES.slice(1)) {
          const made = await trade(alice, ref, "buy", size);
          expect(made.before.tokens).not.toBeNull();
          expect(made.before.sol - made.after.sol).toBe(
            size + TRADE_FEE_LAMPORTS
          );
          // 1.5% of what was paid, at the starting fee.
          expect(made.quote.feeNumerator).toBe(15_000_000n);
          expect(made.quote.feeLamports).toBe((size * 15n) / 1_000n);
          if (size === SOL) note("a later buy", made);
          console.log(
            `[e2e] a buy for ${sol(size)} brought ${made.quote.amountOut} base units for a fee of ${made.quote.feeLamports} lamports (${made.result.computeUnits} compute units)`
          );
        }
      },
      TIMEOUT_MS
    );

    test(
      "a buy that crosses a fee step pays the fee of the price it started at, on all of it; the next trade pays the lower fee",
      async () => {
        const ref = await poolRef(ids.first);
        const { pool } = await look(alice.address, ref);
        const feeBefore = feeNumerator(pool);
        // The smallest of 1, 2, 4, ... SOL that ends in the next step.
        let size = SOL;
        while (feeNumerator(afterBuy(pool, size)) === feeBefore) size *= 2n;
        const crossing = await trade(alice, ref, "buy", size);
        expect(crossing.quote.feeNumerator).toBe(feeBefore);
        expect(crossing.quote.feeLamports).toBe(
          (size * feeBefore + 999_999_999n) / 1_000_000_000n
        );
        const feeAfter = feeNumerator(crossing.after.pool);
        expect(feeAfter).toBe(feeBefore - pool.fee.reductionFactor);

        const next = await trade(alice, ref, "buy", SOL / 2n);
        expect(next.quote.feeNumerator).toBe(feeAfter);
        console.log(
          `[e2e] a buy for ${sol(size)} crossed a fee step: it paid ${feeBefore} of 10^9 on all of it, the next buy ${feeAfter}`
        );
      },
      TIMEOUT_MS
    );

    test(
      "sells that bring from 100 SOL down to 0.001 SOL fill exactly as quoted, and the SOL arrives in the wallet",
      async () => {
        const ref = await poolRef(ids.first);
        for (const size of [...SIZES].reverse()) {
          const { pool } = await look(alice.address, ref);
          const tokens = tokensFor(pool, size);
          const made = await trade(alice, ref, "sell", tokens);
          // It brought what was aimed for, and one base unit less wouldn't have.
          expect(made.quote.amountOut >= size).toBe(true);
          expect((quoteSell(pool, tokens - 1n)?.amountOut ?? 0n) < size).toBe(
            true
          );
          expect(made.after.sol - made.before.sol).toBe(
            made.quote.amountOut - TRADE_FEE_LAMPORTS
          );
          // The first sale starts above the fee step the buys crossed and
          // pays that step's fee on all of it. It ends below the step: every
          // later sale pays the starting fee again.
          expect(made.quote.feeNumerator).toBe(
            size === SIZES.at(-1)
              ? pool.fee.cliffFeeNumerator - pool.fee.reductionFactor
              : pool.fee.cliffFeeNumerator
          );
          if (size === SOL) note("a sale", made);
          console.log(
            `[e2e] a sale of ${tokens} base units brought ${sol(made.quote.amountOut)} after a fee of ${made.quote.feeLamports} lamports (${made.quote.feeNumerator} of 10^9; ${made.result.computeUnits} compute units)`
          );
        }
      },
      TIMEOUT_MS
    );

    test(
      "selling everything back closes the token account: its rent returns to the wallet, and nothing of the trader's is left on the chain",
      async () => {
        const ref = await poolRef(ids.first);
        const before = await look(alice.address, ref);
        expect(before.tokens! > 0n).toBe(true);
        // A sale told that it sells everything while one base unit stays
        // behind fails in the simulation: the Token program closes no
        // account that still holds tokens (its error 11). So a page that
        // gets this wrong signs nothing.
        const notQuiteAll = await prepare(alice, ref, {
          side: "sell",
          amountIn: before.tokens! - 1n,
          minimumOut: 1n,
          referralAccount: null,
          sellsAll: true,
        }).catch((error: unknown) => error);
        expect(notQuiteAll).toBeInstanceOf(TransactionSimulationError);
        expect((notQuiteAll as TransactionSimulationError).logs.at(-1)).toBe(
          `Program ${TOKEN_PROGRAM_ADDRESS} failed: custom program error: 0xb`
        );

        const made = await trade(alice, ref, "sell", before.tokens!, {
          sellsAll: true,
        });
        expect(made.after.tokens).toBeNull();
        expect(made.after.wsol).toBeNull();
        expect(made.after.sol - made.before.sol).toBe(
          made.quote.amountOut - TRADE_FEE_LAMPORTS + tokenAccountRent
        );
        note("a sale of everything", made);
      },
      TIMEOUT_MS
    );

    test(
      "a buy whose price moved against it by just under 2.5% since the quote still fills; one just over is refused, and costs the fee and nothing else",
      async () => {
        const ref = await poolRef(ids.first);
        const amountIn = SOL;

        // The member is quoted, and signs. Before the trade lands, someone
        // else buys: the largest buy that still leaves the member the
        // minimum.
        const quoted = await look(alice.address, ref);
        const quote = quoteBuy(quoted.pool, amountIn)!;
        const order: Order = {
          side: "buy",
          amountIn,
          minimumOut: minimumOut(quote.amountOut),
          referralAccount: null,
        };
        const signed = await prepare(alice, ref, order);
        const under = largest(
          10n * SOL,
          (ahead) =>
            quoteBuy(afterBuy(quoted.pool, ahead), amountIn)!.amountOut >=
            order.minimumOut
        );
        await trade(bob, ref, "buy", under);

        const before = await look(alice.address, ref);
        const moved = quoteBuy(before.pool, amountIn)!;
        const result = await land(signed);
        const after = await look(alice.address, ref);
        expectFill(order, moved, before, after, result);
        // Worse than quoted by at most 2.5%, and by no less than 2.4999%.
        expect(moved.amountOut >= order.minimumOut).toBe(true);
        expect(
          (quote.amountOut - moved.amountOut) * 1_000_000n >=
            quote.amountOut * 24_999n
        ).toBe(true);
        console.log(
          `[e2e] quoted ${quote.amountOut} base units, minimum ${order.minimumOut}; after someone bought for ${sol(under)} first, the buy filled for ${moved.amountOut}`
        );

        // The same again, and this time the other buy is one lamport larger
        // than the member's minimum allows.
        const quotedAgain = await look(alice.address, ref);
        const quoteAgain = quoteBuy(quotedAgain.pool, amountIn)!;
        const orderAgain: Order = {
          ...order,
          minimumOut: minimumOut(quoteAgain.amountOut),
        };
        const signedAgain = await prepare(alice, ref, orderAgain);
        const over =
          largest(
            10n * SOL,
            (ahead) =>
              quoteBuy(afterBuy(quotedAgain.pool, ahead), amountIn)!
                .amountOut >= orderAgain.minimumOut
          ) + 1n;
        await trade(bob, ref, "buy", over);
        const would = quoteBuy(
          (await look(alice.address, ref)).pool,
          amountIn
        )!;
        expect(would.amountOut < orderAgain.minimumOut).toBe(true);
        expect(
          (quoteAgain.amountOut - would.amountOut) * 1_000_000n <=
            quoteAgain.amountOut * 25_001n
        ).toBe(true);
        // The swap is a buy's fifth instruction.
        const refused = await expectRefusal(alice, ref, signedAgain, {
          ...EXCEEDED_SLIPPAGE,
          swapIndex: 4,
        });
        console.log(
          `[e2e] quoted ${quoteAgain.amountOut} base units, minimum ${orderAgain.minimumOut}; after someone bought for ${sol(over)} first, the buy would have brought ${would.amountOut}: refused with ${JSON.stringify(anchorError(refused.logs))}, ${JSON.stringify(instructionError(refused.err))}, for ${refused.fee} lamports (${refused.logs.find((line) => line.includes("AnchorError"))})`
        );
      },
      TIMEOUT_MS
    );

    test(
      "a sale whose price moved against it by just under 2.5% still fills; one just over is refused, and costs the fee and nothing else",
      async () => {
        const ref = await poolRef(ids.first);
        // The member sells half of what the buy above brought, twice; the
        // other trader holds enough to move the price against each sale.
        await trade(bob, ref, "buy", 5n * SOL);
        const held = (await look(alice.address, ref)).tokens!;
        const amountIn = held / 2n;

        const quoted = await look(alice.address, ref);
        const quote = quoteSell(quoted.pool, amountIn)!;
        const order: Order = {
          side: "sell",
          amountIn,
          minimumOut: minimumOut(quote.amountOut),
          referralAccount: null,
        };
        const signed = await prepare(alice, ref, order);
        const bobHolds = (await look(bob.address, ref)).tokens!;
        const fillsAfter = (pool: DammPool, least: bigint) => (ahead: bigint) =>
          (quoteSell(afterSale(pool, ahead), amountIn)?.amountOut ?? 0n) >=
          least;
        expect(fillsAfter(quoted.pool, order.minimumOut)(bobHolds)).toBe(false);
        const under = largest(
          bobHolds,
          fillsAfter(quoted.pool, order.minimumOut)
        );
        await trade(bob, ref, "sell", under);

        const before = await look(alice.address, ref);
        const moved = quoteSell(before.pool, amountIn)!;
        const result = await land(signed);
        const after = await look(alice.address, ref);
        expectFill(order, moved, before, after, result);
        expect(moved.amountOut >= order.minimumOut).toBe(true);
        expect(
          (quote.amountOut - moved.amountOut) * 1_000_000n >=
            quote.amountOut * 24_999n
        ).toBe(true);
        console.log(
          `[e2e] quoted ${quote.amountOut} lamports, minimum ${order.minimumOut}; after someone sold ${under} base units first, the sale filled for ${moved.amountOut}`
        );

        const quotedAgain = await look(alice.address, ref);
        const quoteAgain = quoteSell(quotedAgain.pool, amountIn)!;
        const orderAgain: Order = {
          ...order,
          minimumOut: minimumOut(quoteAgain.amountOut),
        };
        const signedAgain = await prepare(alice, ref, orderAgain);
        const bobStillHolds = (await look(bob.address, ref)).tokens!;
        expect(
          fillsAfter(quotedAgain.pool, orderAgain.minimumOut)(bobStillHolds)
        ).toBe(false);
        const over =
          largest(
            bobStillHolds,
            fillsAfter(quotedAgain.pool, orderAgain.minimumOut)
          ) + 1n;
        await trade(bob, ref, "sell", over);
        const would = quoteSell(
          (await look(alice.address, ref)).pool,
          amountIn
        )!;
        expect(would.amountOut < orderAgain.minimumOut).toBe(true);
        expect(
          (quoteAgain.amountOut - would.amountOut) * 1_000_000n <=
            quoteAgain.amountOut * 25_001n
        ).toBe(true);
        // The swap is a sale's second instruction.
        const refused = await expectRefusal(alice, ref, signedAgain, {
          ...EXCEEDED_SLIPPAGE,
          swapIndex: 1,
        });
        console.log(
          `[e2e] quoted ${quoteAgain.amountOut} lamports, minimum ${orderAgain.minimumOut}; after someone sold ${over} base units first, the sale would have brought ${would.amountOut}: refused with ${JSON.stringify(anchorError(refused.logs))}, ${JSON.stringify(instructionError(refused.err))}`
        );
      },
      TIMEOUT_MS
    );

    test(
      "a sale that brings nothing has no quote and isn't built: sent without a minimum, the program takes the tokens and pays nothing",
      async () => {
        const ref = await poolRef(ids.first);
        const erin = await wallet(SOL);
        const bought = await trade(erin, ref, "buy", SOL / 100n);
        // One base unit is worth less than a lamport: there is no quote for
        // its sale, so a page offers none.
        const { pool } = bought.after;
        expect(quoteSell(pool, 1n)).toBeNull();
        // A trade without a minimum isn't built. With the least a trade can
        // name, one lamport, the program refuses it.
        const dust: Order = {
          side: "sell",
          amountIn: 1n,
          minimumOut: 0n,
          referralAccount: null,
        };
        await expect(
          getTradeInstructions(ref, { ...dust, trader: erin })
        ).rejects.toThrow(RangeError);
        expect(
          await simulationRefusal(erin, ref, { ...dust, minimumOut: 1n })
        ).toEqual(EXCEEDED_SLIPPAGE);

        // The same swap with no minimum, as the scripts send theirs
        // (scripts/lib/damm-trades.ts): the program fills it. The base unit
        // is gone, the price moved, and the wrapped-SOL account holds its
        // rent and not a lamport more.
        await send(
          erin,
          ...(await getFundTraderInstructions({
            trader: erin,
            mint: ref.mint,
            lamports: 0n,
          })),
          await getSwapInstruction(ref, {
            trader: erin,
            side: "sell",
            amount: 1n,
          })
        );
        const after = await look(erin.address, ref);
        expect(after.tokens).toBe(bought.after.tokens! - 1n);
        expect(after.vaultTokens).toBe(bought.after.vaultTokens + 1n);
        expect(after.wsol).toBe(tokenAccountRent);
        expect(after.vaultSol).toBe(bought.after.vaultSol);
        expect(after.pool.sqrtPrice < pool.sqrtPrice).toBe(true);
      },
      TIMEOUT_MS
    );

    test(
      "a wallet that holds exactly what tradeCosts says can trade, and with one lamport less it can't",
      async () => {
        const ref = await poolRef(ids.first);
        const amountIn = SOL / 100n;
        const first = tradeCosts({
          side: "buy",
          hasTokenAccount: false,
          hasWsolAccount: false,
          tokenAccountRent,
        });
        expect(first).toEqual({
          needed: TRADE_FEE_LAMPORTS + 2n * tokenAccountRent,
          returned: tokenAccountRent,
        });

        // One lamport short: the simulation fails, and nothing is signed.
        const short = await wallet(amountIn + first.needed - 1n);
        const quote = quoteBuy(
          (await look(short.address, ref)).pool,
          amountIn
        )!;
        const order: Order = {
          side: "buy",
          amountIn,
          minimumOut: minimumOut(quote.amountOut),
          referralAccount: null,
        };
        const refused = await prepare(short, ref, order).catch(
          (error: unknown) => error
        );
        expect(refused).toBeInstanceOf(TransactionSimulationError);
        expect(
          (refused as TransactionSimulationError).logs.join("\n")
        ).toContain("insufficient lamports");

        // Exactly enough: the buy fills, and what is left in the wallet is
        // what came back, the wrapped-SOL account's rent.
        const exact = await wallet(amountIn + first.needed);
        const bought = await trade(exact, ref, "buy", amountIn);
        expect(bought.after.sol).toBe(first.returned);

        // A sale needs the fee and, for as long as the trade runs, the
        // wrapped-SOL account's rent. This wallet holds exactly that now;
        // selling everything, it gets the token account's rent back too.
        const selling = tradeCosts({
          side: "sell",
          hasTokenAccount: true,
          hasWsolAccount: false,
          tokenAccountRent,
        });
        expect(selling).toEqual({
          needed: TRADE_FEE_LAMPORTS + tokenAccountRent,
          returned: tokenAccountRent,
        });
        const everything: Order = {
          side: "sell",
          amountIn: bought.after.tokens!,
          minimumOut: 1n,
          referralAccount: null,
          sellsAll: true,
        };
        // Someone sends the wallet the fee, less a lamport: still short.
        await send(
          bob,
          getTransferInstruction({
            from: bob,
            to: exact.address,
            lamports: TRADE_FEE_LAMPORTS - 1n,
          })
        );
        expect(await balance(exact.address)).toBe(selling.needed - 1n);
        const stillShort = await prepare(exact, ref, everything).catch(
          (error: unknown) => error
        );
        expect(stillShort).toBeInstanceOf(TransactionSimulationError);
        expect(
          (stillShort as TransactionSimulationError).logs.join("\n")
        ).toContain("insufficient lamports");
        // And the last lamport.
        await send(
          bob,
          getTransferInstruction({ from: bob, to: exact.address, lamports: 1n })
        );
        expect(await balance(exact.address)).toBe(selling.needed);
        const sold = await trade(exact, ref, "sell", everything.amountIn, {
          sellsAll: true,
        });
        expect(sold.after.sol).toBe(
          selling.returned + sold.quote.amountOut + tokenAccountRent
        );
      },
      TIMEOUT_MS
    );

    test(
      "wrapped SOL the member already held is unwrapped by the trade: it is in their wallet afterwards, with that account's rent",
      async () => {
        const ref = await poolRef(ids.first);
        const carol = await wallet(10n * SOL);
        const wrapped = SOL / 4n;
        await send(
          carol,
          ...(await getFundTraderInstructions({
            trader: carol,
            mint: ref.mint,
            lamports: wrapped,
          }))
        );
        const before = await look(carol.address, ref);
        expect(before.wsol).toBe(tokenAccountRent + wrapped);
        expect(before.tokens).toBe(0n);
        // Both accounts are there: the trade needs the fee only.
        expect(
          tradeCosts({
            side: "buy",
            hasTokenAccount: true,
            hasWsolAccount: true,
            tokenAccountRent,
          })
        ).toEqual({ needed: TRADE_FEE_LAMPORTS, returned: 0n });
        const made = await trade(carol, ref, "buy", SOL / 10n);
        expect(made.after.wsol).toBeNull();
        expect(made.after.sol).toBe(
          before.sol -
            SOL / 10n -
            TRADE_FEE_LAMPORTS +
            wrapped +
            tokenAccountRent
        );
      },
      TIMEOUT_MS
    );

    test(
      "what tradeCosts leaves out is the wallet's own rent minimum: a fee that would cut into it stops the trade before any program runs",
      async () => {
        const ref = await poolRef(ids.first);
        // A wallet with tokens to sell and a wrapped-SOL account of its own:
        // a sale of them needs the fee and nothing else.
        const dave = await wallet(10n * SOL);
        const bought = await trade(dave, ref, "buy", SOL / 10n);
        await send(
          dave,
          ...(await getFundTraderInstructions({
            trader: dave,
            mint: ref.mint,
            lamports: 0n,
          }))
        );
        expect(
          tradeCosts({
            side: "sell",
            hasTokenAccount: true,
            hasWsolAccount: true,
            tokenAccountRent,
          })
        ).toEqual({ needed: TRADE_FEE_LAMPORTS, returned: 0n });
        const everything: Order = {
          side: "sell",
          amountIn: bought.after.tokens!,
          minimumOut: 1n,
          referralAccount: null,
          sellsAll: true,
        };

        // Solana takes a fee only from a wallet that keeps its rent minimum
        // afterwards, or nothing at all. One lamport short of the minimum
        // and the fee, the wallet holds far more than the sale needs, and
        // the sale still fails in the simulation, with no program's logs.
        const walletRent = await rpc
          .getMinimumBalanceForRentExemption(0n)
          .send();
        const holding = (lamportsHeld: bigint) =>
          writeAccount(RPC!, dave.address, {
            owner: SYSTEM_PROGRAM,
            data: new Uint8Array(0),
            lamports: lamportsHeld,
          });
        await holding(walletRent + TRADE_FEE_LAMPORTS - 1n);
        const refused = await prepare(dave, ref, everything).catch(
          (error: unknown) => error
        );
        expect(refused).toBeInstanceOf(TransactionSimulationError);
        expect((refused as TransactionSimulationError).message).toContain(
          "insufficient funds for rent"
        );
        expect((refused as TransactionSimulationError).logs).toEqual([]);

        // With that lamport it fills: the wallet keeps its minimum, and gets
        // the sale's SOL and both accounts' rent.
        await holding(walletRent + TRADE_FEE_LAMPORTS);
        const sold = await trade(dave, ref, "sell", everything.amountIn, {
          sellsAll: true,
        });
        expect(sold.after.sol).toBe(
          walletRent + sold.quote.amountOut + 2n * tokenAccountRent
        );
        console.log(
          `[e2e] a wallet's own rent minimum is ${walletRent} lamports: with ${walletRent + TRADE_FEE_LAMPORTS - 1n} lamports a sale that needs ${TRADE_FEE_LAMPORTS} fails with "${(refused as TransactionSimulationError).message}"`
        );
      },
      TIMEOUT_MS
    );

    test(
      "a trade that names a referral account which doesn't exist fails, in the simulation and on the chain",
      async () => {
        const ref = await poolRef(ids.first);
        // The treasury's wrapped-SOL account isn't there, so a page names
        // none: every trade above went without.
        expect(await account(referral)).toBeNull();
        expect(await referralAsThePage()).toBeNull();
        const amountIn = 2n * SOL;
        const quote = quoteBuy(
          (await look(alice.address, ref)).pool,
          amountIn
        )!;
        const order: Order = {
          side: "buy",
          amountIn,
          minimumOut: minimumOut(quote.amountOut),
          referralAccount: referral,
        };
        // A browser finds out in the simulation and signs nothing. Sent
        // anyway, the trade costs the fee and changes nothing else. The swap
        // is a buy's fifth instruction.
        const simulated = await simulationRefusal(alice, ref, order);
        expect(simulated).toEqual(ACCOUNT_NOT_INITIALIZED);
        const refused = await expectRefusal(
          alice,
          ref,
          await prepare(alice, ref, order, UNMEASURED_LIMITS),
          { ...ACCOUNT_NOT_INITIALIZED, swapIndex: 4 }
        );
        // A sale that names it fails the same way.
        const held = (await look(alice.address, ref)).tokens!;
        expect(
          await simulationRefusal(alice, ref, {
            side: "sell",
            amountIn: held / 2n,
            minimumOut: 1n,
            referralAccount: referral,
          })
        ).toEqual(ACCOUNT_NOT_INITIALIZED);
        console.log(
          `[e2e] a trade naming a referral account that doesn't exist: the simulation fails with ${JSON.stringify(simulated)}; sent anyway, it fails with ${JSON.stringify(instructionError(refused.err))} and costs ${refused.fee} lamports (${refused.logs.find((line) => line.includes("AnchorError"))})`
        );
      },
      TIMEOUT_MS
    );

    test(
      "the referral account receives a fifth of Meteora's fifth of each fee, and the trader's fill is exactly what it is without it; a trade that names none still fills",
      async () => {
        const ref = await poolRef(ids.first);
        // Anyone may create the account (scripts/create-referral-account.ts).
        await send(
          bob,
          await getCreateAssociatedTokenIdempotentInstructionAsync({
            payer: bob,
            owner: treasury,
            mint: WSOL_MINT_ADDRESS,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          })
        );
        expect(await referralAsThePage()).toBe(referral);
        expect((await look(alice.address, ref)).referral).toBe(0n);

        // The same buy, on the same pool, with the account and without it,
        // each as the node simulates it: the trader receives the same, pays
        // the same fee and leaves the same price, and the positions earn the
        // same. Only Meteora's fifth is divided differently.
        const amountIn = 2n * SOL;
        const quote = quoteBuy(
          (await look(alice.address, ref)).pool,
          amountIn
        )!;
        const order: Order = {
          side: "buy",
          amountIn,
          minimumOut: minimumOut(quote.amountOut),
          referralAccount: referral,
        };
        const named = await simulatedSwap(await prepare(alice, ref, order));
        const unnamed = await simulatedSwap(
          await prepare(alice, ref, { ...order, referralAccount: null })
        );
        const meteora = quote.feeLamports / 5n;
        expect(unnamed).toMatchObject({
          hasReferral: false,
          outputAmount: quote.amountOut,
          nextSqrtPrice: quote.nextSqrtPrice,
          claimingFee: quote.feeLamports - meteora,
          protocolFee: meteora,
          referralFee: 0n,
        });
        expect(named).toEqual({
          ...unnamed,
          hasReferral: true,
          protocolFee: meteora - meteora / 5n,
          referralFee: meteora / 5n,
        });

        // The buy itself, as a page sends it now: it names the account, fills
        // exactly as quoted, and the account has its share.
        const bought = await trade(alice, ref, "buy", amountIn);
        expect(bought.order).toEqual(order);
        expect(bought.quote).toEqual(quote);
        expect(bought.result.events).toEqual([named]);
        expect(bought.after.referral).toBe(meteora / 5n);
        console.log(
          `[e2e] the referral share of a buy for ${sol(amountIn)}: the fee was ${quote.feeLamports} lamports, Meteora's fifth ${meteora}; the referral account received ${named.referralFee} of it and Meteora kept ${named.protocolFee}; the positions earned ${named.claimingFee}. Without the account: Meteora ${unnamed.protocolFee}, the positions ${unnamed.claimingFee}, the trader ${unnamed.outputAmount} base units either way`
        );

        // A sale pays the share too, in wrapped SOL as well.
        const sold = await trade(alice, ref, "sell", bought.quote.amountOut);
        const [saleEvent] = sold.result.events;
        expect(saleEvent.referralFee).toBe(sold.quote.feeLamports / 5n / 5n);
        expect(saleEvent.referralFee > 0n).toBe(true);
        expect(sold.after.referral).toBe(
          bought.after.referral! + saleEvent.referralFee
        );

        // A trade that names none still fills, for the same: the whole
        // fifth stays with Meteora, and the account receives nothing.
        const plain = await trade(alice, ref, "buy", amountIn, {
          referralAccount: null,
        });
        expect(plain.result.events[0]).toMatchObject({
          hasReferral: false,
          referralFee: 0n,
          protocolFee: plain.quote.feeLamports / 5n,
        });
        expect(plain.after.referral).toBe(sold.after.referral);
      },
      TIMEOUT_MS
    );

    test(
      "the token's own owner can trade it like anyone: the program fills their buy and their sale",
      async () => {
        const ref = await poolRef(ids.first);
        const owner = signerOf(ids.first);
        expect((await tokenState(ids.first)).owner).toBe(owner.address);
        await airdrop(owner.address);
        const bought = await trade(owner, ref, "buy", SOL / 2n);
        expect(bought.after.tokens).toBe(bought.quote.amountOut);
        const sold = await trade(owner, ref, "sell", bought.quote.amountOut, {
          sellsAll: true,
        });
        expect(sold.after.tokens).toBeNull();
        console.log(
          `[e2e] the token's owner bought ${bought.quote.amountOut} base units of their own token for ${sol(SOL / 2n)} and sold them for ${sol(sold.quote.amountOut)}: the program fills both`
        );
      },
      TIMEOUT_MS
    );

    test(
      "after a pull the pool is at its minimum: nothing can be sold into it, and maxSellTokens says so; after the next buy the program takes exactly that many",
      async () => {
        const ref = await poolRef(ids.pulled);
        // A holder buys, the owner pulls.
        const held = (await trade(alice, ref, "buy", 2n * SOL)).after.tokens!;
        // The owner pays the pull's fee (step 10, part 6): their wallet holds
        // some SOL first, as an owner's normally does.
        await airdrop(walletOf(ids.pulled));
        await pull(ids.pulled);
        const pulled = await look(alice.address, ref);
        expect(pulled.pool.sqrtPrice).toBe(pulled.pool.sqrtMinPrice);
        expect(pulled.tokens).toBe(held);

        // The holder has their tokens, and no sale of any size has a quote.
        expect(maxSellTokens(pulled.pool)).toBe(0n);
        for (const tokens of [1n, 1_000_000n, held])
          expect(quoteSell(pulled.pool, tokens)).toBeNull();
        // A page offers no sale. One sent anyway is refused by the program,
        // whatever its size: in the simulation, and on the chain.
        const order: Order = {
          side: "sell",
          amountIn: held,
          minimumOut: 1n,
          referralAccount: await referralAsThePage(),
        };
        for (const amountIn of [1n, 1_000_000n, held])
          expect(
            await simulationRefusal(alice, ref, { ...order, amountIn })
          ).toMatchObject(PRICE_RANGE_VIOLATION);
        const refused = await expectRefusal(
          alice,
          ref,
          await prepare(alice, ref, order, UNMEASURED_LIMITS),
          { ...PRICE_RANGE_VIOLATION, swapIndex: 1 }
        );
        console.log(
          `[e2e] at the pool's minimum a sale of ${held} base units is refused with ${JSON.stringify(anchorError(refused.logs))}, ${JSON.stringify(instructionError(refused.err))}`
        );

        // A buy still fills, at the starting fee again; and then the pool
        // takes a sale: at most what maxSellTokens says.
        const bought = await trade(bob, ref, "buy", SOL);
        expect(bought.quote.feeNumerator).toBe(15_000_000n);
        const most = maxSellTokens(bought.after.pool);
        expect(most > 0n && most < held).toBe(true);
        expect(quoteSell(bought.after.pool, most + 1n)).toBeNull();
        expect(
          await simulationRefusal(alice, ref, {
            ...order,
            amountIn: most + 1n,
          })
        ).toMatchObject(PRICE_RANGE_VIOLATION);
        const sold = await trade(alice, ref, "sell", most);
        // It took the price back to the minimum, or as close above it as a
        // sale can end, and nothing more can be sold.
        expect(sold.after.pool.sqrtPrice >= sold.after.pool.sqrtMinPrice).toBe(
          true
        );
        expect(maxSellTokens(sold.after.pool)).toBe(0n);
        console.log(
          `[e2e] after a buy for ${sol(SOL)} the most that could be sold was ${most} base units, for ${sol(sold.quote.amountOut)}; one more was refused. The price then stood ${sold.after.pool.sqrtPrice - sold.after.pool.sqrtMinPrice} above the minimum of ${sold.after.pool.sqrtMinPrice}`
        );
      },
      TIMEOUT_MS
    );

    test(
      "a trade made by the page's own code still fills when someone else's buy lands between its simulation and its landing: its limits leave room for a pool that has moved",
      async () => {
        const ref = await poolRef(ids.pulled);
        const trader = await wallet(2n * SOL);
        const walletMinimum = BigInt(
          await rpc.getMinimumBalanceForRentExemption(0n).send()
        );
        // What the member sees and presses: a buy for 0.005 SOL, for at
        // least 2.5% less than the quote on their screen.
        const seen = await look(trader.address, ref);
        const amountIn = SOL / 200n;
        const seenQuote = quoteBuy(seen.pool, amountIn);
        if (!seenQuote) throw new Error("no quote: the pool wouldn't fill it");
        const order = {
          side: "buy" as const,
          amountIn,
          minimumOut: minimumOut(seenQuote.amountOut),
        };

        /** What happened while the wallet was asked to sign. */
        let between:
          | Promise<{
              limits: { computeUnits?: number; loadedData?: number };
              simulated: { computeUnits: bigint; loadedData: number | null };
              before: Look;
            }>
          | undefined;
        const outcome = await makeTrade(
          {
            reader: createTradeChainReader(RPC!),
            network: createTradeNetwork(RPC!),
            // The member's wallet, as Turnkey signs for it. Before it
            // signs, someone else's buy lands: the pool the trade was
            // simulated on is no longer the pool it will run on.
            sign: async (address, bytes) => {
              const transaction = getTransactionDecoder().decode(bytes);
              between = (async () => {
                expect(address).toBe(trader.address);
                const message = decompileTransactionMessage(
                  getCompiledTransactionMessageDecoder().decode(
                    transaction.messageBytes
                  )
                );
                // What this very transaction uses on the pool as it
                // stands: what the page's own simulation measured.
                const { value } = await rpc
                  .simulateTransaction(
                    getBase64Decoder().decode(
                      bytes
                    ) as Base64EncodedWireTransaction,
                    { ...atConfirmed, encoding: "base64", sigVerify: false }
                  )
                  .send();
                expect(value.err).toBeNull();
                await trade(bob, ref, "buy", SOL / 100n);
                return {
                  limits: {
                    computeUnits:
                      getTransactionMessageComputeUnitLimit(message),
                    loadedData:
                      getTransactionMessageLoadedAccountsDataSizeLimit(message),
                  },
                  simulated: {
                    computeUnits: BigInt(value.unitsConsumed ?? 0n),
                    loadedData: value.loadedAccountsDataSize ?? null,
                  },
                  before: await look(trader.address, ref),
                };
              })();
              await between;
              const signature = await signBytes(
                trader.keyPair.privateKey,
                new Uint8Array(transaction.messageBytes)
              );
              return new Uint8Array(
                getTransactionEncoder().encode({
                  ...transaction,
                  signatures: {
                    ...transaction.signatures,
                    [trader.address]: signature,
                  },
                })
              );
            },
          },
          {
            programId: BENCH_PROGRAM_ADDRESS,
            number: members.get(ids.pulled)!.tokenNumber,
            token: ref,
            wallet: trader.address,
            treasury,
            rents: { tokenAccount: tokenAccountRent, wallet: walletMinimum },
            ownToken: false,
            order,
            words: { atLeast: sol, atMost: sol },
          }
        ).then(
          (signature) => ({ signature }),
          (error: unknown) => ({ error })
        );
        // What went wrong in between, if anything did, is the test's own
        // failure, not a trade that "wasn't signed".
        if (!between) throw new Error("the trade never reached the wallet");
        const { limits, simulated, before } = await between;
        if (!("signature" in outcome)) throw outcome.error;

        // The limits the page set: what the simulation used, with the
        // headroom Bench's other transactions take.
        expect(limits.computeUnits).toBe(
          computeUnitBudget(Number(simulated.computeUnits))
        );
        if (simulated.loadedData !== null)
          expect(limits.loadedData).toBe(
            loadedDataBudget(simulated.loadedData)
          );

        // It landed behind the other buy and filled: exactly as the pool
        // quoted when it ran, for the minimum the member saw.
        const result = await landed(outcome.signature);
        const after = await look(trader.address, ref);
        expect(before.pool.sqrtPrice > seen.pool.sqrtPrice).toBe(true);
        const quote = quoteBuy(before.pool, amountIn);
        if (!quote) throw new Error("no quote: the pool wouldn't fill it");
        expect(quote.amountOut < seenQuote.amountOut).toBe(true);
        expectFill(
          { ...order, referralAccount: await referralAsThePage() },
          quote,
          before,
          after,
          result
        );
        expect(result.computeUnits <= BigInt(limits.computeUnits!)).toBe(true);
        console.log(
          `[e2e] a buy through the page's own code: simulated at ${simulated.computeUnits} compute units, sent with a limit of ${limits.computeUnits}, and used ${result.computeUnits} behind someone else's buy (${result.computeUnits - simulated.computeUnits} more than simulated)`
        );
      },
      TIMEOUT_MS
    );

    test(
      "every trade was a version 1 transaction that cost its trader 5,000 lamports, filled or refused",
      async () => {
        expect(landedTrades.length).toBeGreaterThan(30);
        for (const made of landedTrades) {
          expect(made.version).toBe(1);
          expect(made.fee).toBe(TRADE_FEE_LAMPORTS);
        }
        const failed = landedTrades.filter((made) => made.err !== null);
        expect(failed.length).toBe(4);
        expect([...measured.keys()].sort()).toEqual([
          "a first buy",
          "a later buy",
          "a sale",
          "a sale of everything",
        ]);
        console.log(
          `[e2e] ${landedTrades.length} trades landed, ${failed.length} of them refused by the program; ${[
            ...measured,
          ]
            .map(
              ([name, { computeUnits, bytes }]) =>
                `${name}: ${computeUnits} compute units, ${bytes} bytes`
            )
            .join("; ")}`
        );
      },
      TIMEOUT_MS
    );
  }
);
