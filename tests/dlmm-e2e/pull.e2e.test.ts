/**
 * Fee claims and the pull of a token on Meteora DLMM Pro, end to end on the
 * DLMM Pro surfnet (helpers.ts), through Bench's own code as the owner's
 * browser and Bench's routes run it: the page's read of the chain, the
 * passkey, the wallet's signature, Bench's relays.
 *
 * - The admin names the treasury, which brings the program's fee account
 *   up to its rent.
 * - The pull after a buy, from a wallet holding just its rent and the
 *   pull's fee, which the owner pays: one request to Bench, exactly what
 *   "trusted with" said, the owner's half of the fees and what waited;
 *   Bench's payer ends with what it had; the price is on the floor. A
 *   second pull at once finds the floor. The same approval doesn't work
 *   twice, and after another buy the owner pulls again.
 * - Nobody else can put liquidity into a token's pool, so no pull's sale
 *   ever stops above the floor and no restart is ever owed: DLMM Pro
 *   refuses a stranger's position.
 * - Lamports anyone sent beforehand to the four addresses whose rent Bench's
 *   payer lends: the payer ends higher by exactly what they spared it, and
 *   the relay takes the pull (the rule run 3 measured in LiteSVM, here on a
 *   validator, through the relay's own check).
 * - Dust: a position holding less than the pull's order needs stays.
 * - A claim pays exactly what the owner's page showed, with one signature
 *   and no passkey, and leaves the market as it was. Bench refuses the
 *   claims that can't pay before anything is signed, the same claim sent
 *   again, and a claim relayed for another member.
 * - Bench's collection for any amount takes its half and leaves the
 *   owner's in the token's SOL vault, for their next claim or pull.
 * - The settle job forwards what has collected to the treasury, and
 *   collects where Bench's half has reached 0.01 SOL: a dry run of either
 *   sends nothing.
 * - A pool DLMM Pro opened (its mark written with a surfnet cheat code)
 *   after Bench collected: the owner's half waits, and their claim through
 *   the page and the relay pays exactly that without touching the pool;
 *   then claims have ended, and the pull stays ended.
 * - A pool Meteora paused, with DLMM Pro's own `set_pool_status` signed by a
 *   stand-in operator, in each state (swaps off, adding off, both): trades
 *   stop while swaps are off, the pull in every state ("trusted with" 0, and
 *   the owner's page says the pool is paused); the owner's claim and Bench's
 *   collection go on; switched on again, the page offers the pull, and it
 *   lands on the floor.
 * - Run 4's second half: whether the surfnet cuts a pull's log.
 * - What Bench's program did on three tokens is read back and every pull
 *   is watched (app/lib/server/token-events.ts, pull-watch.ts): each pull,
 *   claim and collection with the amounts of its own event, the same
 *   whether a slot is read transaction by transaction or as its block; no
 *   SOL taken out before the pulls nobody sold into; Bench's own claims and
 *   collections accounted for; a holder's sale placed just before a pull
 *   found; and the job that does both (`npm run index-tokens`) not ok until
 *   that pull is settled. One transaction that collects for two tokens is
 *   read for both.
 * - Every transaction is version 1; a pull is the passkey's check and the
 *   pull itself, a claim the claim alone.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/pull.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase58Encoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type KeyPairSigner,
  type ReadonlyUint8Array,
  type Signature,
  type Base64EncodedWireTransaction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  FEES_CLAIMED_EVENT_DISCRIMINATOR,
  FEES_COLLECTED_EVENT_DISCRIMINATOR,
  fetchGlobal,
  findBenchFeesPda,
  findGlobalPda,
  findTokenStatePda,
  getFeesClaimedEventDecoder,
  getFeesCollectedEventDecoder,
  getPulledEventDecoder,
  getSetTreasuryInstructionAsync,
  PULLED_EVENT_DISCRIMINATOR,
  type FeesClaimedEvent,
  type FeesCollectedEvent,
  type PulledEvent,
} from "@/app/generated/bench";
import { tradeErrorMessageOn } from "@/app/lib/amm/trade-errors";
import { getTradeInstructionsFor } from "@/app/lib/amm/trade-instructions";
import { maxSellTokensOn, quoteSellOn } from "@/app/lib/amm/trade";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "@/app/lib/chain/transactions";
import {
  createFeeChainReader,
  loadClaimable,
  type Claimable,
} from "@/app/lib/claim-fees/chain";
import {
  claimFees,
  ClaimFeesRequestError,
  type AskedClaim,
  type ClaimFeesOutcome,
} from "@/app/lib/claim-fees/client";
import { decodeDlmmPool, DLMM_POOL_HEADER_SIZE } from "@/app/lib/dlmm/accounts";
import {
  dlmmPoolAccountsOf,
  findDlmmOrderAddresses,
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "@/app/lib/dlmm/bench-addresses";
import { buildDlmmCollectFeesInstruction } from "@/app/lib/dlmm/claim";
import { benchPoolOf, type DlmmBenchPool } from "@/app/lib/dlmm/pool";
import {
  DLMM_INVALID_ACTIVATION_ACCESS,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "@/app/lib/dlmm/program";
import { getDlmmSwapInstruction } from "@/app/lib/dlmm/swap";
import {
  claimBoxOf,
  claimRefusalText,
  myTokenOf,
  pullBoxOf,
} from "@/app/lib/my-token/screen";
import { findPullAccounts } from "@/app/lib/pull/accounts";
import {
  createPullChainReader,
  loadPullInput,
  readPullKeysState,
  type PullReadiness,
} from "@/app/lib/pull/chain";
import {
  pullLiquidity,
  PullRequestError,
  type PullOutcome,
  type PullPageConfig,
} from "@/app/lib/pull/client";
import { PULL_FEE_LAMPORTS } from "@/app/lib/pull/transactions";
import { createChainHistory } from "@/app/lib/server/chain-history";
import {
  handleClaimFeesPrepare,
  handleClaimFeesRelay,
  type ClaimFeesHandlerDependencies,
} from "@/app/lib/server/claim-fees-handlers";
import { prepareClaimFees } from "@/app/lib/server/claim-fees-relay";
import { createClaimFeesRpc } from "@/app/lib/server/claim-fees-runtime";
import { indexTokens } from "@/app/lib/server/index-tokens";
import {
  createIndexDependencies,
  readFinalizedVaults,
} from "@/app/lib/server/index-tokens-runtime";
import { readLaunchRecord } from "@/app/lib/server/launch-chain";
import { settleSales } from "@/app/lib/server/launcher";
import { createSettleDependencies } from "@/app/lib/server/launcher-runtime";
import { readMarketSnapshot } from "@/app/lib/server/market-chain";
import {
  benchEventsOf,
  benchInstructionsAt,
  readBenchActions,
} from "@/app/lib/server/program-actions";
import { handlePullRelay } from "@/app/lib/server/pull-handler";
import {
  createPullRpc,
  createPullSubmitter,
} from "@/app/lib/server/pull-runtime";
import {
  COLLECT_MIN_LAMPORTS,
  collectFees,
  readCollectableFees,
  SWEEP_MIN_LAMPORTS,
} from "@/app/lib/server/pull-upkeep";
import { checkPull, pullVerdict } from "@/app/lib/server/pull-watch";
import { createAccountReader } from "@/app/lib/server/token-chain";
import { syncTokenEvents } from "@/app/lib/server/token-events";
import { readFinalizedLaunch } from "@/app/lib/server/token-events-runtime";
import { createMemoryTokenEventStore } from "@/app/lib/server/token-events-store";
import { createTradeChainReader, loadTradeState } from "@/app/lib/trade/chain";
import {
  findTradeWsolAccount,
  findTraderAccounts,
  newTradeWsolSeed,
  wrapTradeSwap,
} from "@/app/lib/trade/instructions";
import { checkTrade } from "@/app/lib/trade/plan";
import { DEFAULT_SLIPPAGE_BPS, minimumOut } from "@/app/lib/trade/quote";
import { TradeSendError } from "@/app/lib/trade/send";
import {
  createTrustedSaleChain,
  type FetchLike,
} from "@/app/lib/trusted-sale/client";
import dlmmInterface from "../../anchor/idls/dlmm_pro.json";
import { failedNames } from "../../scripts/lib/dlmm-devnet";
import {
  customErrorAt,
  getOutsidePositionInstruction,
  outsideRefusalChecks,
} from "../../scripts/lib/dlmm-devnet-pull";
import {
  DLMM_OPERATOR_SETS_POOL_STATUS,
  setDlmmPoolStatus,
  writeAccount,
  writeDlmmStandInOperator,
} from "../../scripts/lib/surfnet";
import {
  createDlmmWorld,
  RPC,
  SOL,
  TIMEOUT_MS,
  type DlmmWorld,
} from "./helpers";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** Where DLMM Pro marks that the pool's access rule reached its target (app/lib/dlmm/pool.ts: dlmmPoolOpened). */
const OPENED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;
/** The pool's status, what Meteora's operators switched off (app/lib/dlmm/accounts.ts: `poolStatus`, a u16). */
const POOL_STATUS_AT = 566;
/**
 * The least a transfer can leave at a new address (an empty account's rent)
 * and an SPL Token account's rent (what Bench's payer lends for the pull's
 * wrapped-SOL account), as this chain charges them: read in `beforeAll`.
 * The surfnet charges what devnet and mainnet do, 5,080 lamports a byte;
 * LiteSVM, where run 3 measured the rule, the older 6,960.
 */
let LEAST = 0n;
let WSOL_RENT = 0n;
/** A trade's own wrapped-SOL account, as the page draws one: a new seed, and a token account's rent (the second review's H-04). */
const ownWsol = () => ({ seed: newTradeWsolSeed(), rent: WSOL_RENT });
/** Anchor's tag in front of an event a program writes by calling itself. */
const EVENT_TAG = Uint8Array.from([
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
]);
/** A claim's fee: Bench's payer's signature and the owner's, with no priority fee. */
const CLAIM_FEE = 10_000n;
/** The technical minimum per deposit (0.001 SOL): the smallest sale there is. */
const MIN_DEPOSIT = 1_000_000n;
/**
 * DLMM Pro's instructions by the first 8 bytes of their data, from its
 * interface file: for the calls Bench's program makes into it.
 */
const DLMM_INSTRUCTIONS = (
  dlmmInterface as unknown as {
    instructions: { name: string; discriminator: number[] }[];
  }
).instructions;

const world: DlmmWorld = RPC
  ? await createDlmmWorld("pull")
  : (null as unknown as DlmmWorld);

describe.skipIf(!RPC)("a token on DLMM Pro: fee claims and the pull", () => {
  let origin = "";
  /** The program's account that Bench's half of the fees collects in. */
  let benchFees: Address;
  const passkeys = new Map<
    string,
    { assert: (challenge: Uint8Array) => Promise<unknown> }
  >();
  /** Every pull this file's relay handed to the cluster, with its owner, in the order they went. */
  const submitted: { owner: string; signature: Signature }[] = [];
  /** Every pull that landed here, in the order they landed. */
  const landedPulls: Signature[] = [];
  /** How many claims this file's relay handed to the cluster. */
  let claimsSubmitted = 0;
  /** A pull as an owner's browser sent it to Bench, and a claim as an owner signed it, each with that owner's wallet: the last test says what each is made of. */
  let aPull: { wire: string; owner: Address } | undefined;
  let aClaim: { wire: string; owner: Address } | undefined;

  beforeAll(async () => {
    await world.prepare();
    LEAST = await world.rpc.getMinimumBalanceForRentExemption(0n).send();
    WSOL_RENT = await world.rpc.getMinimumBalanceForRentExemption(165n).send();
    const settings = (
      await fetchGlobal(
        world.rpc,
        (await findGlobalPda())[0],
        world.atConfirmed
      )
    ).data;
    origin = new TextDecoder().decode(
      Uint8Array.from(settings.passkeyOrigin).subarray(
        0,
        settings.passkeyOriginLen
      )
    );
    [benchFees] = await findBenchFeesPda();
  }, TIMEOUT_MS);

  /** An owner's launched token, its passkey kept for their pulls. */
  async function launchedToken(label: string, deposits: readonly bigint[]) {
    const token = await world.launched(label, deposits);
    passkeys.set(token.owner, token.passkey as never);
    return token;
  }

  /** What every page loads: public values only. No Jito on a surfnet, so no tip. */
  const pageConfig = (): PullPageConfig => ({
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer: world.payer.address,
    rpId: new URL(origin).hostname,
    origin,
    tip: null,
  });

  /** What the owner's page has loaded from the chain. */
  const page = (ownerId: string) =>
    loadPullInput(
      createPullChainReader(RPC!),
      pageConfig(),
      world.walletOf(ownerId)
    );

  /**
   * Bench, as the owner's browser reaches it: `POST /api/pull/relay`, wired
   * as for a cluster without Jito. `posted` is told what the browser sent
   * (the transaction, and the whole body with its block height),
   * and every pull the relay hands to the cluster is noted (`submitted`).
   */
  const benchPulls =
    (
      ownerId: string,
      posted?: (transaction: string, body: string) => void
    ): FetchLike =>
    async (path, init) => {
      posted?.(
        (JSON.parse(String(init.body)) as { transaction: string }).transaction,
        String(init.body)
      );
      const pullRpc = createPullRpc(RPC!);
      const submitter = createPullSubmitter("plain", pullRpc);
      return handlePullRelay(new Request(new URL(path, origin), init), {
        sameOrigin: () => true,
        sessionUser: async () => ({ id: ownerId, xUserId: "x" }),
        isNetworkMember: async () => true,
        allow: () => true,
        dependencies: async () => ({
          accounts: createAccountReader(RPC!),
          memberWallet: async (id) => world.walletOf(id),
          allow: () => true,
          benchPayer: world.payer,
          rpc: pullRpc,
          submitter: {
            submit: async (submission) => {
              submitted.push({
                owner: ownerId,
                signature: submission.signature,
              });
              return submitter.submit(submission);
            },
          },
          tip: false,
        }),
      });
    };

  /**
   * The owner's page as it read the chain just before their pool was
   * paused: the pool's status as it was then, nothing switched off, and
   * everything else as it is now. The page reads every 20 seconds, so a pull
   * from such a read can reach Bench while the pool is paused.
   */
  const pageBeforePause =
    (pool: Address) =>
    (ownerId: string): Promise<PullReadiness> => {
      const reader = createPullChainReader(RPC!);
      return loadPullInput(
        {
          ...reader,
          async account(at) {
            const found = await reader.account(at);
            if (at !== pool || !found) return found;
            const data = Uint8Array.from(found.data);
            data.fill(0, POOL_STATUS_AT, POOL_STATUS_AT + 2);
            return { ...found, data };
          },
        },
        pageConfig(),
        world.walletOf(ownerId)
      );
    };

  /** What the owner's page shows in its pull box, from a read of it ("trusted with" as the market has it). */
  async function pullBox(
    ownerId: string,
    mint: Address,
    loaded: PullReadiness
  ) {
    const at = Date.now();
    return pullBoxOf({
      view: myTokenOf(loaded, Number(world.clock)),
      readiness: loaded,
      loadedAt: at,
      nowMs: at,
      trustedLamports: await trustedWith(ownerId, mint),
      // Read just now, after any pull: never an answer from before one.
      marketPulls: null,
      prepared: true,
    });
  }

  /**
   * The owner pulls from `loaded`, what their page read: passkey, wallet,
   * then Bench. The approval's expiry follows the surfnet's clock as the
   * page read it, whatever the machine's clock says.
   */
  async function pullWith(
    ownerId: string,
    loaded: PullReadiness,
    posted?: (transaction: string, body: string) => void
  ): Promise<PullOutcome> {
    if (loaded.status !== "ready")
      throw new Error(`the page has no pull ready: ${loaded.status}`);
    await world.tick();
    return await pullLiquidity(loaded.input, {
      approve: ({ challenge }) =>
        passkeys.get(ownerId)!.assert(challenge) as never,
      signTransaction: (wire) => world.signAsMember(ownerId, wire),
      fetch: benchPulls(ownerId, posted),
    });
  }

  /** The owner pulls from what their page loads now (or `read` says it loaded). */
  const pullFrom = async (
    ownerId: string,
    read: (ownerId: string) => Promise<PullReadiness> = page,
    posted?: (transaction: string, body: string) => void
  ): Promise<PullOutcome> => pullWith(ownerId, await read(ownerId), posted);

  /** A pull that must land: its signature. */
  async function pull(
    ownerId: string,
    posted?: (transaction: string, body: string) => void
  ): Promise<Signature> {
    const outcome = await pullFrom(ownerId, page, posted);
    if (outcome.status !== "landed")
      throw new Error(`the pull didn't land: ${JSON.stringify(outcome)}`);
    const signature = outcome.signature as Signature;
    world.sent.push(signature);
    landedPulls.push(signature);
    return signature;
  }

  /** The owner's wallet holding exactly what a pull needs it to: its rent minimum and the fee. */
  async function fundForPull(ownerId: string) {
    await writeAccount(RPC!, world.walletOf(ownerId), {
      owner: SYSTEM_PROGRAM,
      data: new Uint8Array(0),
      lamports: LEAST + PULL_FEE_LAMPORTS,
    });
  }

  /** A landed transaction as the surfnet keeps it. */
  async function transactionOf(signature: Signature) {
    const found = await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send();
    if (!found?.meta) throw new Error("the transaction isn't served");
    return found;
  }

  /**
   * The events Bench's program wrote in a landed transaction, read here the
   * test's own way, each from its discriminator on. The program writes an
   * event of a DLMM Pro instruction by calling itself, never into the log,
   * which the node cuts for a pull: among the instructions other programs
   * called, each such call is the program's own, its data Anchor's event
   * tag, then the event.
   */
  async function ownEvents(signature: Signature): Promise<Uint8Array[]> {
    const landed = await transactionOf(signature);
    const keys = (
      landed.transaction.message as unknown as { accountKeys: Address[] }
    ).accountKeys;
    // In the "json" encoding: each call's program by its index, its data in base58.
    const inners = (landed.meta!.innerInstructions ?? []) as unknown as {
      instructions: { programIdIndex: number; data: string }[];
    }[];
    return inners.flatMap((inner) =>
      inner.instructions
        .filter(
          ({ programIdIndex }) => keys[programIdIndex] === BENCH_PROGRAM_ADDRESS
        )
        .map(({ data }) => new Uint8Array(getBase58Encoder().encode(data)))
        .filter((data) => EVENT_TAG.every((byte, at) => data[at] === byte))
        .map((data) => data.subarray(EVENT_TAG.length))
    );
  }

  /** The one event with this discriminator that a transaction wrote for `mint`. */
  async function eventOf<T extends { mint: Address }>(
    signature: Signature,
    mint: Address,
    discriminator: ReadonlyUint8Array,
    decoder: { decode(bytes: Uint8Array): T }
  ): Promise<T> {
    const found = (await ownEvents(signature))
      .filter((bytes) => discriminator.every((byte, at) => bytes[at] === byte))
      .map((bytes) => decoder.decode(bytes))
      .filter((event) => event.mint === mint);
    if (found.length !== 1)
      throw new Error(`expected one event, found ${found.length}`);
    return found[0];
  }
  const pulledEvent = (signature: Signature, mint: Address) =>
    eventOf<PulledEvent>(
      signature,
      mint,
      PULLED_EVENT_DISCRIMINATOR,
      getPulledEventDecoder()
    );
  const feesClaimedEvent = (signature: Signature, mint: Address) =>
    eventOf<FeesClaimedEvent>(
      signature,
      mint,
      FEES_CLAIMED_EVENT_DISCRIMINATOR,
      getFeesClaimedEventDecoder()
    );
  const feesCollectedEvent = (signature: Signature, mint: Address) =>
    eventOf<FeesCollectedEvent>(
      signature,
      mint,
      FEES_COLLECTED_EVENT_DISCRIMINATOR,
      getFeesCollectedEventDecoder()
    );

  /**
   * DLMM Pro's instructions that a landed transaction's own instructions
   * called, by their names in its interface file, in the order they ran.
   * Its events, which it writes by calling itself, are left out.
   */
  async function dlmmCallsOf(signature: Signature): Promise<string[]> {
    const { instructions } = await world.watch(signature);
    return (instructions ?? [])
      .filter(
        ({ programAddress, data }) =>
          programAddress === DLMM_PRO_PROGRAM_ADDRESS &&
          !EVENT_TAG.every((byte, at) => data[at] === byte)
      )
      .map(
        ({ data }) =>
          DLMM_INSTRUCTIONS.find(({ discriminator }) =>
            discriminator.every((byte, at) => data[at] === byte)
          )?.name ?? "unknown"
      );
  }

  /** What Bench's sender and close relay handed to the cluster from `before` on. */
  const sentSince = (before: ReadonlySet<Signature>) =>
    [...world.seen].filter((signature) => !before.has(signature));

  /** Among `signatures`, the transaction that wrote this event for `mint`; undefined if none did. */
  async function sentWith<T>(
    signatures: readonly Signature[],
    read: (signature: Signature, mint: Address) => Promise<T>,
    mint: Address
  ): Promise<{ signature: Signature; event: T } | undefined> {
    for (const signature of signatures) {
      const event = await read(signature, mint).catch(() => undefined);
      if (event) return { signature, event };
    }
    return undefined;
  }

  /** The settle job, as `npm run settle-sales` runs it: its report, and what it handed to the cluster. */
  async function settle(mode: "run" | "dry-run") {
    const lines: string[] = [];
    const before = new Set(world.seen);
    await world.tick();
    const report = await settleSales(
      {
        ...(await createSettleDependencies({
          benchPayer: world.payer,
          rpcUrl: RPC!,
          trustLevels: world.levels,
          print: (line) => lines.push(line),
        })),
        sender: world.sender(),
        now: () => world.clock,
      },
      mode === "run" ? { mode, maxLamports: SOL } : { mode }
    );
    console.log(lines.map((line) => `[dlmm-e2e] ${line}`).join("\n"));
    return { report, jobSent: sentSince(before) };
  }

  /** The treasury the settings name now: where the settle job forwards Bench's share. */
  const treasuryNow = async (): Promise<Address> =>
    (
      await fetchGlobal(
        world.rpc,
        (await findGlobalPda())[0],
        world.atConfirmed
      )
    ).data.treasury;

  /**
   * The settle job forwards from SWEEP_MIN_LAMPORTS (1 SOL since
   * 2026-12-04), more than a test's own trades bring Bench. This sends the
   * program's fee account what it lacks of that, as fees collected earlier
   * would have, so a run forwards whatever the test adds: the tests that
   * forward don't depend on what the files before them left there.
   */
  async function feesUpToTheSweep() {
    const short =
      SWEEP_MIN_LAMPORTS - ((await world.balance(benchFees)) - LEAST);
    if (short <= 0n) return;
    const someone = await world.trader(short / SOL + 1n);
    await world.send(someone, world.transfer(someone, benchFees, short));
  }

  /**
   * The token's market as the chain holds it: the pool read as Bench's with
   * the program's position in it, what the pool's two accounts hold, the
   * tokens in Bench's vault, and the lamports in the token's SOL vault.
   */
  async function market(ownerId: string, mint: Address) {
    const { record, pool } = await world.dlmmPool(mint);
    if (!pool) throw new Error("the pool doesn't read as Bench's");
    const bench = await findDlmmTokenAccounts({
      owner: world.walletOf(ownerId),
      mint,
    });
    return {
      record,
      pool,
      poolTokens: (await world.tokenAccount(record.reserveX))?.amount ?? 0n,
      poolSol: (await world.tokenAccount(record.reserveY))?.amount ?? 0n,
      vault: (await world.tokenAccount(bench.tokenVault))?.amount ?? 0n,
      saleVault: await world.balance(bench.saleVault),
      accounts: bench,
    };
  }

  /** "Trusted with" as the market's snapshot has it (app/lib/server/market-chain.ts). */
  async function trustedWith(ownerId: string, mint: Address): Promise<bigint> {
    const { number } = await world.tokenState(ownerId);
    const snapshot = await readMarketSnapshot({
      reader: createAccountReader(RPC!),
      listLiveTokens: async () => [{ number, mint }],
    });
    expect(snapshot.leftOut).toBe(0);
    return snapshot.tokens[0].trustedWithLamports;
  }

  /** The pool's accounts as the owner's page read them with the rest: every readiness of a live token carries them. */
  async function pageDlmm(ownerId: string): Promise<DlmmPoolAccounts> {
    const loaded = await page(ownerId);
    if (loaded.status === "ready") return loaded.input.dlmm;
    if (
      loaded.status === "no-pull-keys" ||
      loaded.status === "pool-opened" ||
      loaded.status === "pool-paused"
    )
      return loaded.dlmm;
    throw new Error(`the page read no pool's accounts: ${loaded.status}`);
  }

  /** What a claim would pay, as the owner's page reads it. */
  async function claimable(ownerId: string, mint: Address): Promise<Claimable> {
    const { record } = await world.dlmmPool(mint);
    const found = await loadClaimable(
      createFeeChainReader(RPC!),
      BENCH_PROGRAM_ADDRESS,
      {
        owner: world.walletOf(ownerId),
        mint,
        pool: record.pool,
        dlmm: await pageDlmm(ownerId),
      }
    );
    if (!found) throw new Error("the claim can't be read");
    return found;
  }

  /**
   * Where the member's browser reads Bench's payer for a claim (the second
   * review's H-37): the program's settings, through its own RPC.
   */
  const claimChain = () => createTrustedSaleChain(createPullChainReader(RPC!));

  /** Bench's claim routes as the owner's browser reaches them; every claim the relay hands to the cluster is counted. */
  const benchClaims =
    (memberId: string): FetchLike =>
    async (path, init) => {
      const claimRpc = createClaimFeesRpc(RPC!);
      const deps: ClaimFeesHandlerDependencies = {
        sameOrigin: () => true,
        sessionUser: async () => ({ id: memberId, xUserId: "x" }),
        isNetworkMember: async () => true,
        allow: () => true,
        dependencies: async () => ({
          accounts: createAccountReader(RPC!),
          memberWallet: async (id) => world.walletOf(id),
          allow: () => true,
          benchPayer: world.payer,
          rpc: {
            ...claimRpc,
            send: async (transaction) => {
              claimsSubmitted += 1;
              await claimRpc.send(transaction);
            },
          },
        }),
      };
      const request = new Request(new URL(path, origin), init);
      if (path === "/api/claim-fees/prepare")
        return handleClaimFeesPrepare(request, deps);
      if (path === "/api/claim-fees/relay")
        return handleClaimFeesRelay(request, deps);
      throw new Error(`Bench has no such route: ${path}`);
    };

  /**
   * What a member's page asks for: its own read of their token, the pool's
   * accounts with it. A member without a launched token (`mint` null) has
   * neither; Bench refuses their claim before anything is checked, so their
   * wallet stands in for each.
   */
  async function askedClaim(
    memberId: string,
    mint: Address | null
  ): Promise<AskedClaim> {
    const wallet = world.walletOf(memberId);
    if (!mint)
      return {
        wallet,
        mint: wallet,
        pool: wallet,
        dlmm: {
          pool: wallet,
          oracle: wallet,
          reserveX: wallet,
          reserveY: wallet,
          position: wallet,
          positionNftAccount: wallet,
          tickArrayLower: wallet,
          tickArrayUpper: wallet,
          bitmapExtension: wallet,
        },
      };
    const { record } = await world.dlmmPool(mint);
    return {
      wallet,
      mint,
      pool: record.pool,
      dlmm: await pageDlmm(memberId),
    };
  }

  /**
   * The member claims as their browser does: Bench prepares the claim,
   * their browser holds it to what they asked for, their wallet signs it,
   * Bench relays it. `signed` collects what they signed.
   */
  const claimFrom = async (
    memberId: string,
    mint: Address | null,
    signed: string[] = []
  ) =>
    claimFees(await askedClaim(memberId, mint), {
      fetch: benchClaims(memberId),
      chain: claimChain(),
      signTransaction: async (wire) => {
        const wireSigned = await world.signAsMember(memberId, wire);
        signed.push(wireSigned);
        return wireSigned;
      },
    });

  /** The owner's claim, which must land. */
  async function claim(
    ownerId: string,
    mint: Address,
    signed?: string[]
  ): Promise<ClaimFeesOutcome & { signature: Signature }> {
    const outcome = await claimFrom(ownerId, mint, signed);
    const signature = outcome.signature as Signature;
    world.sent.push(signature);
    return { ...outcome, signature };
  }

  /**
   * The code Bench refuses the member's claim with. A refused claim leaves
   * nothing signed by the member, nothing handed to the cluster and
   * nothing paid by Bench's payer.
   */
  async function claimRefusal(
    memberId: string,
    mint: Address | null
  ): Promise<string> {
    const submittedBefore = claimsSubmitted;
    const payerBefore = await world.balance(world.payer.address);
    const signed: string[] = [];
    const refused = await claimFrom(memberId, mint, signed).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(ClaimFeesRequestError);
    expect(signed).toEqual([]);
    expect(claimsSubmitted).toBe(submittedBefore);
    expect(await world.balance(world.payer.address)).toBe(payerBefore);
    return (refused as ClaimFeesRequestError).code;
  }

  /** A signed claim posted to Bench's relay as it is, for the member signed in: the code Bench refuses it with. */
  async function relayRefusal(memberId: string, wire: string) {
    const response = await benchClaims(memberId)("/api/claim-fees/relay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: wire }),
    });
    expect(response.ok).toBe(false);
    const answer = (await response.json()) as { error?: { code?: string } };
    return answer.error?.code;
  }

  /** What `wallet` holds of the token, in base units. */
  async function holding(wallet: Address, mint: Address): Promise<bigint> {
    const { tokens } = await findTraderAccounts(wallet, mint);
    return (await world.tokenAccount(tokens))?.amount ?? 0n;
  }

  /** `trader` buys the token for `lamports`, as any wallet can: the tokens it brought. */
  async function buy(trader: KeyPairSigner, mint: Address, lamports: bigint) {
    const before = await holding(trader.address, mint);
    await world.buy(trader, mint, lamports);
    return (await holding(trader.address, mint)) - before;
  }

  /** `trader` sells `tokens` of the token of `ownerId`, as the trade box builds a sale: its signature. */
  async function sell(
    trader: KeyPairSigner,
    ownerId: string,
    mint: Address,
    tokens: bigint
  ): Promise<Signature> {
    const state = await tradeState(trader.address, ownerId, mint);
    const quote = quoteSellOn(state.pool, tokens);
    if (!quote) throw new Error("no quote for this sale");
    return await world.send(
      trader,
      await getTradeInstructionsFor(state.venue, state.pool, {
        trader,
        side: "sell",
        amountIn: tokens,
        minimumOut: minimumOut(quote.amountOut, DEFAULT_SLIPPAGE_BPS),
        referralAccount: null,
        wsol: ownWsol(),
      })
    );
  }

  test(
    "the admin sets the treasury, which brings the program's fee account up to its rent minimum",
    async () => {
      const treasury = (await generateKeyPairSigner()).address;
      const adminBefore = await world.balance(world.admin.address);
      const feesBefore = await world.balance(benchFees);
      await world.send(
        world.admin,
        await getSetTreasuryInstructionAsync({ admin: world.admin, treasury })
      );

      expect(await treasuryNow()).toBe(treasury);
      // The fee account holds its rent minimum at least; the admin paid
      // what it lacked, and the fee.
      const feesAfter = await world.balance(benchFees);
      expect(feesAfter >= LEAST).toBe(true);
      expect(adminBefore - (await world.balance(world.admin.address))).toBe(
        feesAfter - feesBefore + 5_000n
      );
      // The treasury itself is only named: nothing is paid to it yet.
      expect(await world.balance(treasury)).toBe(0n);
    },
    TIMEOUT_MS
  );

  test(
    "a pull after a buy, from the owner's browser: one request to Bench, paid by their wallet; it pays exactly what \"trusted with\" said, the owner's half of the fees and what waited; Bench's payer ends with what it had; the price is on the floor",
    async () => {
      const { owner, mint } = await launchedToken("pull", [SOL]);
      const wallet = world.walletOf(owner);
      await world.buy(await world.trader(), mint, 2n * SOL);
      // The owner's wallet holds just what the page asks of it.
      await fundForPull(owner);

      const trusted = await trustedWith(owner, mint);
      expect(trusted).toBeGreaterThan(0n);
      const waiting = await claimable(owner, mint);
      const before = await market(owner, mint);
      expect(before.pool.sqrtPrice > before.record.floorSqrtPrice).toBe(true);
      // The page read the surfnet's clock and the wallet with the rest.
      const loaded = await page(owner);
      if (loaded.status !== "ready")
        throw new Error(`the page has no pull ready: ${loaded.status}`);
      expect(loaded.pulls).toBe(0);
      const { counter } = loaded.input.pullKeys;
      expect(loaded.input.walletLamports).toBe(LEAST + PULL_FEE_LAMPORTS);
      expect(loaded.input.walletMinimum).toBe(LEAST);
      const chainTime = await world.chainNow();
      expect(
        loaded.input.chainTime <= chainTime &&
          loaded.input.chainTime > chainTime - 60n
      ).toBe(true);
      const walletBefore = await world.balance(wallet);
      const payerBefore = await world.balance(world.payer.address);
      const feesBefore = await world.balance(benchFees);
      const submittedBefore = submitted.length;

      const posted: string[] = [];
      const signature = await pull(owner, (wire) => posted.push(wire));
      // One request to Bench, and it is what landed.
      expect(posted).toHaveLength(1);
      aPull = { wire: posted[0], owner: wallet };
      expect(submitted.slice(submittedBefore)).toEqual([{ owner, signature }]);

      // The owner's wallet paid the fee, as the fee payer: two signatures
      // and the passkey's check.
      const landed = await transactionOf(signature);
      expect(landed.version).toBe(1);
      const keys = (
        landed.transaction.message as unknown as { accountKeys: Address[] }
      ).accountKeys;
      expect(keys[0]).toBe(wallet);
      const fee = BigInt(landed.meta!.fee);
      expect(fee).toBe(PULL_FEE_LAMPORTS);

      // The program's own account of it: the first pull, the fees the
      // page read, Bench's half of them, and nothing kept back.
      const event = await pulledEvent(signature, mint);
      expect(event).toMatchObject({
        mint,
        owner: wallet,
        pulls: 1,
        kept: 0n,
        feesClaimed: waiting.fees,
        benchFees: waiting.bench,
        paid: trusted + waiting.owner,
      });
      expect(event.feesClaimed > 0n).toBe(true);
      expect(event.benchFees).toBe(event.feesClaimed / 2n);
      // The wallet gained what the event says, less the fee; Bench's
      // account got its half of the fees; Bench's payer ends where it
      // began: what it lent for the pull's accounts came back.
      expect(await world.balance(wallet)).toBe(
        walletBefore + trusted + waiting.owner - fee
      );
      expect((await world.balance(benchFees)) - feesBefore).toBe(
        event.benchFees
      );
      expect(await world.balance(world.payer.address)).toBe(payerBefore);

      const { record, pool } = await world.dlmmPool(mint);
      expect(pool).not.toBeNull();
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(await trustedWith(owner, mint)).toBe(0n);
      // A pull on DLMM Pro puts the unsold tokens back itself and lands
      // exactly on the floor: there is no anchor, and no restart is ever
      // owed. The range holds the liquidity the event names, and next to
      // nothing is left in Bench's vault. The token's SOL vault is back at
      // its rent, and the pull's wrapped-SOL account is gone again.
      const after = await market(owner, mint);
      expect(event.restartPending).toBe(false);
      expect(event.tokensSold > 0n).toBe(true);
      expect(event.restartLiquidity).toBe(after.pool.liquidity);
      expect(after.pool.liquidity > 0n).toBe(true);
      expect(after.vault < 1_000n).toBe(true);
      expect(after.saleVault).toBe(
        before.saleVault > LEAST ? LEAST : before.saleVault
      );
      expect(await world.account(after.accounts.pullWsol)).toBeNull();
      console.log(
        `[dlmm-e2e] "trusted with" before the pull: ${trusted} lamports; the pull paid the owner ${event.paid}, ${event.feesClaimed - event.benchFees} of it their half of the fees; ${after.vault} base units stayed in Bench's vault`
      );

      // The record and the keys: one pull, nothing owed, the counter moved.
      const launch = (await readLaunchRecord(world.reader(), mint))!;
      expect(launch.pulls).toBe(1);
      expect(launch.restartPending).toBe(false);
      expect(launch.lastPullAt > 0n).toBe(true);
      expect(
        (
          await readPullKeysState(
            createPullChainReader(RPC!),
            BENCH_PROGRAM_ADDRESS,
            wallet
          )
        )?.counter
      ).toBe(counter + 1n);

      // Run 4, its second half: the program's events among the inner
      // instructions, and the pull's log as the surfnet keeps it.
      const inners = (landed.meta!.innerInstructions ?? []) as unknown as {
        instructions: { programIdIndex: number; data: string }[];
      }[];
      const events = inners.flatMap((inner) =>
        inner.instructions.filter(
          (instruction) =>
            keys[instruction.programIdIndex] === BENCH_PROGRAM_ADDRESS &&
            getBase58Encoder()
              .encode(instruction.data)
              .slice(0, 8)
              .every((byte, i) => byte === EVENT_TAG[i])
        )
      );
      const log = landed.meta!.logMessages ?? [];
      console.log(
        `[dlmm-e2e] run 4: the pull's events among its inner instructions: ${events.length}; its log: ${log.length} lines, ${log.join("\n").length} characters, cut: ${log.some((line) => /truncated/i.test(line))}; compute units ${landed.meta!.computeUnitsConsumed}`
      );
      expect(events.length).toBe(1);

      // A second pull at once finds the floor and pays only what is due.
      const again = await page(owner);
      expect(again.status).toBe("ready");
      await fundForPull(owner);
      const walletThen = await world.balance(wallet);
      const second = await pull(owner);
      const secondFee = BigInt((await transactionOf(second)).meta!.fee);
      expect(await world.balance(wallet)).toBe(walletThen - secondFee);
      expect(await world.balance(world.payer.address)).toBe(payerBefore);
    },
    TIMEOUT_MS
  );

  test(
    "the same approval doesn't work twice: Bench's simulation refuses the pull sent again, and nothing is submitted",
    async () => {
      const { owner, mint } = await launchedToken("twice", [SOL]);
      await world.buy(await world.trader(), mint, SOL);
      await fundForPull(owner);
      const posted: string[] = [];
      await pull(owner, (_wire, body) => posted.push(body));
      expect(posted).toHaveLength(1);

      // The very request the browser made, made again (its transaction and
      // its block height). The wallet holds what the first pull paid it:
      // only the approval stands against it.
      const submittedBefore = submitted.length;
      const payerBefore = await world.balance(world.payer.address);
      const walletBefore = await world.balance(world.walletOf(owner));
      const response = await benchPulls(owner)("/api/pull/relay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: posted[0],
      });
      expect(response.ok).toBe(false);
      const answer = (await response.json()) as { error?: { code?: string } };
      expect(answer.error?.code).toBe("simulation_failed");
      expect(submitted.length).toBe(submittedBefore);
      expect(await world.balance(world.payer.address)).toBe(payerBefore);
      expect(await world.balance(world.walletOf(owner))).toBe(walletBefore);
      expect((await readLaunchRecord(world.reader(), mint))?.pulls).toBe(1);
    },
    TIMEOUT_MS
  );

  test(
    "the token keeps trading: after another buy the owner pulls again, and is paid for that buy",
    async () => {
      const { owner, mint } = await launchedToken("again", [SOL]);
      const wallet = world.walletOf(owner);
      const holder = await world.trader();
      await world.buy(holder, mint, 2n * SOL);
      await fundForPull(owner);
      await pull(owner);

      // On the floor the pool holds no SOL to sell into; buying works, from
      // the starting price again.
      const amount = SOL;
      expect((await buy(holder, mint, amount)) > 0n).toBe(true);
      const trusted = await trustedWith(owner, mint);
      const waiting = await claimable(owner, mint);
      const walletBefore = await world.balance(wallet);
      const payerBefore = await world.balance(world.payer.address);

      const signature = await pull(owner);
      const event = await pulledEvent(signature, mint);
      expect(event.pulls).toBe(2);
      expect(event.restartPending).toBe(false);
      expect(event.paid).toBe(trusted + waiting.owner);
      expect((await world.balance(wallet)) - walletBefore).toBe(
        event.paid - PULL_FEE_LAMPORTS
      );
      expect(await world.balance(world.payer.address)).toBe(payerBefore);
      // Everything the buy put in but the fee's other parts.
      expect(event.paid < amount).toBe(true);
      expect(event.paid > (amount * 98n) / 100n).toBe(true);

      const { record, pool } = await world.dlmmPool(mint);
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(pool!.liquidity > 0n).toBe(true);
      expect((await readLaunchRecord(world.reader(), mint))?.pulls).toBe(2);
      console.log(
        `[dlmm-e2e] the second pull paid the owner ${event.paid} of the ${amount} lamports bought since the first`
      );
    },
    TIMEOUT_MS
  );

  test(
    "nobody else can put liquidity into a token's pool: DLMM Pro refuses a stranger's position, simulated and sent, so a pull finds only Bench's own range and lands on the floor with nothing owed",
    async () => {
      // A Bench pool on DLMM Pro takes liquidity from the token state
      // alone, for good. So nobody else's liquidity can ever stop a pull's
      // sale above the floor, and no launch record on DLMM Pro says a
      // restart is owed.
      const { owner, mint } = await launchedToken("closed", [SOL]);
      // A stranger who holds the token and SOL, as a liquidity provider
      // would.
      const outsider = await world.trader(10n);
      await world.buy(outsider, mint, SOL);
      const { record } = await world.dlmmPool(mint);
      const poolBefore = (await world.account(record.pool))!.data;
      const attempt = async () => [
        await getOutsidePositionInstruction({
          pool: record.pool,
          owner: outsider,
          nftMint: await generateKeyPairSigner(),
          floorTick: record.floorTick,
          topTick: record.topTick,
          tickArrayLower: record.tickArrayLower,
          tickArrayUpper: record.tickArrayUpper,
        }),
      ];
      // As the devnet script makes the attempt (scripts/pull-devnet.ts,
      // `--outside`): simulated, and held to the script's own check.
      expect(
        failedNames(
          outsideRefusalChecks(await world.simulate(outsider, await attempt()))
        )
      ).toEqual([]);
      // And sent for real: refused on the chain, and the pool is as it was.
      const sent = await world.sendUnchecked(outsider, await attempt());
      expect(customErrorAt(sent.err, 0)).toBe(DLMM_INVALID_ACTIVATION_ACCESS);
      expect((await world.account(record.pool))!.data).toEqual(poolBefore);

      // So the owner's pull meets nobody else's liquidity.
      await fundForPull(owner);
      const event = await pulledEvent(await pull(owner), mint);
      expect(event.restartPending).toBe(false);
      const { pool } = await world.dlmmPool(mint);
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(
        (await readLaunchRecord(world.reader(), mint))?.restartPending
      ).toBe(false);
      expect((await page(owner)).status).toBe("ready");
    },
    TIMEOUT_MS
  );

  test(
    "lamports sent beforehand to the four addresses whose rent Bench's payer lends: the relay takes the pull, and the payer ends higher by exactly what they spared it",
    async () => {
      const { owner, mint } = await launchedToken("gifts", [SOL]);
      await world.buy(await world.trader(), mint, SOL);
      await fundForPull(owner);
      const [tokenState] = await findTokenStatePda({
        owner: world.walletOf(owner),
      });
      const order = await findDlmmOrderAddresses({ mint, tokenState });
      const { pullWsol } = await findPullAccounts({
        owner: world.walletOf(owner),
        mint,
      });
      const giver = await world.trader(5n);
      const gifts: [Address, bigint][] = [
        [pullWsol, LEAST],
        [order.orderNftMint, LEAST],
        [order.orderNftAccount, LEAST + 1_000n],
        [order.limitOrder, SOL / 5n],
      ];
      for (const [at, amount] of gifts)
        await world.send(giver, world.transfer(giver, at, amount));

      // With an order: the wrapped-SOL account's gift (below its rent) and
      // the order's three accounts' whole.
      const payerBefore = await world.balance(world.payer.address);
      await pull(owner);
      const spared = LEAST + LEAST + (LEAST + 1_000n) + SOL / 5n;
      expect(await world.balance(world.payer.address)).toBe(
        payerBefore + spared
      );
      for (const [at] of gifts) expect(await world.balance(at)).toBe(0n);

      // On the floor no order is made: the order's gifts stay where they
      // were sent, and the wrapped-SOL account's above its rent goes to the
      // owner, its rent's worth to the payer.
      await fundForPull(owner);
      const more: [Address, bigint][] = [
        [pullWsol, WSOL_RENT + 5_000n],
        [order.orderNftMint, LEAST],
        [order.limitOrder, LEAST],
      ];
      for (const [at, amount] of more)
        await world.send(giver, world.transfer(giver, at, amount));
      const payerOnFloor = await world.balance(world.payer.address);
      await pull(owner);
      expect(await world.balance(world.payer.address)).toBe(
        payerOnFloor + WSOL_RENT
      );
      expect(await world.balance(order.orderNftMint)).toBe(LEAST);
      expect(await world.balance(order.limitOrder)).toBe(LEAST);
    },
    TIMEOUT_MS
  );

  test(
    "dust: after a pull, a buy smaller than twice the pull's order stays in the position for the next pull",
    async () => {
      const { owner, mint } = await launchedToken("dust", [SOL / 2n]);
      await world.buy(await world.trader(), mint, SOL / 2n);
      await fundForPull(owner);
      await pull(owner);
      // 0.0015 SOL: less than twice the order of 0.001 SOL.
      await world.buy(await world.trader(5n), mint, 1_500_000n);
      const { pool: before } = await world.dlmmPool(mint);
      expect(await trustedWith(owner, mint)).toBe(0n);
      await fundForPull(owner);
      await pull(owner);
      const { pool: after } = await world.dlmmPool(mint);
      // The position as it was: the price where the buy left it.
      expect(after!.sqrtPrice).toBe(before!.sqrtPrice);
      expect(after!.liquidity).toBe(before!.liquidity);
    },
    TIMEOUT_MS
  );

  /**
   * An owner of another launched token, made once: for what Bench answers
   * a member who sends someone else's claim.
   */
  let anotherOnce: Promise<{ owner: string; mint: Address }> | undefined;
  const anotherOwner = () =>
    (anotherOnce ??= launchedToken("another", [MIN_DEPOSIT]));

  test(
    "Bench refuses a claim that can't pay before anything is signed: an empty wallet that would end below its rent minimum, less than a claim's fee, and a member without a token",
    async () => {
      // A token that has only launched. Its position earned the fee of the
      // trusted sale's buy, and half of that is the owner's: more than a
      // claim costs Bench, but their wallet has never held a lamport
      // (Bench pays for everything they send), and Solana lets no payment
      // leave a wallet below its rent minimum.
      const poor = await launchedToken("poor", [SOL / 100n]);
      const shown = await claimable(poor.owner, poor.mint);
      expect(shown.fees > 0n).toBe(true);
      expect(shown.owner > CLAIM_FEE).toBe(true);
      expect(shown.owner < LEAST).toBe(true);
      expect(shown.walletLamports).toBe(0n);
      // The page knows it, with the reason Bench will give.
      expect(shown.payable).toBe(false);
      expect(shown.refusal).toBe("owner_below_rent");
      expect(await claimRefusal(poor.owner, poor.mint)).toBe(
        "owner_below_rent"
      );

      // The smallest sale there is: the owner's half of its buy's fee is
      // less than the fee Bench would pay for a claim. Their wallet holds
      // its rent, so the payout's size is all that stands against it.
      const small = await launchedToken("small", [MIN_DEPOSIT]);
      await world.holding(world.walletOf(small.owner), LEAST);
      const little = await claimable(small.owner, small.mint);
      expect(little.owner > 0n).toBe(true);
      expect(little.owner < CLAIM_FEE).toBe(true);
      expect(little.refusal).toBe("below_minimum");
      expect(await claimRefusal(small.owner, small.mint)).toBe("below_minimum");

      // A depositor is a member without a token of their own.
      expect(await claimRefusal(poor.depositors[0], null)).toBe("no_token");
    },
    TIMEOUT_MS
  );

  test(
    "a claim for an owner whose wallet isn't plain any more is refused before anything is signed, and the program refuses one too (the pre-audit review's S003)",
    async () => {
      const handed = await launchedToken("handed", [SOL / 10n]);
      const wallet = world.walletOf(handed.owner);
      await world.holding(wallet, LEAST);
      const deps = {
        accounts: createAccountReader(RPC!),
        memberWallet: async (id: string) => world.walletOf(id),
        allow: () => true,
        benchPayer: world.payer,
        rpc: createClaimFeesRpc(RPC!),
      };
      // Prepared while the wallet is still plain: the claim Bench would sign.
      const { transaction } = await prepareClaimFees(
        { id: handed.owner },
        deps
      );
      const signed = await world.signAsMember(handed.owner, transaction);

      // One signature of the wallet's key hands its account to another
      // program (System Program `Assign`), which could then take whatever
      // is paid into it: written here with the surfnet's cheat code.
      await writeAccount(world.rpcUrl, wallet, {
        owner: "Dest1111111111111111111111111111111111111111" as Address,
        data: new Uint8Array(0),
        lamports: LEAST,
      });
      const shown = await claimable(handed.owner, handed.mint);
      expect(shown.payable).toBe(false);
      expect(shown.refusal).toBe("owner_not_wallet");
      expect(await claimRefusal(handed.owner, handed.mint)).toBe(
        "owner_not_wallet"
      );
      await expect(
        prepareClaimFees({ id: handed.owner }, deps)
      ).rejects.toMatchObject({ code: "owner_not_wallet" });
      // The claim signed before: the relay reads the wallet again.
      expect(await relayRefusal(handed.owner, signed)).toBe("owner_not_wallet");

      // And the program itself, whoever would send it: the claim as it was
      // signed, simulated, fails on the owner's account, as Anchor logs it.
      const { value } = await world.rpc
        .simulateTransaction(signed as Base64EncodedWireTransaction, {
          encoding: "base64",
          sigVerify: false,
          commitment: "confirmed",
        })
        .send();
      // kit's types say numbers, but its RPC reads them as BigInts.
      expect(
        JSON.stringify(value.err, (_, v) =>
          typeof v === "bigint" ? Number(v) : v
        )
      ).toBe(JSON.stringify({ InstructionError: [0, { Custom: 6028 }] }));
      expect(
        (value.logs ?? []).some((line) =>
          line.includes("Error Code: OwnerNotSystemOwned. Error Number: 6028.")
        )
      ).toBe(true);
      expect(await world.balance(wallet)).toBe(LEAST);
    },
    TIMEOUT_MS
  );

  test(
    "the owner claims their fees from their browser: one signature and no passkey, exactly what their page showed into their wallet, Bench's half into the program's account, the market untouched; then there is nothing to claim",
    async () => {
      const { owner, mint } = await launchedToken("claim", [SOL]);
      const wallet = world.walletOf(owner);
      await world.buy(await world.trader(), mint, 3n * SOL);

      // What the position earned: 1.5% of the trusted sale's buy and of
      // this one, less Meteora's tenth. Bench's half of it, and the
      // owner's, which is more than an empty wallet needs.
      const shown = await claimable(owner, mint);
      const traded = SOL + 3n * SOL;
      expect(shown.fees > (traded * 134n) / 10_000n).toBe(true);
      expect(shown.fees <= (traded * 135n) / 10_000n).toBe(true);
      expect(shown.bench).toBe(shown.fees / 2n);
      expect(shown.owner).toBe(shown.fees - shown.bench + shown.waiting);
      expect(shown.owner >= LEAST).toBe(true);
      expect(shown.refusal).toBeNull();
      expect(shown.payable).toBe(true);

      const before = await market(owner, mint);
      const walletBefore = await world.balance(wallet);
      const feesBefore = await world.balance(benchFees);
      const payerBefore = await world.balance(world.payer.address);
      const submittedBefore = claimsSubmitted;
      const signed: string[] = [];
      const outcome = await claim(owner, mint, signed);
      // Bench prepared the claim for what the page showed; the owner
      // signed one transaction, and it went to the cluster once.
      expect(outcome.payout).toEqual({
        owner: shown.owner,
        bench: shown.bench,
      });
      expect(signed).toHaveLength(1);
      aClaim = { wire: signed[0], owner: wallet };
      expect(claimsSubmitted).toBe(submittedBefore + 1);

      // The program's own account of it.
      expect(await feesClaimedEvent(outcome.signature, mint)).toEqual({
        mint,
        owner: wallet,
        feesClaimed: shown.fees,
        benchFees: shown.bench,
        paid: shown.owner,
      });
      // A claim on DLMM Pro is two calls into the pool's program: the
      // position's fees are counted up to now, then paid out.
      expect(await dlmmCallsOf(outcome.signature)).toEqual([
        "refresh_fees_and_rewards",
        "claim_fee",
      ]);

      // Bench pays the claim's fee, so the owner gets the payout whole.
      // Bench's account gained its half, and Bench's payer paid two
      // signatures: what it lent for the wrapped-SOL account came back.
      expect(await world.balance(wallet)).toBe(walletBefore + shown.owner);
      expect((await world.balance(benchFees)) - feesBefore).toBe(shown.bench);
      expect(payerBefore - (await world.balance(world.payer.address))).toBe(
        CLAIM_FEE
      );
      console.log(
        `[dlmm-e2e] the claim paid the owner ${shown.owner} and Bench ${shown.bench} of ${shown.fees} lamports of fees`
      );

      // Only the fees left the pool: the price, the liquidity, the pool's
      // tokens and Bench's vault are as they were, nothing waits in the
      // token's SOL vault, and no pull counts.
      const after = await market(owner, mint);
      expect(before.poolSol - after.poolSol).toBe(shown.fees);
      expect(after.poolTokens).toBe(before.poolTokens);
      expect(after.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
      expect(after.pool.liquidity).toBe(before.pool.liquidity);
      expect(after.vault).toBe(before.vault);
      expect(after.saleVault).toBe(before.saleVault - shown.waiting);
      const record = (await readLaunchRecord(world.reader(), mint))!;
      expect(record.pulls).toBe(0);
      expect(record.restartPending).toBe(false);

      // Nothing is left: the page shows it, Bench refuses another claim
      // before the owner signs, and the claim they signed doesn't work
      // twice. Nor does it work for another member.
      const left = await claimable(owner, mint);
      expect(left.fees).toBe(0n);
      expect(left.owner).toBe(0n);
      expect(left.refusal).toBe("nothing_to_claim");
      expect(await claimRefusal(owner, mint)).toBe("nothing_to_claim");
      const other = (await anotherOwner()).owner;
      const payerAfter = await world.balance(world.payer.address);
      expect(await relayRefusal(owner, signed[0])).toBe("nothing_to_claim");
      expect(await relayRefusal(other, signed[0])).toBe("not_own_wallet");
      expect(claimsSubmitted).toBe(submittedBefore + 1);
      expect(await world.balance(world.payer.address)).toBe(payerAfter);
    },
    TIMEOUT_MS
  );

  test(
    "Bench's collection for any amount takes its half and leaves the owner's in the token's SOL vault: the market is as it was, a second collection sends nothing, the owner's claim pays exactly what waited, and so does their next pull",
    async () => {
      const { owner, mint } = await launchedToken("collect", [SOL]);
      const wallet = world.walletOf(owner);
      const holder = await world.trader();
      await world.buy(holder, mint, SOL);
      const upkeep = {
        accounts: createAccountReader(RPC!),
        sender: world.sender(),
      };
      const shown = await claimable(owner, mint);
      expect(shown.fees > 0n).toBe(true);
      expect(shown.bench).toBe(shown.fees / 2n);
      expect(shown.waiting).toBe(0n);
      expect(shown.owner).toBe(shown.fees - shown.bench);
      const before = await market(owner, mint);
      const feesBefore = await world.balance(benchFees);
      const walletBefore = await world.balance(wallet);
      const payerBefore = await world.balance(world.payer.address);

      // Bench's collection, as the settle job sends one, here for any
      // amount.
      const sentBefore = new Set(world.seen);
      expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
        status: "collected",
        lamports: shown.bench,
      });
      const collection = await sentWith(
        sentSince(sentBefore),
        feesCollectedEvent,
        mint
      );
      if (!collection) throw new Error("no collection was sent");
      world.sent.push(collection.signature);
      expect(collection.event).toEqual({
        mint,
        feesClaimed: shown.fees,
        benchFees: shown.bench,
        kept: shown.fees - shown.bench,
      });
      expect(await dlmmCallsOf(collection.signature)).toEqual([
        "refresh_fees_and_rewards",
        "claim_fee",
      ]);

      // Bench's half is in the program's account, the owner's half waits
      // in the token's SOL vault, and the owner's wallet didn't move.
      // Bench's payer paid the fee and its priority fee, nothing else:
      // what it lent for the wrapped-SOL account came back.
      expect((await world.balance(benchFees)) - feesBefore).toBe(shown.bench);
      const between = await market(owner, mint);
      expect(between.saleVault - before.saleVault).toBe(
        shown.fees - shown.bench
      );
      expect(await world.balance(wallet)).toBe(walletBefore);
      const spent = payerBefore - (await world.balance(world.payer.address));
      expect(spent >= 5_000n && spent <= 205_000n).toBe(true);
      // The market is as it was, but for the fees that left the pool.
      expect(before.poolSol - between.poolSol).toBe(shown.fees);
      expect(between.poolTokens).toBe(before.poolTokens);
      expect(between.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
      expect(between.pool.liquidity).toBe(before.pool.liquidity);
      expect(between.vault).toBe(before.vault);
      // A second collection has nothing to bring Bench: nothing is sent.
      const sendsBefore = world.sends;
      expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
        status: "below-threshold",
        lamports: 0n,
      });
      expect(world.sends).toBe(sendsBefore);

      // The owner's page: no fees in the position any more, their half
      // waiting. Their claim pays exactly that, with one signature and no
      // passkey, and Bench's payer pays the fee only.
      const waitingNow = await claimable(owner, mint);
      expect(waitingNow).toMatchObject({
        fees: 0n,
        bench: 0n,
        waiting: shown.fees - shown.bench,
        owner: shown.fees - shown.bench,
        payable: true,
      });
      const feesBetween = await world.balance(benchFees);
      const payerBetween = await world.balance(world.payer.address);
      const outcome = await claim(owner, mint);
      expect(outcome.payout).toEqual({ owner: waitingNow.owner, bench: 0n });
      expect(await feesClaimedEvent(outcome.signature, mint)).toEqual({
        mint,
        owner: wallet,
        feesClaimed: 0n,
        benchFees: 0n,
        paid: waitingNow.owner,
      });
      expect((await world.balance(wallet)) - walletBefore).toBe(
        waitingNow.owner
      );
      expect(await world.balance(benchFees)).toBe(feesBetween);
      expect((await market(owner, mint)).saleVault).toBe(before.saleVault);
      expect(payerBetween - (await world.balance(world.payer.address))).toBe(
        CLAIM_FEE
      );
      console.log(
        `[dlmm-e2e] of ${shown.fees} lamports of fees Bench collected ${shown.bench}, and the owner claimed the ${waitingNow.owner} that waited`
      );

      // A pull pays what waits too. After another buy and another
      // collection the position holds no fees, and the owner's pull pays
      // what "trusted with" says and the half that waited for them.
      await world.buy(holder, mint, SOL);
      const earned = await claimable(owner, mint);
      expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
        status: "collected",
        lamports: earned.bench,
      });
      const waited = await claimable(owner, mint);
      expect(waited).toMatchObject({
        fees: 0n,
        waiting: earned.fees - earned.bench,
      });
      await fundForPull(owner);
      const trusted = await trustedWith(owner, mint);
      const walletThen = await world.balance(wallet);
      const event = await pulledEvent(await pull(owner), mint);
      expect(event).toMatchObject({
        feesClaimed: 0n,
        benchFees: 0n,
        kept: 0n,
        paid: trusted + waited.waiting,
      });
      expect((await world.balance(wallet)) - walletThen).toBe(
        trusted + waited.waiting - PULL_FEE_LAMPORTS
      );
      expect((await market(owner, mint)).saleVault).toBe(before.saleVault);
    },
    TIMEOUT_MS
  );

  test(
    "the settle job forwards Bench's share of the fees to the treasury: a dry run reports what waits and sends nothing, a run forwards everything above the fee account's rent, and the next run sends no sweep",
    async () => {
      // A pull pays Bench's half of the fees it claims straight into the
      // program's account. The job forwards from 1 SOL, more than this buy
      // brings in: the account gets the rest beforehand.
      const { owner, mint } = await launchedToken("sweep", [SOL]);
      await world.buy(await world.trader(20n), mint, 10n * SOL);
      await fundForPull(owner);
      const beforePull = await world.balance(benchFees);
      await pull(owner);
      expect((await world.balance(benchFees)) > beforePull).toBe(true);
      await feesUpToTheSweep();
      const treasury = await treasuryNow();
      const collected = (await world.balance(benchFees)) - LEAST;
      expect(collected >= SWEEP_MIN_LAMPORTS).toBe(true);
      const treasuryBefore = await world.balance(treasury);

      // A dry run reports it and sends nothing.
      const dry = await settle("dry-run");
      expect(dry.report.stopped).toBeUndefined();
      expect(dry.report.feesCollectedLamports).toBe(collected);
      expect(dry.report.feesSweptLamports).toBe(0n);
      expect(dry.jobSent).toEqual([]);
      expect(await world.balance(treasury)).toBe(treasuryBefore);
      expect(await world.balance(benchFees)).toBe(collected + LEAST);

      // A run forwards everything above the account's rent minimum. It
      // collects first, where Bench's half of a position's fees has
      // reached 0.01 SOL: whatever another token on this surfnet brought
      // in is forwarded with the rest.
      const { report } = await settle("run");
      expect(report.stopped).toBeUndefined();
      expect(report.collectionFailures).toEqual({});
      const forwarded = collected + report.collectionLamports;
      expect(report.feesSweptLamports).toBe(forwarded);
      expect(report.sweepFailure).toBeUndefined();
      expect((await world.balance(treasury)) - treasuryBefore).toBe(forwarded);
      expect(await world.balance(benchFees)).toBe(LEAST);

      // Nothing is left to forward: the next run sends no sweep.
      const again = await settle("run");
      expect(again.report.collections).toBe(0);
      expect(again.report.feesSweptLamports).toBe(0n);
      expect(again.report.sweepFailure).toBeUndefined();
      expect(await world.balance(treasury)).toBe(treasuryBefore + forwarded);
    },
    TIMEOUT_MS
  );

  test(
    "the settle job collects Bench's half of a token's fees and forwards it to the treasury; the owner's half waits, and their next claim pays it with their half of what came in since",
    async () => {
      const { owner, mint } = await launchedToken("job", [SOL]);
      const wallet = world.walletOf(owner);
      const holder = await world.trader(20n);
      await world.buy(holder, mint, 10n * SOL);
      const shown = await claimable(owner, mint);
      expect(shown.bench).toBe(shown.fees / 2n);
      // At least the 0.01 SOL the job collects for. It forwards from 1 SOL,
      // more than this buy brings in: the program's account gets the rest
      // beforehand, so the same run forwards what it collects.
      expect(shown.bench >= COLLECT_MIN_LAMPORTS).toBe(true);
      await feesUpToTheSweep();
      const before = await market(owner, mint);
      const walletBefore = await world.balance(wallet);
      const inAccount = (await world.balance(benchFees)) - LEAST;
      const treasury = await treasuryNow();
      const treasuryBefore = await world.balance(treasury);

      // A dry run lists the collection, counts it towards what a run
      // would forward, and sends nothing.
      const dry = await settle("dry-run");
      expect(dry.report.stopped).toBeUndefined();
      expect(dry.report.collectableTokens).toBeGreaterThanOrEqual(1);
      expect(dry.report.collectableLamports >= shown.bench).toBe(true);
      expect(dry.report.collections).toBe(0);
      expect(dry.report.feesCollectedLamports).toBe(inAccount);
      expect(dry.report.feesSweptLamports).toBe(0n);
      expect(dry.jobSent).toEqual([]);
      expect((await claimable(owner, mint)).fees).toBe(shown.fees);
      expect(await world.balance(treasury)).toBe(treasuryBefore);

      const payerBefore = await world.balance(world.payer.address);
      const { report, jobSent } = await settle("run");
      expect(report.stopped).toBeUndefined();
      expect(report.collections).toBeGreaterThanOrEqual(1);
      expect(report.collectionFailures).toEqual({});
      expect(report.collectionLamports >= shown.bench).toBe(true);
      // The collection's own transaction: all of the position's fees came
      // out, Bench's half went to the program's account, the rest stayed.
      const collection = await sentWith(jobSent, feesCollectedEvent, mint);
      if (!collection) throw new Error("the job sent no collection");
      world.sent.push(collection.signature);
      expect(collection.event).toEqual({
        mint,
        feesClaimed: shown.fees,
        benchFees: shown.bench,
        kept: shown.fees - shown.bench,
      });
      // The same run forwarded it, with what the account already held.
      expect(report.feesSweptLamports).toBe(
        inAccount + report.collectionLamports
      );
      expect(report.sweepFailure).toBeUndefined();
      expect((await world.balance(treasury)) - treasuryBefore).toBe(
        report.feesSweptLamports
      );
      expect(await world.balance(benchFees)).toBe(LEAST);
      // The owner's half waits in the token's SOL vault; their wallet
      // didn't move, and the market is as it was.
      expect(await world.balance(wallet)).toBe(walletBefore);
      const between = await market(owner, mint);
      expect(between.saleVault - before.saleVault).toBe(
        shown.fees - shown.bench
      );
      expect(before.poolSol - between.poolSol).toBe(shown.fees);
      expect(between.poolTokens).toBe(before.poolTokens);
      expect(between.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
      expect(between.pool.liquidity).toBe(before.pool.liquidity);
      expect(between.vault).toBe(before.vault);
      // What the run cost Bench's payer is the job's own figure: the
      // sweep's fee, and each collection's fee and priority fee. A run
      // settles whatever it finds on the surfnet, so the figure is held to
      // those alone where it found nothing else to do: a sale of another
      // file's to launch or pay out costs more, and an empty ticket it
      // closes brings rent back.
      const spent = payerBefore - (await world.balance(world.payer.address));
      expect(spent).toBe(report.spentLamports!);
      if (report.launched + report.ticketsPaid + report.ticketsClosed === 0)
        expect(
          spent >= 10_000n &&
            spent <= BigInt(report.collections) * 205_000n + 5_000n
        ).toBe(true);
      console.log(
        `[dlmm-e2e] the settle job collected ${shown.bench} lamports for Bench, forwarded ${report.feesSweptLamports} to the treasury and spent ${spent}; ${shown.fees - shown.bench} wait for the owner`
      );

      // Nothing is left to collect: the next run sends no collection.
      const again = await settle("run");
      expect(again.report.collections).toBe(0);
      expect(again.report.collectionFailures).toEqual({});
      expect(
        await sentWith(again.jobSent, feesCollectedEvent, mint)
      ).toBeUndefined();

      // The owner's page: no fees in the position, their half waiting.
      // After another buy, their claim pays what waited and their half of
      // the new fees, to the lamport.
      const waitingNow = await claimable(owner, mint);
      expect(waitingNow.fees).toBe(0n);
      expect(waitingNow.waiting).toBe(shown.fees - shown.bench);
      expect(waitingNow.owner).toBe(waitingNow.waiting);
      await world.buy(holder, mint, SOL);
      const shownNow = await claimable(owner, mint);
      expect(shownNow.waiting).toBe(waitingNow.waiting);
      expect(shownNow.fees > 0n).toBe(true);
      expect(shownNow.bench).toBe(shownNow.fees / 2n);
      expect(shownNow.owner).toBe(
        shownNow.waiting + shownNow.fees - shownNow.bench
      );
      const feesBefore = await world.balance(benchFees);
      const outcome = await claim(owner, mint);
      expect(outcome.payout).toEqual({
        owner: shownNow.owner,
        bench: shownNow.bench,
      });
      expect(await feesClaimedEvent(outcome.signature, mint)).toEqual({
        mint,
        owner: wallet,
        feesClaimed: shownNow.fees,
        benchFees: shownNow.bench,
        paid: shownNow.owner,
      });
      expect((await world.balance(wallet)) - walletBefore).toBe(shownNow.owner);
      expect((await world.balance(benchFees)) - feesBefore).toBe(
        shownNow.bench
      );
      expect((await market(owner, mint)).saleVault).toBe(before.saleVault);
    },
    TIMEOUT_MS
  );

  /** The trade box's state for `trader` on the token of `ownerId`, as the page reads it. */
  async function tradeState(trader: Address, ownerId: string, mint: Address) {
    const { number } = await world.tokenState(ownerId);
    const { record } = await world.dlmmPool(mint);
    const state = await loadTradeState(createTradeChainReader(RPC!), {
      programId: BENCH_PROGRAM_ADDRESS,
      number,
      mint,
      pool: record.pool,
      member: { wallet: trader, ...(await findTraderAccounts(trader, mint)) },
      treasury: null,
    });
    if (!state || state.venue.amm !== "dlmm")
      throw new Error("the trade box reads no state");
    return state as typeof state & { pool: DlmmBenchPool };
  }

  test(
    "after a pull nothing can be sold into the pool, and the box says so; after the next buy a holder with spare tokens sells exactly the largest sale back onto the floor, and not one base unit more; a sale sent anyway is refused by DLMM Pro in the box's words",
    async () => {
      const { owner, mint } = await launchedToken("floor", [SOL]);
      const early = await world.trader(10n);
      await world.buy(early, mint, 2n * SOL);
      await fundForPull(owner);
      await pull(owner);
      const { record } = await world.dlmmPool(mint);
      const { tokens } = await findTraderAccounts(early.address, mint);
      const held = (await world.tokenAccount(tokens))!.amount;
      /**
       * A sale of `amountIn` by the early buyer on `pool`, built by hand
       * past the trade box's checks, as the node's simulation ends it and
       * as the chain does: DLMM Pro's error code each way, and the sent
       * one's signature.
       */
      const saleSentAnyway = async (pool: DlmmBenchPool, amountIn: bigint) => {
        const input = {
          trader: early,
          side: "sell" as const,
          amountIn,
          minimumOut: 1n,
          referralAccount: null,
          wsol: ownWsol(),
        };
        const instructions = async () =>
          await wrapTradeSwap(
            mint,
            input,
            await getDlmmSwapInstruction(pool, {
              ...input,
              wsolAccount: await findTradeWsolAccount(
                early.address,
                input.wsol.seed
              ),
            })
          );
        // The swap is a sale's fourth instruction, after its own
        // wrapped-SOL account's three.
        const simulated = customErrorAt(
          (await world.simulate(early, await instructions())).err,
          3
        );
        const sent = await world.sendUnchecked(early, await instructions());
        return {
          simulated,
          landed: customErrorAt(sent.err, 3),
          signature: sent.signature,
        };
      };

      // Right after the pull the price is on the floor: the holder has
      // their tokens, no sale of any size has a quote, and the box offers
      // none. One sent anyway is refused whole, whatever its size, in the
      // simulation and on the chain.
      const pulled = await tradeState(early.address, owner, mint);
      expect(pulled.pool.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(maxSellTokensOn(pulled.pool)).toBe(0n);
      for (const amountIn of [1n, 1_000_000n, held]) {
        expect(quoteSellOn(pulled.pool, amountIn)).toBeNull();
        expect(await saleSentAnyway(pulled.pool, amountIn)).toMatchObject({
          simulated: DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
          landed: DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
        });
      }
      expect((await world.tokenAccount(tokens))!.amount).toBe(held);

      // A buy still fills, and then the pool takes a sale: at most what it
      // takes to bring the price back to the floor.
      const late = await world.trader(5n);
      await world.buy(late, mint, SOL / 2n);

      // The early buyer holds more than the pool can take back now, and
      // one base unit more than the largest sale has no quote and is
      // refused.
      const state = await tradeState(early.address, owner, mint);
      const largest = maxSellTokensOn(state.pool);
      expect(largest).toBeGreaterThan(0n);
      expect(held).toBeGreaterThan(largest);
      expect(quoteSellOn(state.pool, largest + 1n)).toBeNull();
      expect(await saleSentAnyway(state.pool, largest + 1n)).toMatchObject({
        simulated: DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
        landed: DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
      });
      expect((await tradeState(early.address, owner, mint)).pool).toEqual(
        state.pool
      );
      const quote = quoteSellOn(state.pool, largest)!;
      const sold = await world.send(
        early,
        await getTradeInstructionsFor(state.venue, state.pool, {
          trader: early,
          side: "sell",
          amountIn: largest,
          minimumOut: minimumOut(quote.amountOut, DEFAULT_SLIPPAGE_BPS),
          referralAccount: null,
          wsol: ownWsol(),
        })
      );
      expect(sold).toBeDefined();
      const after = await tradeState(early.address, owner, mint);
      expect(after.pool.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(maxSellTokensOn(after.pool)).toBe(0n);

      // On the floor the box offers no sale.
      const left = held - largest;
      const { refusal } = checkTrade({
        side: "sell",
        amountIn: left,
        pool: after.pool,
        member: after.member!,
        ownToken: false,
        rents: { tokenAccount: WSOL_RENT, wallet: LEAST },
        words: { atLeast: String, atMost: String } as never,
        protection: null,
      } as never);
      expect(refusal?.code).toBe("nobody_can_sell");

      // A sale sent anyway, built by hand: DLMM Pro refuses it whole.
      const refused = await saleSentAnyway(after.pool, left);
      expect(refused.landed).toBe(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN);
      expect(
        tradeErrorMessageOn(
          new TradeSendError("failed", refused.landed, refused.signature)
        )
      ).toBe(
        "The pool can't fill a trade of this size right now. Try a smaller amount. Only the network fee was paid."
      );
    },
    TIMEOUT_MS
  );

  /** Waits until the surfnet has finalized the slot of `signature`: the history reader reads finalized slots only. */
  async function finalized(signature: Signature) {
    const found = await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    if (!found) throw new Error("the transaction isn't served");
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const slot = await world.rpc.getSlot({ commitment: "finalized" }).send();
      if (slot >= found.slot) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("the surfnet didn't finalize the slot");
  }

  /** A JSON value of what kit returns: its bigints as numbers, as the node sent them. */
  const asJson = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (_, inner) =>
        typeof inner === "bigint" ? Number(inner) : inner
      )
    );

  test(
    "the settle job collects Bench's half; what Bench's program did is read from the chain's finalized history with the amounts of its own events, although the pull's log is cut",
    async () => {
      const { owner, mint } = await launchedToken("records", [SOL]);
      const trader = await world.trader(20n);
      await world.buy(trader, mint, 4n * SOL);

      // The settle job, as `npm run settle-sales -- --run` runs it: Bench's
      // half of the fees is over its minimum, so it collects. What it takes
      // from this token is Bench's half as read just before.
      const { lamports: due, paused } = await readCollectableFees(
        { owner: world.walletOf(owner), mint },
        { accounts: createAccountReader(RPC!) }
      );
      expect(paused).toBe(false);
      expect(due).toBeGreaterThan(10_000_000n);
      const lines: string[] = [];
      await world.tick();
      const report = await settleSales(
        {
          ...(await createSettleDependencies({
            benchPayer: world.payer,
            rpcUrl: RPC!,
            trustLevels: world.levels,
            print: (line) => lines.push(line),
          })),
          sender: world.sender(),
          now: () => world.clock,
        },
        { mode: "run", maxLamports: SOL }
      );
      console.log(lines.map((line) => `[dlmm-e2e] ${line}`).join("\n"));
      expect(report.stopped).toBeUndefined();
      expect(report.feeReadFailures).toBe(0);
      expect(report.feesCollectedLamports ?? 0n).toBeGreaterThan(0n);

      // The owner's claim pays their half and what the collection left them.
      const shown = await claimable(owner, mint);
      expect(shown.waiting).toBeGreaterThan(0n);
      const claimed = await claimFees(await askedClaim(owner, mint), {
        fetch: benchClaims(owner),
        chain: claimChain(),
        signTransaction: (wire) => world.signAsMember(owner, wire),
      });
      expect(claimed.payout.owner).toBe(shown.owner);

      // A buy, then the pull, whose log is cut.
      await world.buy(trader, mint, SOL);
      await fundForPull(owner);
      const walletBefore = await world.balance(world.walletOf(owner));
      const pulled = await pull(owner);
      const fee = BigInt((await transactionOf(pulled)).meta!.fee);
      const paid =
        (await world.balance(world.walletOf(owner))) - walletBefore + fee;
      await finalized(pulled);

      const history = createChainHistory(RPC!);
      const launch = await readFinalizedLaunch(history, mint);
      expect(launch).not.toBeNull();
      const store = createMemoryTokenEventStore();
      const deps = {
        rpc: history,
        store,
        launchCounts: async () => launch,
      };
      const token = { mint, launchRecord: launch!.address };
      const sync = await syncTokenEvents(deps, token);
      expect(sync).toMatchObject({
        unreadable: 0,
        more: false,
        waiting: false,
        incomplete: false,
        pullsUnstored: 0,
        gaps: [],
      });
      const events = await store.events(mint);
      expect(events.map((event) => event.kind)).toEqual([
        "fees_collected",
        "fees_claimed",
        "pulled",
      ]);
      const [collection, claim, pullEvent] = events;
      expect(collection.benchFeesLamports).toBe(due);
      expect(claim.paidLamports).toBe(shown.owner);
      expect(pullEvent.paidLamports).toBe(paid);
      expect(pullEvent.signature).toBe(pulled);
      expect(await store.flagged()).toEqual([]);

      // The three as the node keeps them, for the event reader's unit test
      // (app/lib/server/program-actions.dlmm.fixture.test.ts).
      const record = process.env.DLMM_E2E_RECORD;
      if (record) {
        const transactions: Record<string, unknown> = {};
        for (const event of events)
          transactions[event.signature] = asJson(
            await world.rpc
              .getTransaction(event.signature, {
                commitment: "confirmed",
                encoding: "json",
                maxSupportedTransactionVersion: 1,
              } as never)
              .send()
          );
        mkdirSync(record.replace(/\/[^/]*$/, ""), { recursive: true });
        writeFileSync(
          record,
          `${JSON.stringify(
            {
              note: "Bench's DLMM Pro collection (sent by the settle job), the owner's claim and a pull of one token, on the DLMM Pro surfnet of tests/dlmm-e2e (offline, mainnet's DLMM Pro build), each transaction by its signature as getTransaction gives it (encoding json, version 1 supported), and the events Bench's reader stored for them. The pull's log is cut by the node.",
              mint,
              events: asJson(events),
              transactions,
            },
            null,
            2
          )}\n`
        );
      }
    },
    TIMEOUT_MS
  );

  test(
    "a pool DLMM Pro opened after Bench collected: the owner's page says pulls have ended and offers what waits; the claim through the page and the relay pays exactly that, without touching the pool; then claims have ended, and both stay so",
    async () => {
      const { owner, mint } = await launchedToken("opened", [SOL]);
      await world.buy(await world.trader(), mint, SOL);
      const { record } = await world.dlmmPool(mint);

      // Bench collects its half while the pool is closed: the owner's half
      // then waits in the token's SOL vault.
      const upkeep = {
        accounts: createAccountReader(RPC!),
        sender: world.sender(),
      };
      const due = await claimable(owner, mint);
      expect(due.bench).toBeGreaterThan(0n);
      expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
        status: "collected",
        lamports: due.bench,
      });
      const waiting = (await claimable(owner, mint)).waiting;
      expect(waiting).toBe(due.owner);

      // DLMM Pro's mark that the target was reached, written by hand: the
      // real way there is buying the whole range.
      const found = (await world.account(record.pool))!;
      const data = Uint8Array.from(found.data);
      data[OPENED_AT] = 1;
      await writeAccount(RPC!, record.pool, {
        owner: found.owner,
        lamports: found.lamports,
        data,
      });

      // The owner's page: pulls have ended, and what waits is offered.
      const loaded = await page(owner);
      expect(loaded.status).toBe("pool-opened");
      if (loaded.status !== "pool-opened") throw new Error(loaded.status);
      const shown = await loadClaimable(
        createFeeChainReader(RPC!),
        BENCH_PROGRAM_ADDRESS,
        {
          owner: world.walletOf(owner),
          mint,
          pool: record.pool,
          dlmm: loaded.dlmm,
        }
      );
      expect(shown).toMatchObject({
        fees: 0n,
        bench: 0n,
        waiting,
        owner: waiting,
        refusal: null,
        payable: true,
        opened: true,
      });
      const view = myTokenOf(loaded, Number(world.clock));
      expect(claimBoxOf(view, shown, String)).toEqual({
        kind: "offer",
        payout: waiting,
        opened: true,
      });
      expect(await pullBox(owner, mint, loaded)).toEqual({ kind: "ended" });
      expect(await trustedWith(owner, mint)).toBe(0n);
      // Bench's collection stays refused: nothing is read to collect.
      expect(
        (
          await readCollectableFees(
            { owner: world.walletOf(owner), mint },
            upkeep
          )
        ).lamports
      ).toBe(0n);

      // The claim, as the page sends it through Bench's routes: it pays
      // exactly what waited, and the pool and the position are as they were.
      const before = {
        wallet: await world.balance(world.walletOf(owner)),
        pool: (await world.account(record.pool))!.data,
        position: (await world.account(record.position))!.data,
      };
      const claimed = await claimFees(await askedClaim(owner, mint), {
        fetch: benchClaims(owner),
        chain: claimChain(),
        signTransaction: (wire) => world.signAsMember(owner, wire),
      });
      world.sent.push(claimed.signature as Signature);
      expect(claimed.payout).toEqual({ owner: waiting, bench: 0n });
      expect(await world.balance(world.walletOf(owner))).toBe(
        before.wallet + waiting
      );
      expect((await world.account(record.pool))!.data).toEqual(before.pool);
      expect((await world.account(record.position))!.data).toEqual(
        before.position
      );
      // Its event, read as Bench's records read it: no fees, none for Bench,
      // and what waited paid.
      const signature = claimed.signature as Signature;
      const { actions, unreadable } = readBenchActions(
        toWatchTransaction(
          signature,
          (await transactionOf(signature)) as unknown as RpcTransaction
        ),
        { mint }
      );
      expect(unreadable).toBe(false);
      expect(actions).toEqual([
        {
          kind: "fees_claimed",
          event: {
            kind: "fees_claimed",
            mint,
            feesClaimed: 0n,
            benchFees: 0n,
            paid: waiting,
          },
        },
      ]);

      // Nothing waits now: the next claim box says claims have ended, Bench
      // refuses a claim, and the pull stays ended.
      const again = await page(owner);
      expect(again.status).toBe("pool-opened");
      const after = await claimable(owner, mint);
      expect(after).toMatchObject({
        fees: 0n,
        owner: 0n,
        refusal: "claims_ended",
        payable: false,
        opened: true,
      });
      expect(
        claimBoxOf(myTokenOf(again, Number(world.clock)), after, String)
      ).toEqual({
        kind: "refused",
        why: claimRefusalText("claims_ended", String, after),
      });
      await expect(
        prepareClaimFees(
          { id: owner },
          {
            accounts: createAccountReader(RPC!),
            memberWallet: async (id) => world.walletOf(id),
            allow: () => true,
            benchPayer: world.payer,
            rpc: createClaimFeesRpc(RPC!),
          }
        )
      ).rejects.toMatchObject({ code: "claims_ended" });
      expect(await pullBox(owner, mint, again)).toEqual({ kind: "ended" });
      expect(await trustedWith(owner, mint)).toBe(0n);
    },
    TIMEOUT_MS
  );

  /** The token's pool as Bench reads it whatever its status (app/lib/dlmm/pool.ts: anyStatus), and that status. */
  async function poolAnyStatus(mint: Address) {
    const { record } = await world.dlmmPool(mint);
    const [pool, floorTickArray, topTickArray, position] =
      await createAccountReader(RPC!).getAccounts([
        record.pool,
        record.tickArrayLower,
        record.tickArrayUpper,
        record.position,
      ]);
    return {
      record,
      status: decodeDlmmPool(pool!.data).poolStatus,
      pool: benchPoolOf(
        {
          address: record.pool,
          mint,
          pool,
          floorTickArray,
          topTickArray,
          position,
        },
        { anyStatus: true }
      ),
    };
  }

  /**
   * A trade of `trader`'s on the token's pool, built as the trade box builds
   * one from the pool read whatever its status, sent without the node's
   * simulation: DLMM Pro's error code, null where the trade landed.
   */
  async function tradeCode(
    trader: KeyPairSigner,
    mint: Address,
    side: "buy" | "sell",
    amountIn: bigint
  ): Promise<number | null> {
    const { pool } = await poolAnyStatus(mint);
    const input = {
      trader,
      side,
      amountIn,
      minimumOut: 1n,
      referralAccount: null,
      wsol: ownWsol(),
    };
    const { err } = await world.sendUnchecked(
      trader,
      await wrapTradeSwap(
        mint,
        input,
        await getDlmmSwapInstruction(pool!, {
          ...input,
          wsolAccount: await findTradeWsolAccount(
            trader.address,
            input.wsol.seed
          ),
        })
      )
    );
    if (err === null) return null;
    return Number(
      (
        (err as { InstructionError?: [unknown, { Custom?: number }] })
          ?.InstructionError?.[1] ?? {}
      ).Custom
    );
  }

  test(
    "a pool Meteora paused (its swaps, its adding or both switched off): trades stop while swaps are off and the pull in every state, so \"trusted with\" says 0; the owner's claim and Bench's collection go on, each paying what the pages read; switched on again, a buy and a pull land",
    async () => {
      const { owner, mint } = await launchedToken("paused", [SOL]);
      const trader = await world.trader(50n);
      // Meteora's operator, as a stand-in that may set a pool's status.
      const operator = await writeDlmmStandInOperator(
        RPC!,
        DLMM_OPERATOR_SETS_POOL_STATUS
      );
      const upkeep = {
        accounts: createAccountReader(RPC!),
        sender: world.sender(),
      };
      const { record } = await world.dlmmPool(mint);
      for (const status of [1, 2, 3]) {
        const swapsOff = (status & 1) !== 0;
        await world.buy(trader, mint, 2n * SOL);
        await setDlmmPoolStatus(RPC!, record.pool, status, operator);
        expect((await poolAnyStatus(mint)).status).toBe(status);

        // Trades: DLMM Pro refuses them while swaps are off, and the trade
        // box reads no pool to trade on then.
        const { tokens } = await findTraderAccounts(trader.address, mint);
        const held = (await world.tokenAccount(tokens))!.amount;
        const refusedWhileOff = swapsOff
          ? DLMM_INVALID_ACTIVATION_ACCESS
          : null;
        expect(await tradeCode(trader, mint, "buy", SOL / 10n)).toBe(
          refusedWhileOff
        );
        expect(await tradeCode(trader, mint, "sell", held / 10n)).toBe(
          refusedWhileOff
        );
        const box = await loadTradeState(createTradeChainReader(RPC!), {
          programId: BENCH_PROGRAM_ADDRESS,
          number: (await world.tokenState(owner)).number,
          mint,
          pool: record.pool,
          member: {
            wallet: trader.address,
            ...(await findTraderAccounts(trader.address, mint)),
          },
          treasury: null,
        });
        expect(box === null).toBe(swapsOff);

        // The owner's page: no pull while anything is switched off, and it
        // says so, where it used to say there was nothing to pull.
        const loaded = await page(owner);
        expect(loaded).toEqual({
          status: "pool-paused",
          mint,
          pool: record.pool,
          pulls: 0,
          dlmm: await dlmmPoolAccountsOf(record),
        });
        expect(await pullBox(owner, mint, loaded)).toEqual({ kind: "paused" });

        // The fees: the owner's page reads them, Bench's collection takes
        // its half, the owner's claim pays theirs, each to the lamport.
        const shown = await claimable(owner, mint);
        expect(shown.fees).toBeGreaterThan(0n);
        expect(shown.payable).toBe(true);
        expect(
          claimBoxOf(myTokenOf(loaded, Number(world.clock)), shown, String)
        ).toEqual({ kind: "offer", payout: shown.owner });
        expect(
          (
            await readCollectableFees(
              { owner: world.walletOf(owner), mint },
              upkeep
            )
          ).lamports
        ).toBe(shown.bench);
        expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
          status: "collected",
          lamports: shown.bench,
        });
        expect((await claimable(owner, mint)).owner).toBe(shown.owner);
        const before = await world.balance(world.walletOf(owner));
        const claimed = await claimFees(await askedClaim(owner, mint), {
          fetch: benchClaims(owner),
          chain: claimChain(),
          signTransaction: (wire) => world.signAsMember(owner, wire),
        });
        world.sent.push(claimed.signature as Signature);
        expect(claimed.payout.owner).toBe(shown.owner);
        expect(await world.balance(world.walletOf(owner))).toBe(
          before + shown.owner
        );

        // The pull: DLMM Pro refuses it in every such state, so "trusted
        // with" says 0, and the owner's page offers none (my-token/screen.ts).
        // One built from a read just before the pause, sent anyway, is
        // refused in simulation.
        expect(await trustedWith(owner, mint)).toBe(0n);
        await fundForPull(owner);
        expect(await pullBox(owner, mint, await page(owner))).toEqual({
          kind: "paused",
        });
        const refused = await pullFrom(
          owner,
          pageBeforePause(record.pool)
        ).then(
          () => null,
          (error: unknown) => error
        );
        expect(refused).toBeInstanceOf(PullRequestError);
        expect((refused as PullRequestError).code).toBe("simulation_failed");
        expect(
          (refused as PullRequestError).logs?.some((line) =>
            line.includes(`Error Number: ${DLMM_INVALID_ACTIVATION_ACCESS}.`)
          )
        ).toBe(true);

        await setDlmmPoolStatus(RPC!, record.pool, 0, operator);
      }

      // Switched on again: a buy, the page offers the pull, and it lands on
      // the floor.
      await world.buy(trader, mint, SOL);
      expect(await trustedWith(owner, mint)).toBeGreaterThan(0n);
      await fundForPull(owner);
      const reopened = await page(owner);
      expect(reopened.status).toBe("ready");
      expect(await pullBox(owner, mint, reopened)).toEqual({ kind: "offer" });
      await pull(owner);
      const { pool } = await world.dlmmPool(mint);
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
    },
    TIMEOUT_MS
  );

  // ------------------------------------------------- what was done, read back and watched

  /** What a holder buys before each of the pulls that are watched. */
  const WATCHED_BUY = SOL;
  /** What Bench's program did on the watched tokens, as the reader stores it. */
  const eventStore = createMemoryTokenEventStore();

  /**
   * Three tokens' history, made once, for the read-back and the watch
   * below:
   * - the first owner pulls after a buy and again after another buy, with
   *   nobody selling in between; a third time from a page read just before
   *   a holder sold;
   * - the second owner pulls after a buy; then a holder buys and sells,
   *   Bench collects its half of the fees, the holder sells again and the
   *   owner claims theirs; after another buy the owner pulls again;
   * - the third owner never pulls: two claims and a collection.
   */
  async function makeWatched() {
    const holder = await world.wallet(100n * SOL);
    const upkeep = {
      accounts: createAccountReader(RPC!),
      sender: world.sender(),
    };
    const first = await launchedToken("watch_a", [SOL]);
    const second = await launchedToken("watch_b", [SOL]);
    const third = await launchedToken("watch_c", [SOL]);
    const collect = async (mint: Address) => {
      const outcome = await collectFees(mint, upkeep, { minLamports: 1n });
      if (outcome.status !== "collected")
        throw new Error(`no collection: ${JSON.stringify(outcome)}`);
    };

    await buy(holder, first.mint, 2n * WATCHED_BUY);
    await fundForPull(first.owner);
    const firstPull = await pull(first.owner);
    await buy(holder, first.mint, WATCHED_BUY);
    const again = await pull(first.owner);

    await buy(holder, second.mint, 2n * WATCHED_BUY);
    await fundForPull(second.owner);
    const beforeSales = await pull(second.owner);
    const bought = await buy(holder, second.mint, 3n * WATCHED_BUY);
    const sales = [await sell(holder, second.owner, second.mint, bought / 4n)];
    await collect(second.mint);
    sales.push(await sell(holder, second.owner, second.mint, bought / 4n));
    // The claim takes the second sale's fees out of the pool, and pays
    // the owner what the collection left for them with their half.
    await claim(second.owner, second.mint);
    await buy(holder, second.mint, WATCHED_BUY);
    const afterSales = await pull(second.owner);

    await buy(holder, third.mint, 3n * WATCHED_BUY);
    await claim(third.owner, third.mint);
    await buy(holder, third.mint, WATCHED_BUY);
    await collect(third.mint);
    await buy(holder, third.mint, WATCHED_BUY);
    await claim(third.owner, third.mint);

    // The first owner's last pull. Their page reads the chain, a holder
    // sells half of what they just bought, and the owner pulls from what
    // the page read before that sale.
    const boughtLast = await buy(holder, first.mint, WATCHED_BUY);
    const read = await page(first.owner);
    const shown = await trustedWith(first.owner, first.mint);
    const sale = await sell(holder, first.owner, first.mint, boughtLast / 2n);
    const left = await trustedWith(first.owner, first.mint);
    const fees = await claimable(first.owner, first.mint);
    const walletBefore = await world.balance(world.walletOf(first.owner));
    const outcome = await pullWith(first.owner, read);
    if (outcome.status !== "landed")
      throw new Error(`the pull didn't land: ${JSON.stringify(outcome)}`);
    const last = outcome.signature as Signature;
    world.sent.push(last);
    landedPulls.push(last);
    return {
      holder,
      tokens: [first, second, third] as const,
      /** The five watched pulls, in the order they landed. */
      pulls: { first: firstPull, again, beforeSales, afterSales, last },
      /** The holder's two sales of the second token before its owner's second pull. */
      sales,
      /** Around the first owner's last pull: what "trusted with" said before and after the holder's sale, what waited for the owner, and what reached their wallet. */
      staged: {
        sale,
        shown,
        left,
        owed: fees.owner,
        gained:
          (await world.balance(world.walletOf(first.owner))) - walletBefore,
      },
    };
  }
  let watchedOnce: ReturnType<typeof makeWatched> | undefined;
  const watched = () => (watchedOnce ??= makeWatched());

  /**
   * The watched tokens' events read into `eventStore` from the chain's
   * finalized history, once: each token's report, in the tokens' order.
   */
  async function readWatched() {
    const { tokens, pulls } = await watched();
    await finalized(pulls.last);
    const history = createChainHistory(RPC!);
    const reports = [];
    for (const { mint } of tokens) {
      const launch = await readFinalizedLaunch(history, mint);
      if (!launch) throw new Error("the launch record isn't final");
      const deps = {
        rpc: history,
        store: eventStore,
        launchCounts: async () => launch,
      };
      reports.push({
        mint,
        deps,
        token: { mint, launchRecord: launch.address },
        report: await syncTokenEvents(deps, {
          mint,
          launchRecord: launch.address,
        }),
      });
    }
    return reports;
  }
  let readOnce: ReturnType<typeof readWatched> | undefined;
  const readBack = () => (readOnce ??= readWatched());

  /**
   * Every watched pull checked for SOL taken out of its pool before it
   * (app/lib/server/pull-watch.ts), once, the facts kept in `eventStore`:
   * each pull with its check.
   */
  async function checkWatched() {
    await readBack();
    const history = createChainHistory(RPC!);
    for (const pull of await eventStore.uncheckedPulls()) {
      const launch = await readFinalizedLaunch(history, pull.mint);
      // A DLMM Pro pool's two accounts: the watch reads what left the one
      // that holds its wrapped SOL.
      const vaults = await readFinalizedVaults(history, launch!.pool);
      const { record } = await world.dlmmPool(pull.mint);
      expect(vaults).toEqual({
        tokenVault: record.reserveX,
        solVault: record.reserveY,
      });
      const result = await checkPull(
        {
          rpc: history,
          benchEvents: async (transaction, mint) =>
            benchEventsOf(transaction, { mint }),
          benchPayer: world.payer.address,
        },
        {
          signature: pull.signature,
          slot: pull.slot,
          blockTime: pull.blockTime,
          mint: pull.mint,
          tokenVault: vaults!.tokenVault,
          solVault: vaults!.solVault,
          paidLamports: pull.paidLamports ?? 0n,
          keptLamports: pull.keptLamports ?? 0n,
        }
      );
      if (!("checked" in result))
        throw new Error(`a pull couldn't be checked: ${result.unchecked}`);
      await eventStore.recordCheck(result.checked);
    }
    return await eventStore.checks();
  }
  let checkedOnce: ReturnType<typeof checkWatched> | undefined;
  const checkBack = () => (checkedOnce ??= checkWatched());

  /** The watched pulls' signatures as the relay handed them to the cluster, in that order. */
  async function watchedSubmissions(): Promise<Signature[]> {
    const { tokens } = await watched();
    const owners = new Set<string>(tokens.map(({ owner }) => owner));
    return submitted
      .filter(({ owner }) => owners.has(owner))
      .map(({ signature }) => signature);
  }

  test(
    "a holder sells just before a pull: the pull, built from what the page read before the sale, lands all the same and pays what is left",
    async () => {
      const { tokens, pulls, staged } = await watched();
      const [first] = tokens;
      const event = await pulledEvent(pulls.last, first.mint);
      expect(event.pulls).toBe(3);
      expect(event.restartPending).toBe(false);
      // Less than the page showed, and less than the buy put in: the
      // holder took part of it back first. Exactly what was left in the
      // pool for the owner once the sale had landed, and the fees.
      expect(staged.left < staged.shown).toBe(true);
      expect(event.paid).toBe(staged.left + staged.owed);
      expect(staged.gained).toBe(event.paid - PULL_FEE_LAMPORTS);
      expect(event.paid < WATCHED_BUY).toBe(true);
      expect(event.paid > WATCHED_BUY / 4n).toBe(true);
      const { record, pool } = await world.dlmmPool(first.mint);
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
      console.log(
        `[dlmm-e2e] a holder's sale just before a pull: "trusted with" went from ${staged.shown} to ${staged.left} lamports, and the pull paid ${event.paid}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "what Bench's program did is read from the chain's finalized history, the same whether a slot is read by its transactions or as its whole block: every pull, claim and collection, with the amounts its own event gave",
    async () => {
      const { tokens, pulls } = await watched();
      const [first, second, third] = tokens;
      for (const { mint, deps, token, report } of await readBack()) {
        // Read to its newest transaction from a list that was whole, and
        // nothing the launch record counts is missing.
        expect(report).toMatchObject({
          unreadable: 0,
          more: false,
          waiting: false,
          incomplete: false,
          pullsUnstored: 0,
          gaps: [],
        });
        expect(report.read).toBe(report.found);
        expect(report.read > 0).toBe(true);
        // A second look finds nothing new.
        expect(await syncTokenEvents(deps, token)).toMatchObject({
          found: 0,
          read: 0,
          stored: 0,
          gaps: [],
        });

        // The other way through a slot, which a crowded one takes: every
        // slot read as its whole block stores the same rows, in the same
        // order.
        const fromBlocks = createMemoryTokenEventStore();
        const blocks = await syncTokenEvents(
          { ...deps, store: fromBlocks, slotReadAsBlockAbove: -1 },
          token
        );
        expect(blocks).toMatchObject({
          read: report.read,
          stored: report.stored,
          unreadable: 0,
          more: false,
          waiting: false,
          incomplete: false,
          gaps: [],
        });
        expect(await fromBlocks.events(mint)).toEqual(
          await eventStore.events(mint)
        );
      }

      // What ran is read from each transaction's instructions, and every
      // one of them came with its event: no row is without its amounts,
      // and none says a transaction couldn't be read. The pulls' logs are
      // cut, which costs nothing: no amount is taken from a log.
      expect(await eventStore.flagged()).toEqual([]);

      // Each stored event is the program's own, amount for amount: read
      // here the test's own way, from the program's calls to itself.
      const stored = new Map<
        Address,
        Awaited<ReturnType<typeof eventStore.events>>
      >();
      for (const { mint } of tokens) {
        const events = await eventStore.events(mint);
        stored.set(mint, events);
        for (const event of events) {
          expect(event.mint).toBe(mint);
          switch (event.kind) {
            case "pulled": {
              const own = await pulledEvent(event.signature, mint);
              expect([
                event.pullNumber,
                event.paidLamports,
                event.keptLamports,
                event.feesLamports,
                event.benchFeesLamports,
                event.tokensSold,
                event.restartPending,
              ]).toEqual([
                own.pulls,
                own.paid,
                own.kept,
                own.feesClaimed,
                own.benchFees,
                own.tokensSold,
                own.restartPending,
              ]);
              break;
            }
            case "fees_claimed": {
              const own = await feesClaimedEvent(event.signature, mint);
              expect([
                event.paidLamports,
                event.feesLamports,
                event.benchFeesLamports,
              ]).toEqual([own.paid, own.feesClaimed, own.benchFees]);
              break;
            }
            case "fees_collected": {
              const own = await feesCollectedEvent(event.signature, mint);
              expect([
                event.keptLamports,
                event.feesLamports,
                event.benchFeesLamports,
              ]).toEqual([own.kept, own.feesClaimed, own.benchFees]);
              break;
            }
            default:
              // No other kind is stored for a token on DLMM Pro: a pull
              // there leaves no restart for anyone to finish.
              throw new Error(`a stored event of kind ${event.kind}`);
          }
        }
      }
      const kinds = (mint: Address) =>
        stored.get(mint)!.map((event) => event.kind);
      const pullsOf = (mint: Address) =>
        stored.get(mint)!.filter((event) => event.kind === "pulled");

      // The first owner pulled three times, the last time after the
      // holder's sale; nothing else of Bench's happened on their token.
      expect(kinds(first.mint)).toEqual(["pulled", "pulled", "pulled"]);
      expect(pullsOf(first.mint).map((event) => event.signature)).toEqual([
        pulls.first,
        pulls.again,
        pulls.last,
      ]);
      expect(pullsOf(first.mint).map((event) => event.pullNumber)).toEqual([
        1, 2, 3,
      ]);
      // The second owner: a pull, Bench's collection, their claim, a pull.
      // Neither pull left anything owed.
      expect(kinds(second.mint)).toEqual([
        "pulled",
        "fees_collected",
        "fees_claimed",
        "pulled",
      ]);
      expect(
        pullsOf(second.mint).map((event) => [
          event.signature,
          event.pullNumber,
          event.restartPending,
        ])
      ).toEqual([
        [pulls.beforeSales, 1, false],
        [pulls.afterSales, 2, false],
      ]);
      // The third owner never pulled: claims and a collection only.
      expect(kinds(third.mint)).toEqual([
        "fees_claimed",
        "fees_collected",
        "fees_claimed",
      ]);

      // Every pull the relay handed to the cluster is stored, and no other.
      expect(
        [...pullsOf(first.mint), ...pullsOf(second.mint)]
          .map((event) => event.signature)
          .sort()
      ).toEqual([...(await watchedSubmissions())].sort());
      console.log(
        `[dlmm-e2e] events read back: ${tokens
          .map(({ mint }) => kinds(mint).length)
          .join(", ")} for the three tokens`
      );
    },
    TIMEOUT_MS
  );

  test(
    "every pull is checked for SOL taken out of its pool before it: none before the pulls nobody sold into, the holder's sales but nothing of Bench's own before the one after them, and the holder's sale before the last one",
    async () => {
      const { tokens, pulls, sales, staged } = await watched();
      const [, second] = tokens;
      const checks = await checkBack();
      expect(checks.map(({ pull }) => pull.signature).sort()).toEqual(
        [...(await watchedSubmissions())].sort()
      );
      const judged = (signature: Signature) => {
        const { pull, check } = checks.find(
          (entry) => entry.pull.signature === signature
        )!;
        return { check, ...pullVerdict(check, pull) };
      };
      // Each came through Bench's relay, signed by Bench's payer as the
      // pull's payer (the owner paid its fee): its window is the 151
      // blocks its blockhash can have lived.
      for (const { check } of checks) {
        expect(check.windowStartSlot).not.toBeNull();
        expect(check.windowStartSlot! < check.slot).toBe(true);
      }

      // Before these, people only bought. The first owner's second pull
      // has their first one in its context: the owner's own, which isn't
      // SOL anyone took from them.
      for (const signature of [pulls.first, pulls.again, pulls.beforeSales])
        expect(judged(signature)).toMatchObject({
          verdict: "clean",
          outflows: [],
        });

      // Before the second owner's second pull a holder sold twice, Bench
      // collected its fees and the owner claimed theirs. The sales took
      // SOL out; Bench's own two transactions took fees out of the pool
      // too, and are accounted for by their events, to the lamport: only
      // the sales are left.
      const benchOwn = new Set(
        (await eventStore.events(second.mint)).map((event) => event.signature)
      );
      const later = judged(pulls.afterSales);
      expect(later.check.outflows.map((outflow) => outflow.signature)).toEqual(
        sales
      );
      for (const outflow of later.check.outflows) {
        expect(benchOwn.has(outflow.signature)).toBe(false);
        // A sale: tokens went into the pool as SOL came out.
        expect(outflow.tokenDelta > 0n).toBe(true);
        expect(outflow.solOutLamports > 0n).toBe(true);
      }

      // The holder's sale just before the first owner's last pull, and
      // nothing else. A surfnet has one validator, so the sale's slot was
      // led by the validator of the pull's own block: a front-run.
      const flagged = judged(pulls.last);
      expect(
        flagged.check.outflows.map((outflow) => outflow.signature)
      ).toEqual([staged.sale]);
      const [outflow] = flagged.check.outflows;
      expect(outflow.tokenDelta > 0n).toBe(true);
      expect(outflow.solOutLamports > WATCHED_BUY / 4n).toBe(true);
      expect(outflow.slot < flagged.check.slot).toBe(true);
      expect(outflow.slot >= flagged.check.windowStartSlot!).toBe(true);
      expect(flagged.check.leader).not.toBeNull();
      expect(outflow.leader).toBe(flagged.check.leader);
      expect(flagged.verdict).toBe("front-run");
      expect(flagged.outflows.map((entry) => entry.signature)).toEqual([
        staged.sale,
      ]);
      console.log(
        `[dlmm-e2e] the watch: ${checks.length} pulls checked; the sale before the last pull took ${outflow.solOutLamports} lamports, ${flagged.check.slot - outflow.slot} slots before it`
      );
    },
    TIMEOUT_MS
  );

  test(
    "the job reads and checks the same way: not ok while a finding waits for a decision, ok once someone has settled it",
    async () => {
      const { tokens, pulls, staged } = await watched();
      const checks = await checkBack();
      const lines: string[] = [];
      const store = createMemoryTokenEventStore();
      const deps = {
        ...createIndexDependencies({
          rpcUrl: RPC!,
          store,
          print: (line) => lines.push(line),
        }),
        // The watched tokens only: the surfnet holds others.
        listLiveTokens: async () => tokens.map(({ mint }) => ({ mint })),
        blocklist: [],
        reviewed: [],
      };
      // A dry run stores nothing.
      expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({
        ok: true,
      });
      expect(await store.events(tokens[0].mint)).toEqual([]);

      // A run stores what the reader stored token by token, and checks
      // each pull the same way: the holder's sale before the last one is a
      // finding.
      expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
      for (const { mint } of tokens)
        expect(await store.events(mint)).toEqual(await eventStore.events(mint));
      const checked = await store.checks();
      expect(checked).toEqual(checks);
      console.log(lines.map((line) => `[dlmm-e2e] ${line}`).join("\n"));
      // Counts only: no mint and no signature.
      const text = lines.join("\n");
      for (const { mint } of tokens) expect(text).not.toContain(mint);
      for (const signature of await watchedSubmissions())
        expect(text).not.toContain(signature);

      // The report shows the finding with its evidence.
      const report: string[] = [];
      expect(
        await indexTokens(
          { ...deps, print: (line) => report.push(line) },
          { mode: "report" }
        )
      ).toEqual({ ok: false });
      expect(report.join("\n")).toContain(`front-run: pull ${pulls.last}`);
      expect(report.join("\n")).toContain(staged.sale);

      // Settled by a person: every flagged pull listed as reviewed.
      const reviewed = checked
        .filter(({ pull, check }) =>
          ["front-run", "leak suspected"].includes(
            pullVerdict(check, pull).verdict
          )
        )
        .map(({ pull }) => ({
          signature: pull.signature as string,
          settles: ["front-run", "leak suspected"] as const,
          reason: "the end-to-end test's own sale",
          since: "2026-11-11",
        }));
      expect(reviewed.some(({ signature }) => signature === pulls.last)).toBe(
        true
      );
      expect(await indexTokens({ ...deps, reviewed }, { mode: "run" })).toEqual(
        { ok: true }
      );
    },
    TIMEOUT_MS
  );

  test(
    "one transaction that collects for two tokens is read for both: each token has its own row, whichever is read first",
    async () => {
      const { tokens, holder } = await watched();
      const pair = [tokens[1], tokens[2]];
      // Both tokens read up to now, so that what follows is all that is
      // new.
      const read = await readBack();
      for (const { deps, token } of read) await syncTokenEvents(deps, token);

      // Fees for both positions: the holder buys each token. Then anyone
      // can collect for both in one transaction; here the holder pays.
      for (const { mint } of pair) await buy(holder, mint, WATCHED_BUY / 10n);
      const both = await world.send(
        holder,
        await Promise.all(
          pair.map(async ({ owner, mint }) => {
            const { record } = await world.dlmmPool(mint);
            const instruction = await buildDlmmCollectFeesInstruction({
              payer: holder.address,
              owner: world.walletOf(owner),
              mint,
              accounts: await dlmmPoolAccountsOf(record),
            });
            // The builder names the payer through a signer of its own;
            // here the holder's wallet signs, as the fee payer.
            return {
              ...instruction,
              accounts: instruction.accounts?.map(({ address, role }) => ({
                address,
                role,
              })),
            };
          })
        )
      );
      await finalized(both);

      // The program's two events, read the test's own way: one call of
      // the program to itself after each collection, in their order.
      const own: FeesCollectedEvent[] = [];
      for (const { mint } of pair)
        own.push(await feesCollectedEvent(both, mint));
      expect(
        (await ownEvents(both)).map(
          (bytes) => getFeesCollectedEventDecoder().decode(bytes).mint
        )
      ).toEqual(pair.map(({ mint }) => mint));

      // The token whose instruction came second is read first.
      for (const { mint } of [...pair].reverse()) {
        const { deps, token } = read.find((entry) => entry.mint === mint)!;
        expect(await syncTokenEvents(deps, token)).toMatchObject({
          read: 1,
          stored: 1,
          unreadable: 0,
          incomplete: false,
          gaps: [],
        });
      }
      for (const event of own) {
        expect(event.benchFees > 0n).toBe(true);
        const row = (await eventStore.events(event.mint)).at(-1)!;
        expect([
          row.signature,
          row.ordinal,
          row.kind,
          row.keptLamports,
          row.feesLamports,
          row.benchFeesLamports,
        ]).toEqual([
          both,
          0,
          "fees_collected",
          event.kept,
          event.feesClaimed,
          event.benchFees,
        ]);
      }
      expect(await eventStore.flagged()).toEqual([]);

      // A DLMM Pro collection's amounts are its event's alone: the
      // program's call to itself, which no log can cut off and nobody
      // else can write. With the logs gone, the reader takes exactly that.
      const landed = await createChainHistory(RPC!).transaction(both);
      expect(landed?.instructions).not.toBeNull();
      for (const event of own) {
        const [collect] = benchInstructionsAt(
          landed!.instructions!,
          event.mint
        );
        expect(collect.kind).toBe("fees_collected");
        expect(
          readBenchActions(
            { instructions: landed!.instructions, logMessages: null },
            { mint: event.mint }
          )
        ).toEqual({
          unreadable: false,
          actions: [
            {
              kind: "fees_collected",
              event: {
                kind: "fees_collected",
                mint: event.mint,
                feesClaimed: event.feesClaimed,
                benchFees: event.benchFees,
                kept: event.kept,
              },
            },
          ],
        });
      }
      console.log(
        `[dlmm-e2e] one transaction collected for two tokens: ${own
          .map((event) => event.benchFees)
          .join(" and ")} lamports for Bench, each stored under its own token`
      );
    },
    TIMEOUT_MS
  );

  test(
    "every transaction was version 1; a pull is the passkey's check and the pull itself, paid by the owner, a claim is the claim alone, paid by Bench's payer, each signed by both",
    async () => {
      const versionOf = async (signature: Signature) =>
        (await transactionOf(signature)).version;
      for (const signature of world.sent)
        expect(await versionOf(signature)).toBe(1);
      // Every pull that landed, each submitted once, and nothing else was
      // submitted: what Bench refuses is refused before its payer signs.
      expect(landedPulls.length).toBeGreaterThanOrEqual(10);
      expect(submitted.map(({ signature }) => signature)).toEqual(landedPulls);
      expect(new Set(landedPulls).size).toBe(landedPulls.length);

      // A pull as an owner's browser built it: the owner's wallet first,
      // as the fee payer, then Bench's payer. Two instructions: the
      // passkey's check, which a program of the chain's own makes, and the
      // pull. No tip: a surfnet has no Jito.
      if (!aPull || !aClaim)
        throw new Error("no pull or no claim of this run was kept");
      const pulled = getTransactionDecoder().decode(
        getBase64Encoder().encode(aPull.wire)
      );
      expect(Object.keys(pulled.signatures)).toEqual([
        aPull.owner,
        world.payer.address,
      ]);
      const pullMessage = getCompiledTransactionMessageDecoder().decode(
        pulled.messageBytes
      );
      expect(pullMessage.version).toBe(1);
      if (pullMessage.version !== 1) return;
      const pullInstructions =
        decompileTransactionMessage(pullMessage).instructions;
      expect(pullInstructions).toHaveLength(2);
      expect(pullInstructions[0].programAddress).not.toBe(
        BENCH_PROGRAM_ADDRESS
      );
      expect(pullInstructions[1].programAddress).toBe(BENCH_PROGRAM_ADDRESS);
      expect(
        DLMM_WITHDRAW_ALL_DISCRIMINATOR.every(
          (byte, at) => pullInstructions[1].data?.[at] === byte
        )
      ).toBe(true);
      console.log(
        `[dlmm-e2e] a pull is ${getBase64Encoder().encode(aPull.wire).length} bytes as a version 1 transaction`
      );
      // A claim as an owner's browser signed it, before Bench's payer did:
      // the same two signers, Bench's payer first as the fee payer, one
      // instruction, no passkey.
      const claimed = getTransactionDecoder().decode(
        getBase64Encoder().encode(aClaim.wire)
      );
      expect(Object.keys(claimed.signatures)).toEqual([
        world.payer.address,
        aClaim.owner,
      ]);
      const claimMessage = getCompiledTransactionMessageDecoder().decode(
        claimed.messageBytes
      );
      expect(claimMessage.version).toBe(1);
      if (claimMessage.version !== 1) return;
      const claimInstructions =
        decompileTransactionMessage(claimMessage).instructions;
      expect(claimInstructions).toHaveLength(1);
      expect(claimInstructions[0].programAddress).toBe(BENCH_PROGRAM_ADDRESS);
      expect(
        DLMM_CLAIM_FEES_DISCRIMINATOR.every(
          (byte, at) => claimInstructions[0].data?.[at] === byte
        )
      ).toBe(true);
      console.log(
        `[dlmm-e2e] a claim is ${getBase64Encoder().encode(aClaim.wire).length} bytes as a version 1 transaction`
      );
    },
    TIMEOUT_MS
  );
});
