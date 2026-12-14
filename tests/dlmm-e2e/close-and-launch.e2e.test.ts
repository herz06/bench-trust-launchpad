/**
 * The close and the launch of a token on Meteora DLMM Pro, end to end on a
 * local surfnet with mainnet's DLMM Pro build (helpers.ts), through Bench's
 * own code: the owner's close through prepare and the relay, then the
 * launcher and the settle job as the server runs them
 * (app/lib/server/launcher.ts, dlmm-launch-chain.ts), then the payouts.
 *
 * - Before launches are open a close is refused, by Bench and by the
 *   program. Opening them can't be undone, so this is shown only where this
 *   file's world is the surfnet's first.
 * - The settings: new launches can go to DLMM Pro only while its template is
 *   for today's starting market cap.
 * - The close itself: one signature on a recent blockhash, two signatures'
 *   fee and the close's fixed priority fee for Bench's payer, a frozen
 *   sale, and nothing sent for the same close asked about again.
 * - A close whose blockhash runs out before it reaches the cluster: the
 *   browser's own code (app/lib/close-sale/client.ts) prepares and signs a
 *   fresh one, which lands, and the relay's own follow-up launches the
 *   smallest sale there is and pays it out.
 * - A sale closed another way while its relayed close is being sent: closed
 *   all the same, and the settle job launches it and pays it out.
 * - One transaction where both steps fit, read back check by check: the
 *   token's pool is the pool of the token and wrapped SOL through Bench's
 *   config, created by the token state, the program's PDA its partner with
 *   no share; the two steps make 37 and 19 of the 64 calls a transaction
 *   may make; Meteora keeps a tenth of the fee on the trusted sale's buy.
 * - Every future address funded below its rent beforehand: the two steps no
 *   longer fit 64 calls together, and the launcher sends them one after the
 *   other.
 * - A stranger's first step: it moves only the launch's guard out of
 *   Bench's vault, into the pool, leaves the second step's wrapped-SOL
 *   account, and costs its payer the rent of what it created. Then a
 *   stranger's index account for the pool, and the settle job finishing
 *   with the second step alone.
 * - Nobody else can create a token's pool: DLMM Pro creates a pool through
 *   Bench's config only with the signature of the program's PDA, so it
 *   refuses a stranger who signs as the config's authority themselves and
 *   one who names the PDA unsigned; once Bench's pool exists, its address is
 *   taken. Sent for real, and simulated the way the devnet script makes the
 *   same attempts (scripts/lib/dlmm-outside-pool.ts).
 * - A close that lapsed between the steps, then the second step alone after
 *   the next close.
 * - Payouts: floored shares, the tickets and the payout vault closed, the
 *   dust in Bench's vault, and nothing paid twice. Every transaction is
 *   version 1, and every owner has a pull key.
 * - Run 4 of the plan: whether the surfnet returns the program's calls to
 *   itself (its events) among a transaction's instructions.
 * - The devnet script's own read-back of a launch
 *   (scripts/lib/dlmm-devnet-launch.ts), which no test may run against
 *   devnet, held to the launches made here.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/close-and-launch.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  AccountRole,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Encoder,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getU32Encoder,
  getU64Encoder,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  fetchGlobal,
  fetchMaybePullKeys,
  findGlobalPda,
  findPullKeysPda,
  getFillBookSize,
  getTokenStateDecoder,
  getTokenStateEncoder,
  LAUNCH_GUARD_TOKENS,
  REOPEN_WAIT,
  SalePhase,
} from "@/app/generated/bench";
import { closeTrustedSale } from "@/app/lib/close-sale/client";
import { BENCH_LOADED_DATA_LIMIT } from "@/app/lib/chain/loaded-data";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "@/app/lib/chain/transactions";
import { decodeDlmmPool, isDlmmConfigPoolOf } from "@/app/lib/dlmm/accounts";
import { findDlmmPoolAddress } from "@/app/lib/dlmm/addresses";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
  findDlmmTokenAccounts,
  type DlmmLaunchAddresses,
} from "@/app/lib/dlmm/bench-addresses";
import { dlmmConfigOf } from "@/app/lib/dlmm/bench-settings";
import {
  dlmmLaunchTemplate,
  dlmmPresaleTokens,
} from "@/app/lib/dlmm/launch-template";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  POOL_TYPE_DYNAMIC,
} from "@/app/lib/dlmm/program";
import { WSOL_MINT_ADDRESS } from "@/app/lib/launch-addresses";
import { presaleFee, TOTAL_SUPPLY } from "@/app/lib/launch-template";
import {
  sendBenchTransaction,
  type SendOutcome,
} from "@/app/lib/server/bench-sender";
import {
  handleCloseSalePrepare,
  handleCloseSaleRelay,
} from "@/app/lib/server/close-sale-handlers";
import {
  prepareCloseSale,
  relayCloseSale,
  type CloseSaleDependencies,
} from "@/app/lib/server/close-sale-relay";
import {
  createCloseFollowUp,
  createCloseSaleRpc,
} from "@/app/lib/server/close-sale-runtime";
import {
  buildDlmmCreatePoolInstruction,
  buildDlmmLaunchInstruction,
  DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT,
} from "@/app/lib/server/dlmm-launch-chain";
import {
  buildCloseSaleInstruction,
  buildPayoutInstruction,
  listUnpaidTickets,
  readDlmmPoolRecord,
  readDlmmSettings,
  readLaunchRecord,
} from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  settleSales,
  simulateLaunch,
  verifyLaunch,
} from "@/app/lib/server/launcher";
import { createSettleDependencies } from "@/app/lib/server/launcher-runtime";
import {
  findFillBookAddress,
  findFillOrdersAddress,
  readFillBook,
  readFillOrders,
} from "@/app/lib/server/fill-chain";
import { fillOrders, tokensOf } from "@/app/lib/trusted-sale/fill";
import { NO_LIMIT } from "@/app/lib/trusted-sale/seal";
import { createRpcPullSubmitter } from "@/app/lib/server/pull-submitter";
import dlmmInterface from "../../anchor/idls/dlmm_pro.json";
import {
  dlmmEventOf,
  dlmmRunsOf,
  failedNames,
  tokenAmountOf,
} from "../../scripts/lib/dlmm-devnet";
import {
  callsOf,
  dlmmBetweenStepsChecks,
  dlmmFillChecks,
  dlmmFirstStepChecks,
  dlmmLaunchChecks,
  dlmmLaunchCostChecks,
  dlmmLaunchEventChecks,
  dlmmLaunchPathOf,
  dlmmRecordAddressesOf,
  dlmmSettingsChecks,
  dlmmStepOf,
  dlmmSwapEventsOf,
  MAX_TRANSACTION_CALLS,
  ownInstructionsOf,
  vaultMovesOf,
} from "../../scripts/lib/dlmm-devnet-launch";
import { customErrorAt } from "../../scripts/lib/dlmm-devnet-pull";
import {
  ANCHOR_ACCOUNT_NOT_SIGNER,
  findOutsidePoolAddresses,
  getOutsidePoolAttempt,
  getOutsidePoolInstruction,
  OUTSIDE_POOL_CASES,
  outsidePoolCreatorChecks,
  outsidePoolFreeChecks,
  outsidePoolInUseChecks,
  outsidePoolRefusalChecks,
  sameAccountsExist,
  type OutsidePoolAuthority,
} from "../../scripts/lib/dlmm-outside-pool";
import { writeAccount } from "../../scripts/lib/surfnet";
import {
  createDlmmWorld,
  type DlmmWorld,
  FRESH_ORIGIN,
  RPC,
  SOL,
  STARTING_MARKET_CAP,
  TICK_SPACING,
  TIMEOUT_MS,
} from "./helpers";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TEMPLATE = dlmmLaunchTemplate(STARTING_MARKET_CAP, TICK_SPACING);
/**
 * The least a transfer can leave at a new address: an empty account's rent,
 * as this chain charges it (read in `beforeAll`). It is less than the rent
 * of any account that holds data, so an address sent this much holds less
 * than what the launch creates there needs.
 */
let LEAST = 0n;
/**
 * The calls a launch makes where nothing was sent to its addresses
 * beforehand, each step's own instruction included, as the program's tests
 * pin them (anchor/programs/bench/tests/dlmm_launch.rs): with the fill
 * between the two steps (step 15) 57 of the 64 a transaction may make, 58
 * where the fill left refunds, which the launch moves into the fill's book
 * in one call more. (Before the launch's guard, step 58, 51 and 52.) Pinned here too: a build of Meteora's that needs more
 * must be noticed by this suite, which also runs against the live program,
 * not on a member's launch. (Through a launch pool, before Bench had its
 * config, the first step made 42.)
 */
const FIRST_STEP_CALLS = 37;
const FILL_CALLS = 1;
const SECOND_STEP_CALLS = 19;
const REFUND_CALLS = 1;
/**
 * The first step's calls where every address it creates was sent less than
 * its rent beforehand: DLMM Pro then creates each of its nine accounts in
 * three calls, not one (as the program's tests measure it).
 */
const FIRST_STEP_CALLS_FUNDED_BELOW_RENT = 55;
/** DLMM Pro's interface file: for an instruction of DLMM Pro's that the app never builds. */
const DLMM_INTERFACE = dlmmInterface as unknown as {
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string; writable?: boolean; signer?: boolean }[];
  }[];
};
/** Anchor's tag in front of an event a program writes by calling itself (`emit_cpi!`). */
const EVENT_TAG = Uint8Array.from([
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
]);
/** The technical minimum per deposit (0.001 SOL): the smallest sale there is. */
const MIN_DEPOSIT = 1_000_000n;
/** The limits of a `close_sale` and of a `payout` sent straight to the program, past Bench's relay and launcher. */
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = BENCH_LOADED_DATA_LIMIT;
const PAYOUT_COMPUTE_UNIT_LIMIT = 200_000;
const PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = BENCH_LOADED_DATA_LIMIT;

/** This file's world on the surfnet (helpers.ts); none without one. */
const world: DlmmWorld = RPC
  ? await createDlmmWorld("launch")
  : (null as unknown as DlmmWorld);

describe.skipIf(!RPC)("a token on DLMM Pro: the close and the launch", () => {
  /**
   * What an owner's close met while launches were closed, where this file's
   * world found them so: Bench's answer before anything was signed, the
   * program's answer to a close sent past Bench, and the sale's phase after
   * both. Null where an earlier world on this surfnet had opened launches.
   */
  let beforeTheSwitch: {
    owner: string;
    prepared: unknown;
    direct: SendOutcome;
    phase: SalePhase;
  } | null = null;

  beforeAll(async () => {
    // Everything but the switch that opens launches: it can't be undone, so
    // what a close meets before it can only be seen now.
    await world.prepare({ openLaunches: false });
    LEAST = await world.rpc.getMinimumBalanceForRentExemption(0n).send();
    if (world.launchesWereOpen) return;
    // An owner with a pull key and a sale with a deposit: only the switch
    // is missing.
    const { owner } = await world.ownerWithSale("early", [SOL / 4n]);
    await world.tick();
    beforeTheSwitch = {
      owner,
      prepared: await prepareCloseSale({ id: owner }, world.closeDeps()).then(
        () => null,
        (error: unknown) => error
      ),
      direct: await closeDirectly(owner),
      phase: (await world.tokenState(owner)).phase,
    };
    await world.openLaunches();
  }, TIMEOUT_MS);

  /** The owner's close as their browser makes it: prepared by Bench, signed with their wallet. */
  async function signedClose(
    ownerId: string
  ): Promise<{ signed: string; lastValidBlockHeight: bigint }> {
    await world.tick();
    // The last valid block height of the close's blockhash, which the
    // browser hands back to the relay with the signed close.
    const { transaction, lastValidBlockHeight } = await prepareCloseSale(
      { id: ownerId },
      world.closeDeps()
    );
    return {
      signed: await world.signAsMember(ownerId, transaction),
      lastValidBlockHeight,
    };
  }

  /**
   * `close_sale` straight to the program, with a blockhash: signed by the
   * owner and paid by Bench's payer. A close that reaches the chain another
   * way than Bench's relay, and how the program's own refusals are shown.
   */
  async function closeDirectly(
    ownerId: string,
    computeUnitLimit: number = CLOSE_COMPUTE_UNIT_LIMIT
  ): Promise<SendOutcome> {
    const outcome = await sendBenchTransaction(
      {
        instructions: [
          await buildCloseSaleInstruction(world.walletOf(ownerId)),
        ],
        signers: [world.signerOf(ownerId)],
        computeUnitLimit,
        loadedAccountsDataSizeLimit: SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        landed: async () => false,
      },
      world.sender()
    );
    if (outcome.status === "confirmed") world.sent.push(outcome.signature);
    return outcome;
  }

  /**
   * The chain as `real` reads it, except that from the second look at its
   * height on, the height is past any blockhash's last valid one: the
   * relay's own look before it signs finds the close in time, the sender's
   * first look finds it run out. What congestion does, without waiting a
   * minute for a real blockhash to run out.
   */
  const runsOutAfterFirstLook = (
    real: ReturnType<typeof createCloseSaleRpc>
  ) => {
    let looks = 0;
    return async () => {
      const height = await real.chainHeight();
      return ++looks === 1
        ? height
        : { ...height, blockHeight: height.blockHeight + 1_000_000n };
    };
  };

  /**
   * A close whose sends never reach the cluster, and whose blockhash runs
   * out at the sender's first look (`runsOutAfterFirstLook`). The bytes went
   * nowhere, so nothing can land.
   */
  const unheardDeps = (): CloseSaleDependencies => {
    const real = createCloseSaleRpc(RPC!);
    const rpc = {
      ...real,
      send: async () => {},
      chainHeight: runsOutAfterFirstLook(real),
      // The submitter asks the blockhash itself before an "expired"
      // (the verification round's N-20 (C)): run out too.
      blockhashValid: async () => false,
    };
    return world.closeDeps({ rpc, sender: createRpcPullSubmitter({ rpc }) });
  };

  /**
   * The owner's browser's requests (`closeTrustedSale`), handed to the
   * routes' handlers as the routes wire them, with the dependencies
   * `depsFor` gives for the path asked: the member's session and sign-up as
   * the routes check them.
   */
  const browserFetch =
    (ownerId: string, depsFor: (path: string) => CloseSaleDependencies) =>
    async (path: string, init: RequestInit): Promise<Response> => {
      const request = new Request(`${FRESH_ORIGIN}${path}`, init);
      const handlerDeps = {
        sameOrigin: () => true,
        sessionUser: async () => ({
          id: ownerId,
          xUserId: "x",
          onboardedAt: new Date(),
        }),
        isNetworkMember: async () => true,
        acceptedTerms: async () => true,
        allow: () => true,
        closesPaused: () => false,
        dependencies: async () => depsFor(path),
      };
      return path.endsWith("/prepare")
        ? await handleCloseSalePrepare(request, handlerDeps)
        : await handleCloseSaleRelay(request, handlerDeps);
    };

  /**
   * An instruction of Bench's sent straight to the program by Bench's payer
   * alone, past the launcher: how the program answers what the launcher
   * never sends.
   */
  const sendDirectly = (
    instruction: Instruction,
    limits: { computeUnitLimit: number; loadedAccountsDataSizeLimit: number }
  ): Promise<SendOutcome> =>
    sendBenchTransaction(
      {
        instructions: [instruction],
        signers: [],
        ...limits,
        landed: async () => false,
      },
      world.sender()
    );

  /** Whether a send failed in the simulation with this error of Bench's program, by its name in Anchor's log line. */
  const refusedWith = (outcome: SendOutcome, name: string): boolean =>
    outcome.status === "failed" &&
    outcome.kind === "simulation-failed" &&
    (outcome.logs ?? []).some((line) => line.includes(name));

  /** The settle job, as `npm run settle-sales` runs it, printed under this suite's mark. */
  async function settle(mode: "run" | "dry-run") {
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
      mode === "run" ? { mode, maxLamports: SOL } : { mode }
    );
    console.log(lines.map((line) => `[dlmm-e2e] ${line}`).join("\n"));
    return report;
  }

  /** A plain SOL transfer, as anyone can send one. */
  const transfer = (
    from: KeyPairSigner,
    to: Address,
    lamports: bigint
  ): Instruction => ({
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      {
        address: from.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: from,
      } as AccountSignerMeta,
      { address: to, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.from([
      ...getU32Encoder().encode(2),
      ...getU64Encoder().encode(lamports),
    ]),
  });

  /** `instruction` with `signer` as the signer of its accounts at `signer`'s address (the builders name a stand-in). */
  const signedBy = (
    instruction: Instruction,
    signer: KeyPairSigner
  ): Instruction => ({
    ...instruction,
    accounts: (instruction.accounts ?? []).map((meta) =>
      meta.address === signer.address
        ? ({ ...meta, signer } as AccountSignerMeta)
        : meta
    ),
  });

  /** Every address of `ownerId`'s DLMM Pro launch, from today's settings: its pool through the config they name. */
  async function launchAddresses(
    ownerId: string
  ): Promise<DlmmLaunchAddresses> {
    const settings = await readDlmmSettings(world.reader());
    const config = dlmmConfigOf(settings);
    if (!settings || !config)
      throw new Error("no DLMM Pro settings with a config");
    return await findDlmmLaunchAddresses({
      mint: world.mints.get(ownerId)!,
      owner: world.walletOf(ownerId),
      floorArrayIndex: settings.floorArrayIndex,
      topArrayIndex: settings.topArrayIndex,
      config,
    });
  }

  /**
   * The 15 addresses a DLMM Pro launch creates, and the program's PDA that
   * signs for its pool, which anyone can send lamports to as well (the
   * program's tests' list).
   */
  const futureAddresses = (a: DlmmLaunchAddresses): Address[] => [
    ...new Set([
      a.dlmmPoolRecord,
      a.launchPayer,
      a.positionNftMint,
      a.positionNftAccount,
      a.position,
      a.pool,
      a.oracle,
      a.reserveX,
      a.reserveY,
      a.tickArrayLower,
      a.tickArrayUpper,
      a.launchRecord,
      a.payoutVault,
      a.launchWsol,
      a.bitmapExtension,
      a.poolCreator,
    ]),
  ];

  /** A stranger with SOL: anyone may send either launch step. */
  async function stranger(): Promise<KeyPairSigner> {
    const someone = await generateKeyPairSigner();
    await world.airdrop(someone.address, 5n);
    return someone;
  }

  /**
   * The accounts the first step leaves, which its fee payer pays the rent of
   * (the program's tests' list): the second step's wrapped-SOL account
   * among them, which the second step closes and whose rent it hands to its
   * own payer.
   */
  const createdByTheFirstStep = (a: DlmmLaunchAddresses): Address[] => [
    a.dlmmPoolRecord,
    a.launchWsol,
    a.positionNftMint,
    a.positionNftAccount,
    a.position,
    a.pool,
    a.oracle,
    a.reserveX,
    a.reserveY,
    a.tickArrayLower,
    a.tickArrayUpper,
  ];

  /**
   * The rent of every account in `addresses`, each for its size as it
   * stands. No figure is pinned: DLMM Pro names a position's NFT after its
   * pool's address, which is 43 or 44 characters long, so that NFT's mint is
   * a byte smaller for about one token in twenty.
   */
  async function rentOf(addresses: readonly Address[]): Promise<bigint> {
    const reader = world.reader();
    let rent = 0n;
    for (const address of addresses) {
      const found = await world.account(address);
      if (!found) throw new Error(`${address} wasn't created`);
      rent += await reader.minimumBalance(found.data.length);
    }
    return rent;
  }

  /**
   * The pool's creation alone, sent by `someone`, with nothing sent to its
   * addresses beforehand, and what it must leave: the supply in Bench's
   * vault but for the launch's guard, which it moved into the pool's token
   * reserve and nowhere else; the second step's wrapped-SOL account, the
   * launch payer's and empty; and a fee payer who paid the rent of what the
   * step created and nothing else. The devnet script's own checks of a
   * first step and of what it leaves hold.
   */
  async function strangersFirstStep(ownerId: string, someone: KeyPairSigner) {
    const settings = (await readDlmmSettings(world.reader()))!;
    const a = await launchAddresses(ownerId);
    const create = await buildDlmmCreatePoolInstruction({
      payer: someone.address,
      owner: world.walletOf(ownerId),
      mint: world.mints.get(ownerId)!,
      settings,
    });
    const before = await world.balance(someone.address);
    const vaultBefore = (await world.tokenAccount(a.tokenVault))?.amount;
    expect(vaultBefore).toBe(TOTAL_SUPPLY);
    const signature = await world.send(someone, signedBy(create, someone));
    const sent = await landedTransaction(signature);

    // The launch's guard went out of the vault, into the pool's token
    // reserve, and nothing came back, as the step's own calls show.
    const [step] = sent.own;
    const moves = vaultMovesOf(step.called, a.tokenVault);
    expect(
      failedNames(
        dlmmFirstStepChecks({
          vaultBefore: vaultBefore ?? null,
          moves,
          reserveX: a.reserveX,
        })
      )
    ).toEqual([]);
    expect(moves?.out).toBeGreaterThan(0n);
    expect(moves!.out).toBeLessThanOrEqual(LAUNCH_GUARD_TOKENS);
    const vaultAfter = (await world.tokenAccount(a.tokenVault))?.amount;
    expect(vaultAfter).toBe(TOTAL_SUPPLY - moves!.out);
    expect((await world.tokenAccount(a.reserveX))?.amount).toBe(moves!.out);
    // What the second step finds: the vault as the first left it, and the
    // wrapped-SOL account of the launch's payer, empty.
    const wsol = await world.account(a.launchWsol);
    expect(
      failedNames(
        dlmmBetweenStepsChecks({
          vaultTokens: vaultAfter ?? null,
          wsol,
          launchPayer: a.launchPayer,
        })
      )
    ).toEqual([]);
    expect(await world.tokenAccount(a.launchWsol)).toEqual({
      mint: WSOL_MINT_ADDRESS,
      owner: a.launchPayer,
      amount: 0n,
    });
    expect(await world.balance(a.launchPayer)).toBe(0n);
    // What was lent for the rent and not spent came back.
    expect(before - (await world.balance(someone.address))).toBe(
      (await rentOf(createdByTheFirstStep(a))) + sent.fee
    );
    expect(sent.own.map(callsOf)).toEqual([FIRST_STEP_CALLS]);
    console.log(
      `[dlmm-e2e] the first step alone: ${callsOf(step)} calls, compute units ${sent.computeUnits}`
    );
    return signature;
  }

  /**
   * `sent` landed and failed in its one instruction because the System
   * Program found `address` already in use: the checks the devnet script
   * makes of the same attempt (scripts/lib/dlmm-outside-pool.ts), here on
   * what the chain kept of it.
   */
  async function expectInUse(
    sent: { signature: Signature; err: unknown },
    address: Address
  ) {
    const logs =
      (await transactionOf(sent.signature))?.meta?.logMessages ?? null;
    expect(
      failedNames(
        outsidePoolInUseChecks({
          pool: address,
          attemptAt: 0,
          outcome: { err: sent.err, logs },
        })
      )
    ).toEqual([]);
  }

  /** What the launcher sent from here on: the signatures it handed the node. */
  const sentSince = (before: ReadonlySet<Signature>) =>
    [...world.seen].filter((signature) => !before.has(signature));

  /** A transaction as the surfnet returns it at "confirmed", version 1 included. */
  async function transactionOf(signature: Signature) {
    return await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send();
  }

  /**
   * A landed transaction as the devnet scripts read one: every instruction
   * that ran (app/lib/chain/transactions.ts), its own instructions, each
   * with the calls made inside it (scripts/lib/dlmm-devnet-launch.ts:
   * ownInstructionsOf), its fee and the compute units it used.
   */
  async function landedTransaction(signature: Signature) {
    const found = await transactionOf(signature);
    if (!found?.meta) throw new Error("the transaction isn't served");
    const raw = found as unknown as RpcTransaction;
    const watch = toWatchTransaction(signature, raw);
    const own = ownInstructionsOf(
      watch.instructions,
      raw.meta?.innerInstructions
    );
    if (!own)
      throw new Error("the surfnet didn't list the transaction's calls");
    return {
      watch,
      own,
      fee: BigInt(found.meta.fee),
      computeUnits: found.meta.computeUnitsConsumed,
    };
  }
  type Landed = Awaited<ReturnType<typeof landedTransaction>>;

  /** The addresses the devnet script holds Bench's payer to around a launch: what the launch leaves, and its two helper accounts. */
  const costedAddresses = (a: DlmmLaunchAddresses) => ({
    kept: [
      a.dlmmPoolRecord,
      a.positionNftMint,
      a.positionNftAccount,
      a.position,
      a.pool,
      a.oracle,
      a.reserveX,
      a.tickArrayLower,
      a.tickArrayUpper,
      a.launchRecord,
      a.payoutVault,
    ],
    helpers: [a.launchPayer, a.launchWsol],
  });

  /** What the devnet script reads before it launches: the lamports at Bench's payer and at every address the launch touches, the tokens in Bench's vault, and what lies at the second step's wrapped-SOL account's address. */
  async function beforeLaunch(ownerId: string) {
    const a = await launchAddresses(ownerId);
    const { kept, helpers } = costedAddresses(a);
    // The close's fill book and its orders (step 15), opened by the launch.
    const { closedAt } = await world.tokenState(ownerId);
    const mint = world.mints.get(ownerId)!;
    const fillAt = {
      book: await findFillBookAddress(mint, closedAt),
      orders: await findFillOrdersAddress(mint, closedAt),
    };
    return {
      a,
      closedAt,
      fillAt,
      fill: {
        book: await world.balance(fillAt.book),
        orders: await world.balance(fillAt.orders),
      },
      payer: await world.balance(world.payer.address),
      kept: await Promise.all(kept.map(world.balance)),
      helpers: await Promise.all(helpers.map(world.balance)),
      reserveY: await world.balance(a.reserveY),
      vaultTokens: (await world.tokenAccount(a.tokenVault))?.amount ?? null,
      // What lies at the second step's wrapped-SOL account's address: the
      // account itself where the first step ran earlier, else nothing, or
      // only lamports someone sent there.
      wsol: await world.account(a.launchWsol),
    };
  }

  /**
   * The devnet script's own read-back of a launch that just landed in
   * `signatures` (scripts/close-and-launch-devnet.ts: launchSaleOnDlmm, with
   * the checks of scripts/lib/dlmm-devnet-launch.ts), made from the same
   * reads: the settings, the first step's own calls (or what it left, where
   * the pool was created earlier), the pool, the position and the records,
   * the launch's events with DLMM Pro's event of the trusted sale's buy,
   * and what the launch cost Bench's payer. Nobody may run that script
   * against devnet from a test, so its checks are held to the launches made
   * here. Returns the names of the checks that failed.
   */
  async function scriptsReadBack(
    ownerId: string,
    presale: bigint,
    before: Awaited<ReturnType<typeof beforeLaunch>>,
    signatures: readonly Signature[]
  ): Promise<string[]> {
    const mint = world.mints.get(ownerId)!;
    const { a } = before;
    const { kept, helpers } = costedAddresses(a);
    const reader = world.reader();
    const landed: Landed[] = [];
    for (const signature of signatures)
      landed.push(await landedTransaction(signature));
    const path = dlmmLaunchPathOf(landed.map(({ own }) => own));
    const createdNow =
      path === "one-transaction" || path === "two-transactions";
    const firstStep = dlmmStepOf(
      landed.flatMap(({ own }) => own),
      mint,
      "create-pool"
    );
    const runs = landed.flatMap(
      ({ watch }) => dlmmRunsOf(watch.instructions, mint) ?? []
    );

    const state = await world.tokenState(ownerId);
    const record = await readDlmmPoolRecord(reader, mint);
    const launchRecord = await readLaunchRecord(reader, mint);
    // What the launch bought with: the fill's total.
    const buy =
      launchRecord && launchRecord.filledTotal > 0n
        ? launchRecord.filledTotal
        : presale;
    const book = await readFillBook(reader, mint, before.closedAt);
    const bookOrders = book
      ? await readFillOrders(reader, mint, before.closedAt, book.count)
      : null;
    const fillAfter = {
      book: await world.balance(before.fillAt.book),
      orders: await world.balance(before.fillAt.orders),
    };
    const [
      pool,
      floorTickArray,
      topTickArray,
      position,
      positionNftAccount,
      tokenVault,
      reserveX,
      reserveY,
      payoutVault,
      ...rest
    ] = await reader.getAccounts([
      a.pool,
      a.tickArrayLower,
      a.tickArrayUpper,
      a.position,
      a.positionNftAccount,
      a.tokenVault,
      a.reserveX,
      a.reserveY,
      a.payoutVault,
      ...kept,
      ...helpers,
    ]);
    const lamportsOf = (found: (typeof rest)[number]) => found?.lamports ?? 0n;
    const keptAfter = rest.slice(0, kept.length);
    const helpersAfter = rest.slice(kept.length);

    return failedNames([
      ...dlmmSettingsChecks(await readDlmmSettings(reader)),
      // The first step from its own calls where it ran now, and from what
      // it left on the chain where it ran earlier.
      ...(createdNow
        ? dlmmFirstStepChecks({
            vaultBefore: before.vaultTokens,
            moves: firstStep
              ? vaultMovesOf(firstStep.called, a.tokenVault)
              : null,
            reserveX: a.reserveX,
          })
        : dlmmBetweenStepsChecks({
            vaultTokens: before.vaultTokens,
            wsol: before.wsol,
            launchPayer: a.launchPayer,
          })),
      ...dlmmFillChecks({
        presale,
        depositors: state.depositors,
        filledTotal: launchRecord?.filledTotal ?? 0n,
        floorSqrtPrice: record?.floorSqrtPrice ?? null,
        book,
        orders: bookOrders?.orders ?? null,
        bookLamports: fillAfter.book,
        bookRent: await reader.minimumBalance(getFillBookSize()),
        unrevealedAllowed: false,
      }),
      ...dlmmLaunchChecks({
        mint,
        tokenState: state.address,
        positionNftMint: a.positionNftMint,
        poolCreator: a.poolCreator,
        presale,
        buy,
        state,
        launchRecord,
        record,
        derived: record
          ? await dlmmRecordAddressesOf(
              record,
              mint,
              state.address,
              a.positionNftMint
            )
          : null,
        settings: await readDlmmSettings(reader),
        createdNow,
        pool,
        floorTickArray,
        topTickArray,
        position,
        positionNftAccount,
        tokenVault,
        reserveX,
        payoutVault,
        helpersLeft: helpersAfter.some((found) => found !== null),
      }),
      ...dlmmLaunchEventChecks({
        mint,
        presale,
        buy,
        createdNow,
        record,
        launchRecord,
        created: dlmmEventOf(runs, "create-pool"),
        launched: dlmmEventOf(runs, "launch"),
        swaps: landed.flatMap(({ watch }) =>
          dlmmSwapEventsOf(watch.instructions ?? [], a.pool)
        ),
      }),
      ...dlmmLaunchCostChecks({
        payer: {
          before: before.payer,
          after: await world.balance(world.payer.address),
        },
        fees: landed.reduce((sum, { fee }) => sum + fee, 0n),
        kept: keptAfter.map((found, at) => ({
          before: before.kept[at],
          after: lamportsOf(found),
        })),
        helpers: helpersAfter.map((found, at) => ({
          before: before.helpers[at],
          after: lamportsOf(found),
        })),
        reserveY: {
          before: before.reserveY,
          after: lamportsOf(reserveY),
          wrappedAfter: tokenAmountOf(reserveY?.data) ?? 0n,
        },
        fill: {
          book: { before: before.fill.book, after: fillAfter.book },
          orders: { before: before.fill.orders, after: fillAfter.orders },
          refunds: book?.refunds ?? 0n,
        },
      }).checks,
    ]);
  }

  /**
   * Each depositor's tokens of `bought` and refund, from the close's book as
   * the launch left it (before any payout closes it): its share of the
   * fill's weights, and what the fill didn't take of its order. The book
   * is checked against the app's model of the fill as well.
   */
  async function outcomesOf(ownerId: string, bought: bigint) {
    const mint = world.mints.get(ownerId)!;
    const { closedAt } = await world.tokenState(ownerId);
    const reader = world.reader();
    const book = (await readFillBook(reader, mint, closedAt))!;
    const orders = (await readFillOrders(reader, mint, closedAt, book.count))!
      .orders;
    const dlmm = (await readDlmmPoolRecord(reader, mint))!;
    const model = fillOrders(
      orders.map(({ amount, level }) => ({ amount, level })),
      dlmm.floorSqrtPrice
    );
    expect(orders.map(({ fill }) => fill)).toEqual(model.fills);
    expect(orders.map(({ weight }) => weight)).toEqual(model.weights);
    expect(book.totalWeight).toBe(model.totalWeight);
    return new Map(
      orders.map((order) => [
        order.ticket,
        {
          tokens: tokensOf(order.weight, bought, book.totalWeight),
          refund: order.amount - order.fill,
        },
      ])
    );
  }

  /** The launch's read-back and its numbers against the template, for a launch on DLMM Pro that bought with `buy`: the fill's total. */
  async function expectLaunchedOnDlmm(ownerId: string, buy: bigint) {
    const ref = world.tokenRef(ownerId);
    expect(await verifyLaunch(world.reader(), ref)).toEqual({ ok: true });
    const record = (await readLaunchRecord(world.reader(), ref.mint))!;
    expect(record.amm).toBe(AMM_DLMM_PRO);
    expect(record.filledTotal).toBe(buy);
    // Exactly what DLMM Pro's curve gives for the buy.
    expect(record.tokensBought).toBe(dlmmPresaleTokens(TEMPLATE, buy));
    const dlmm = (await readDlmmPoolRecord(world.reader(), ref.mint))!;
    expect(record.pool).toBe(dlmm.pool);
    expect(dlmm.floorTick).toBe(TEMPLATE.floorTick);
    expect(dlmm.floorSqrtPrice).toBe(TEMPLATE.floorSqrtPrice);
    const pool = decodeDlmmPool((await world.account(dlmm.pool))!.data);
    expect(pool.initSqrtPrice).toBe(TEMPLATE.floorSqrtPrice);
    expect(pool.tickSpacing).toBe(TICK_SPACING);
    // The pool is the pool of the token and wrapped SOL through Bench's
    // config, which the token's record names, at the one address the
    // config and the two mints give; the token state created it.
    const a = await launchAddresses(ownerId);
    expect(dlmm.config).toBe(a.dlmmConfig);
    expect(dlmm.pool).toBe(
      await findDlmmPoolAddress({
        config: a.dlmmConfig,
        mintA: ref.mint,
        mintB: WSOL_MINT_ADDRESS,
      })
    );
    expect(pool.creator).toBe((await world.tokenState(ownerId)).address);
    // A pool through a config: the type is what makes Meteora's part of
    // each fee a tenth. DLMM Pro names the config's pool creator authority,
    // the program's PDA, as the pool's partner, and the config gives it no
    // share of that part.
    expect(pool.poolType).toBe(POOL_TYPE_DYNAMIC);
    expect(pool.poolPartner.partner).toBe(a.poolCreator);
    expect(pool.partnerFeeBps).toBe(0);
    expect(isDlmmConfigPoolOf(pool, a.poolCreator)).toBe(true);
    // Nothing is left of the accounts that exist only inside the launch.
    expect(await world.balance(a.launchPayer)).toBe(0n);
    expect(await world.account(a.launchWsol)).toBeNull();
    return { record, dlmm, pool };
  }

  test(
    "before Bench opens launches a close is refused, by Bench and by the program; once the admin has opened them the same owner closes and their token launches",
    async () => {
      // The settings every launch here runs on: launches open, which the
      // program allows only with a treasury set, and the DLMM Pro template
      // for today's starting market cap.
      const [global] = await findGlobalPda();
      const settings = (await fetchGlobal(world.rpc, global, world.atConfirmed))
        .data;
      expect(settings.launchesOpen).toBe(true);
      expect(settings.treasury).not.toBe(SYSTEM_PROGRAM);
      expect(
        failedNames(dlmmSettingsChecks(await readDlmmSettings(world.reader())))
      ).toEqual([]);

      if (!beforeTheSwitch) {
        console.log(
          "[dlmm-e2e] launches were open on this surfnet already: the refusal before the switch is skipped"
        );
        return;
      }
      const { owner, prepared, direct, phase } = beforeTheSwitch;
      // Bench refused before the owner signed anything.
      expect(prepared).toMatchObject({ code: "launches_not_open" });
      // And so did the program, for a close that isn't Bench's.
      expect(direct).toMatchObject({
        status: "failed",
        kind: "simulation-failed",
      });
      expect(refusedWith(direct, "LaunchesNotOpen")).toBe(true);
      expect(phase).toBe(SalePhase.Open);

      // The switch was all that was missing: the same sale closes and
      // launches now.
      expect((await world.tokenState(owner)).phase).toBe(SalePhase.Open);
      await world.close(owner);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      expect(
        await payOutToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "complete", paid: 1 });
      await expectLaunchedOnDlmm(owner, SOL / 4n);
      console.log(
        '[dlmm-e2e] before the switch that opens launches: Bench refused the close with "launches_not_open" and the program with LaunchesNotOpen; after it the same sale closed and launched'
      );
    },
    TIMEOUT_MS
  );

  test(
    "the owner closes with one signature on a recent blockhash, through prepare and the relay, and the close freezes the sale",
    async () => {
      const deposits = [20_000_000n, 10_000_001n];
      const presale = deposits[0] + deposits[1];
      const { owner, depositors } = await world.ownerWithSale(
        "close",
        deposits
      );
      const before = await world.tokenState(owner);
      expect(before.phase).toBe(SalePhase.Open);
      expect(before.presaleTotal).toBe(presale);
      expect(before.depositors).toBe(2);
      const payerBefore = await world.balance(world.payer.address);

      // Prepared by Bench (simulated without any signature), signed once by
      // the owner. Bench's payer hasn't signed yet.
      const { signed, lastValidBlockHeight } = await signedClose(owner);
      const result = await relayCloseSale(
        { id: owner },
        signed,
        world.closeDeps(),
        lastValidBlockHeight
      );
      expect(result).toEqual({
        status: "closed",
        signature: expect.any(String) as never,
        // Nothing launches from this relay: the world's close leaves the
        // launch to the caller.
        launch: "pending",
      });
      if (result.status !== "closed" || !result.signature)
        throw new Error("the close didn't land");
      world.sent.push(result.signature);

      const state = await world.tokenState(owner);
      expect(state.phase).toBe(SalePhase.Closed);
      expect(state.presaleTotal).toBe(presale);
      expect(state.closedAt > 0n).toBe(true);
      // It cost Bench's payer two signatures and the close's fixed
      // priority fee (0.0001 SOL, since 2026-11-30), and nothing else.
      expect(payerBefore - (await world.balance(world.payer.address))).toBe(
        10_000n + 100_000n
      );

      // The same signed close relayed again: closed, and nothing is sent.
      await world.tick();
      const sendsBefore = world.sends;
      expect(
        await relayCloseSale(
          { id: owner },
          signed,
          world.closeDeps(),
          lastValidBlockHeight
        )
      ).toEqual({ status: "closed", launch: "pending" });
      expect(world.sends).toBe(sendsBefore);
      // No second close, and no more deposits: Bench's own code refuses
      // before anything is signed.
      await expect(
        prepareCloseSale({ id: owner }, world.closeDeps())
      ).rejects.toMatchObject({ code: "sale_not_open" });
      await expect(
        world.deposit(depositors[1], owner, MIN_DEPOSIT)
      ).rejects.toThrow();
      // And a second close that reaches the program fails harmlessly.
      const again = await closeDirectly(owner);
      expect(again.status).toBe("failed");
      expect(refusedWith(again, "SaleNotOpen")).toBe(true);
      const frozen = await world.tokenState(owner);
      expect(frozen.presaleTotal).toBe(presale);
      expect(frozen.depositors).toBe(2);
      expect(frozen.closedAt).toBe(state.closedAt);

      // The launch and the payouts that follow a close, so that no closed
      // sale of this test is left for another's settle job.
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      expect(
        await payOutToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "complete", paid: 2 });
    },
    TIMEOUT_MS
  );

  test(
    "one transaction where both steps fit: the launcher sends it once, reads it back, and the depositors are paid their floored shares",
    async () => {
      // Two deposits whose shares don't come out whole.
      const deposits = [SOL / 2n, SOL / 4n + 1n];
      const presale = deposits[0] + deposits[1];
      const { owner, depositors } = await world.ownerWithSale("one", deposits);
      await world.close(owner);
      const before = new Set(world.seen);
      const payerBefore = await world.balance(world.payer.address);
      const atStart = await beforeLaunch(owner);
      const { a } = atStart;
      expect(atStart.vaultTokens).toBe(TOTAL_SUPPLY);

      // The dry run's simulation first: the orders aren't revealed yet, so
      // only the pool's creation can be simulated.
      const simulated = await simulateLaunch(
        world.tokenRef(owner),
        await world.launcher()
      );
      expect(simulated).toMatchObject({ ok: true, beforeTheFill: true });

      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      // The close's book opened, its two orders revealed, then both steps
      // with the fill between them in one transaction.
      const launches = sentSince(before);
      expect(launches).toHaveLength(3);
      const { record, dlmm } = await expectLaunchedOnDlmm(owner, presale);
      console.log(
        `[dlmm-e2e] one-transaction launch: Bench's payer spent ${payerBefore - (await world.balance(world.payer.address))} lamports`
      );
      // The token is live, both depositors are still to be paid, and what
      // the trusted sale bought waits for them in the payout vault.
      expect((await world.tokenState(owner)).phase).toBe(SalePhase.Live);
      expect(record.unpaidTickets).toBe(2);
      expect((await world.tokenAccount(a.payoutVault))?.amount).toBe(
        record.tokensBought
      );

      // Run 4: the program's events, written as calls of the program to
      // itself, come back among the transaction's instructions.
      const launch = await transactionOf(launches[2]);
      expect(launch?.version).toBe(1);
      const keys = (
        launch!.transaction.message as unknown as { accountKeys: Address[] }
      ).accountKeys;
      // In the "json" encoding: each call's program by its index, its data in base58.
      const inners = (launch!.meta?.innerInstructions ?? []) as unknown as {
        instructions: { programIdIndex: number; data: string }[];
      }[];
      const selfCalls = inners.flatMap((inner) =>
        inner.instructions.filter(
          (instruction) =>
            keys[instruction.programIdIndex] === BENCH_PROGRAM_ADDRESS &&
            getBase58Encoder()
              .encode(instruction.data)
              .slice(0, 8)
              .every((byte, i) => byte === EVENT_TAG[i])
        )
      );
      console.log(
        `[dlmm-e2e] run 4: the launch's self-call events among its inner instructions: ${selfCalls.length}; its log: ${(launch!.meta?.logMessages ?? []).join("\n").length} characters; compute units ${launch!.meta?.computeUnitsConsumed}`
      );
      // `dlmm_create_pool` and `dlmm_launch` each write one.
      expect(selfCalls.length).toBe(2);

      // The calls of the two steps and the fill between them: together 57
      // of the 64 a transaction may make.
      const { own, watch } = await landedTransaction(launches[2]);
      expect(own.map(callsOf)).toEqual([
        FIRST_STEP_CALLS,
        FILL_CALLS,
        SECOND_STEP_CALLS,
      ]);

      // DLMM Pro's own account of the trusted sale's buy, the launch's one
      // swap: the pool's 1.5% fee on the whole sale, a tenth of it Meteora's
      // (the share in a pool through a config), nothing for a referral or a
      // partner.
      const swaps = dlmmSwapEventsOf(watch.instructions ?? [], record.pool);
      expect(swaps).toHaveLength(1);
      const fee = presaleFee(presale);
      expect(swaps[0].amountIn).toBe(presale);
      expect(swaps[0].mmFee + swaps[0].protocolFee).toBe(fee);
      expect(swaps[0].protocolFee).toBe(fee / 10n);
      expect([
        swaps[0].hostFee,
        swaps[0].partnerFee,
        swaps[0].limitOrderFee,
      ]).toEqual([0n, 0n, 0n]);

      // The devnet script's read-back holds for this launch.
      expect(await scriptsReadBack(owner, presale, atStart, launches)).toEqual(
        []
      );

      // The payouts: each depositor's floored share of the fill's weights,
      // in one batch. Both orders have no limit, so each fills whole; the
      // smaller one stops sooner, having bought more of the cheaper start.
      const mint = world.mints.get(owner)!;
      const tickets = await listUnpaidTickets(RPC!, mint);
      expect(tickets).toHaveLength(2);
      const outcomes = await outcomesOf(owner, record.tokensBought);
      const vaultBefore = (await world.tokenAccount(a.tokenVault))!.amount;
      expect(
        await payOutToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "complete", paid: 2 });
      const shares = depositors.map((depositor) => {
        const ticket = tickets.find(
          ({ depositor: wallet }) => wallet === world.walletOf(depositor)
        )!;
        const outcome = outcomes.get(ticket.address)!;
        expect(outcome.refund).toBe(0n);
        return outcome.tokens;
      });
      expect((shares[1] * deposits[0]) / deposits[1] > shares[0]).toBe(true);
      const held = async (depositor: string) =>
        await world.tokenAccount(
          await world.associatedAccount(world.walletOf(depositor), mint)
        );
      for (const [index, depositor] of depositors.entries())
        expect(await held(depositor)).toEqual({
          mint,
          owner: world.walletOf(depositor),
          amount: shares[index],
        });
      for (const ticket of tickets)
        expect(await world.account(ticket.address)).toBeNull();
      // Everyone is paid: the record counts nobody, the payout vault is
      // closed, and what flooring left over is in Bench's vault with the
      // rest of what no pool holds.
      expect(
        (await readLaunchRecord(world.reader(), mint))?.unpaidTickets
      ).toBe(0);
      expect(await world.account(a.payoutVault)).toBeNull();
      const dust = record.tokensBought - shares[0] - shares[1];
      expect(dust >= 0n && dust < 2n).toBe(true);
      expect((await world.tokenAccount(a.tokenVault))?.amount).toBe(
        vaultBefore + dust
      );
      expect(await listUnpaidTickets(RPC!, mint)).toEqual([]);

      // Again: complete, with nothing sent. A payout that reaches the
      // program after that is refused, and nobody is paid twice.
      const paid = new Set(world.seen);
      expect(
        await payOutToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "complete", paid: 0 });
      expect(sentSince(paid)).toHaveLength(0);
      expect(
        (
          await sendDirectly(
            await buildPayoutInstruction({
              benchPayer: world.payer.address,
              owner: world.walletOf(owner),
              mint,
              closedAt: (await world.tokenState(owner)).closedAt,
              entries: [],
            }),
            {
              computeUnitLimit: PAYOUT_COMPUTE_UNIT_LIMIT,
              loadedAccountsDataSizeLimit:
                PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
            }
          )
        ).status
      ).toBe("failed");
      expect((await held(depositors[0]))?.amount).toBe(shares[0]);

      // Live already: nothing more is sent. And either step that reaches
      // the program again is refused.
      const after = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "already-live" });
      expect(sentSince(after)).toHaveLength(0);
      const settings = (await readDlmmSettings(world.reader()))!;
      const firstAgain = await sendDirectly(
        await buildDlmmCreatePoolInstruction({
          payer: world.payer.address,
          owner: world.walletOf(owner),
          mint,
          settings,
        }),
        {
          computeUnitLimit: DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit:
            DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        }
      );
      const secondAgain = await sendDirectly(
        await buildDlmmLaunchInstruction({
          payer: world.payer.address,
          owner: world.walletOf(owner),
          mint,
          closedAt: (await world.tokenState(owner)).closedAt,
          pool: await dlmmPoolAccountsOf(dlmm),
        }),
        {
          computeUnitLimit: DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit:
            DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        }
      );
      // Each stops before anything else runs: the first step where it would
      // create the token's DLMM Pro record again; the second at the close's
      // fill book, which the last payout closed (since step 15; Anchor loads
      // every account before it creates one, so it never gets as far as its
      // launch record, which is in use).
      const stoppedAt = (outcome: SendOutcome, record: Address) =>
        outcome.status === "failed" &&
        outcome.kind === "simulation-failed" &&
        (outcome.logs ?? []).some(
          (line) => line.includes(record) && line.includes("already in use")
        );
      const stoppedAtTheBook = (outcome: SendOutcome) =>
        outcome.status === "failed" &&
        outcome.kind === "simulation-failed" &&
        (outcome.logs ?? []).some(
          (line) =>
            line.includes("fill_book") && line.includes("AccountNotInitialized")
        );
      expect(stoppedAt(firstAgain, a.dlmmPoolRecord)).toBe(true);
      expect(stoppedAtTheBook(secondAgain)).toBe(true);
      expect((await readLaunchRecord(world.reader(), mint))?.tokensBought).toBe(
        record.tokensBought
      );
    },
    TIMEOUT_MS
  );

  test(
    "trust levels: an order whose level the sale reaches stops there; the launch buys with the fill's total and moves the rest into the fill's book, and the payout pays each order its tokens and its refund",
    async () => {
      // The two orders share the sale's first 0.25 SOL; there the small
      // one's level is reached, and it stops with 0.125 SOL of its 0.25.
      // The big one buys alone, up to its whole 0.5 SOL.
      const level = SOL / 4n;
      const deposits = [SOL / 2n, SOL / 4n];
      const presale = deposits[0] + deposits[1];
      const buy = SOL / 2n + SOL / 8n;
      const { owner, depositors } = await world.ownerWithSale(
        "levels",
        deposits,
        [NO_LIMIT, level]
      );
      const mint = world.mints.get(owner)!;
      // Bench keeps both orders' levels from their deposits.
      const rowsOf = () =>
        [...world.levels.rows.values()].filter((row) => row.mint === mint);
      expect(rowsOf()).toHaveLength(2);
      await world.close(owner);
      const atStart = await beforeLaunch(owner);
      const before = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      const launches = sentSince(before);
      expect(launches).toHaveLength(3);
      const { record } = await expectLaunchedOnDlmm(owner, buy);
      // The refunds' move into the book is the launch's one call more:
      // 52 of the 64.
      const { own } = await landedTransaction(launches[2]);
      expect(own.map(callsOf)).toEqual([
        FIRST_STEP_CALLS,
        FILL_CALLS,
        SECOND_STEP_CALLS + REFUND_CALLS,
      ]);
      const book = (await readFillBook(
        world.reader(),
        mint,
        atStart.closedAt
      ))!;
      expect(book.total).toBe(buy);
      expect(book.refunds).toBe(presale - buy);
      // The devnet script's read-back holds: the fill, the buy, the cost.
      expect(await scriptsReadBack(owner, presale, atStart, launches)).toEqual(
        []
      );

      // The payout: each order's tokens, and its refund into its wallet.
      const tickets = await listUnpaidTickets(RPC!, mint);
      const outcomes = await outcomesOf(owner, record.tokensBought);
      const wallets = depositors.map(world.walletOf);
      const walletsBefore = await Promise.all(wallets.map(world.balance));
      expect(
        await payOutToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "complete", paid: 2 });
      for (const [index, wallet] of wallets.entries()) {
        const ticket = tickets.find(({ depositor }) => depositor === wallet)!;
        const outcome = outcomes.get(ticket.address)!;
        expect(outcome.refund).toBe(index === 1 ? SOL / 8n : 0n);
        expect(
          (
            await world.tokenAccount(
              await world.associatedAccount(wallet, mint)
            )
          )?.amount
        ).toBe(outcome.tokens);
        expect((await world.balance(wallet)) - walletsBefore[index]).toBe(
          outcome.refund
        );
        expect(await world.account(ticket.address)).toBeNull();
      }
      // The book and its orders are closed, and Bench forgot the levels.
      expect(await world.account(atStart.fillAt.book)).toBeNull();
      expect(await world.account(atStart.fillAt.orders)).toBeNull();
      expect(rowsOf()).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "every future address funded below its rent beforehand: both steps don't fit 64 calls, so the launcher sends the pool's creation, then the launch",
    async () => {
      const presale = SOL;
      const { owner } = await world.ownerWithSale("funded", [presale]);
      await world.close(owner);
      const a = await launchAddresses(owner);
      const futures = futureAddresses(a);
      expect(futures).toHaveLength(16);
      const someone = await stranger();
      for (const address of futures)
        await world.send(someone, transfer(someone, address, LEAST));
      const pdaBefore = await world.balance(a.poolCreator);
      const atStart = await beforeLaunch(owner);

      // The dry run: before the reveals, only the pool's creation.
      const simulated = await simulateLaunch(
        world.tokenRef(owner),
        await world.launcher()
      );
      expect(simulated).toMatchObject({ ok: true, beforeTheFill: true });

      const before = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      // The book's opening and the reveal, then the two steps apart.
      const launches = sentSince(before);
      expect(launches).toHaveLength(4);
      const calls: number[] = [];
      for (const signature of launches.slice(2)) {
        expect((await transactionOf(signature))?.version).toBe(1);
        const sent = await landedTransaction(signature);
        calls.push(...sent.own.map(callsOf));
        console.log(
          `[dlmm-e2e] a step alone, every address funded below its rent: ${sent.own.map(callsOf).join(" and ")} calls, compute units ${sent.computeUnits}`
        );
      }
      // The first step alone still fits a transaction, the second (the fill
      // in front of it) makes no more calls than without the lamports, and
      // together they don't fit.
      expect(calls).toEqual([
        FIRST_STEP_CALLS_FUNDED_BELOW_RENT,
        FILL_CALLS,
        SECOND_STEP_CALLS,
      ]);
      expect(calls[0]).toBeLessThanOrEqual(MAX_TRANSACTION_CALLS);
      expect(calls[0] + calls[1] + calls[2]).toBeGreaterThan(
        MAX_TRANSACTION_CALLS
      );
      await expectLaunchedOnDlmm(owner, presale);
      // What was sent to the program's PDA stays there: it only signs.
      expect(await world.balance(a.poolCreator)).toBe(pdaBefore);
      // What lay at the accounts that exist only inside the launch went to
      // the fee payer, and what lay at the ones it creates spared it as
      // much: the devnet script's read-back, its cost check with it, holds.
      expect(await scriptsReadBack(owner, presale, atStart, launches)).toEqual(
        []
      );
    },
    TIMEOUT_MS
  );

  test(
    "a stranger's first step and a stranger's index account for the pool: the settle job finishes with the second step alone",
    async () => {
      const presale = SOL / 2n;
      const { owner } = await world.ownerWithSale("stranger", [presale]);
      await world.close(owner);
      const someone = await stranger();
      await strangersFirstStep(owner, someone);
      const mint = world.mints.get(owner)!;
      const dlmm = await readDlmmPoolRecord(world.reader(), mint);
      expect(dlmm).not.toBeNull();
      expect((await world.tokenState(owner)).phase).toBe(SalePhase.Closed);

      // DLMM Pro's index account for the pool, which anyone may create.
      const [bitmap] = await (async () => {
        const a = await launchAddresses(owner);
        return [a.bitmapExtension];
      })();
      // Its accounts and their roles as the interface file names them
      // (DLMM Pro 0.2.0 added its pool authority, read-only).
      const initialize = DLMM_INTERFACE.instructions.find(
        ({ name }) => name === "initialize_tick_bitmap_extension"
      )!;
      const named: Record<string, Address> = {
        pool: dlmm!.pool,
        pool_authority: DLMM_POOL_AUTHORITY_ADDRESS,
        tick_array_bitmap_extension: bitmap,
        funder: someone.address,
        system_program: SYSTEM_PROGRAM,
      };
      await world.send(someone, {
        programAddress: DLMM_PRO_PROGRAM_ADDRESS,
        accounts: initialize.accounts.map((meta) => {
          const address = named[meta.name];
          if (!address) throw new Error(`unknown account ${meta.name}`);
          if (meta.signer)
            return {
              address,
              role: AccountRole.WRITABLE_SIGNER,
              signer: someone,
            } as AccountSignerMeta;
          return {
            address,
            role: meta.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
          };
        }),
        data: Uint8Array.from(initialize.discriminator),
      });
      expect((await world.account(bitmap))?.owner).toBe(
        DLMM_PRO_PROGRAM_ADDRESS
      );

      // The settle job, as `npm run settle-sales -- --run` runs it.
      const lines: string[] = [];
      const before = new Set(world.seen);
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
      expect(report.launched).toBeGreaterThanOrEqual(1);
      // The second step alone, and the payout.
      expect(sentSince(before).length).toBeGreaterThanOrEqual(2);
      await expectLaunchedOnDlmm(owner, presale);
      expect(await listUnpaidTickets(RPC!, mint)).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "a stranger buys from the guard between the two steps: the settle job's second step takes the guard out, moves the price back onto the floor for nothing and launches; the buyer keeps what they bought, and what they paid waits for the owner",
    async () => {
      const presale = SOL / 2n;
      const { owner } = await world.ownerWithSale("guard-buyer", [presale]);
      await world.close(owner);
      await strangersFirstStep(owner, await stranger());
      const mint = world.mints.get(owner)!;
      const a = await launchAddresses(owner);
      const guardIn = (await world.tokenAccount(a.reserveX))!.amount;

      // A buy from the guard, as any wallet sends one: 0.00005 SOL buys about
      // half of its 10 tokens (the program's tests). The pool held no SOL:
      // what it holds now is what the buyer paid.
      const buyer = await stranger();
      const paid = SOL / 20_000n;
      await world.buy(buyer, mint, paid);
      const buyersTokens = await world.associatedAccount(buyer.address, mint);
      const bought = (await world.tokenAccount(buyersTokens))!.amount;
      expect(bought).toBeGreaterThan(0n);
      expect(bought).toBeLessThan(guardIn);
      expect((await world.tokenAccount(a.reserveX))!.amount).toBe(
        guardIn - bought
      );
      expect((await world.tokenAccount(a.reserveY))!.amount).toBe(paid);

      // The settle job, as `npm run settle-sales -- --run` runs it.
      const lines: string[] = [];
      const before = new Set(world.seen);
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
      expect(report.launched).toBeGreaterThanOrEqual(1);

      // The second step alone, and in it DLMM Pro's calls: the guard out,
      // the price down to the floor and up into the floor's own tick for
      // nothing (DLMM Pro 0.2.0's swap_partial_fill), the supply in, the
      // sale's buy. Six calls more than an untouched pool's at the most
      // (the program's tests).
      const seconds = (
        await Promise.all(
          sentSince(before).map(async (signature) => {
            const landed = await landedTransaction(signature);
            const step = dlmmStepOf(landed.own, mint, "launch");
            return step ? { step, computeUnits: landed.computeUnits } : null;
          })
        )
      ).filter((found) => found !== null);
      expect(seconds).toHaveLength(1);
      const [{ step, computeUnits }] = seconds;
      const nameOf = (data: Uint8Array) =>
        DLMM_INTERFACE.instructions.find(({ discriminator }) =>
          discriminator.every((byte, at) => data[at] === byte)
        )?.name ?? "unknown";
      expect(
        step.called
          .filter(
            ({ programAddress, data }) =>
              programAddress === DLMM_PRO_PROGRAM_ADDRESS &&
              !EVENT_TAG.every((byte, at) => data[at] === byte)
          )
          .map(({ data }) => nameOf(data))
      ).toEqual([
        "remove_liquidity_by_bps",
        "swap_partial_fill",
        "swap_partial_fill",
        "add_liquidity_imbalance",
        "swap",
      ]);
      expect(callsOf(step)).toBeGreaterThan(SECOND_STEP_CALLS);
      expect(callsOf(step)).toBeLessThanOrEqual(SECOND_STEP_CALLS + 6);
      console.log(
        `[dlmm-e2e] the second step after a buy from the guard: ${callsOf(step)} calls, compute units ${computeUnits}`
      );

      // Launched, and the app's read-back holds it. The launch bought less
      // than an untouched pool's: the buyer's tokens make no liquidity.
      const ref = world.tokenRef(owner);
      expect(await verifyLaunch(world.reader(), ref)).toEqual({ ok: true });
      const record = (await readLaunchRecord(world.reader(), mint))!;
      expect(record.filledTotal).toBe(presale);
      expect(record.tokensBought).toBeGreaterThan(0n);
      expect(record.tokensBought).toBeLessThan(
        dlmmPresaleTokens(TEMPLATE, presale)
      );
      // Every token is in the pool, with the sale's buyers, with the buyer
      // from the guard, or dust in the vault; the buyer keeps theirs.
      const inPool = (await world.tokenAccount(a.reserveX))!.amount;
      const dust = (await world.tokenAccount(a.tokenVault))?.amount ?? 0n;
      expect(inPool + record.tokensBought + bought + dust).toBe(TOTAL_SUPPLY);
      expect((await world.tokenAccount(buyersTokens))!.amount).toBe(bought);
      expect(await world.balance(a.launchPayer)).toBe(0n);
      expect(await world.account(a.launchWsol)).toBeNull();

      // What the buyer paid waits in the sale's vault for the owner's first
      // claim: all of it but the pool's fee (1.5%), less a lamport of
      // rounding at the most.
      const { saleVault } = await findDlmmTokenAccounts({
        owner: world.walletOf(owner),
        mint,
      });
      const vaultAccount = (await world.account(saleVault))!;
      const waiting =
        (await world.balance(saleVault)) -
        (await world.reader().minimumBalance(vaultAccount.data.length));
      const net = paid - presaleFee(paid);
      expect(waiting).toBeLessThanOrEqual(net);
      expect(waiting).toBeGreaterThanOrEqual(net - 1n);
      console.log(
        `[dlmm-e2e] a buy from the guard: paid ${paid} lamports for ${bought} base units; ${waiting} lamports wait for the owner`
      );
    },
    TIMEOUT_MS
  );

  test(
    "nobody else can create a token's pool: DLMM Pro refuses a stranger who signs as the config's authority themselves, and one who names Bench's PDA unsigned; once Bench's first step has run the address is taken, also after the launch",
    async () => {
      // A token's pool is the pool of the token and wrapped SOL through
      // Bench's config, at an address anyone can work out, and whoever
      // creates it sets its fees and who may add liquidity, for good. What
      // keeps a stranger from creating it is one rule of DLMM Pro's: a pool
      // is created through a config only with the signature of the config's
      // pool creator authority, here the program's PDA, which nobody but
      // Bench's program signs for, inside a launch's first step. If Meteora
      // ever dropped or loosened that rule, a stranger could take an
      // unlaunched token's pool address, and that token could never launch
      // on DLMM Pro: nothing could be stolen, but the token would be stuck.
      // The weekly check of the live programs
      // (.github/workflows/live-programs.yml) runs this suite against
      // mainnet's DLMM Pro whenever Meteora has upgraded it. If the attempts
      // below ever stop failing, or fail in another way, that run is how
      // Bench finds out before a member's token does.
      const presale = SOL / 2n;
      const { owner } = await world.ownerWithSale("taken", [presale]);
      await world.close(owner);
      const mint = world.mints.get(owner)!;
      const a = await launchAddresses(owner);
      const config = a.dlmmConfig;
      const tokenState = (await world.tokenState(owner)).address;
      const { pool, oracle, reserveX, reserveY, poolCreator } =
        await findOutsidePoolAddresses({ mint, config });
      expect([pool, poolCreator]).toEqual([a.pool, a.poolCreator]);
      // Where an attempt that went through would have created an account.
      const watched = [pool, oracle, reserveX, reserveY];
      const nothingCreated = async () => {
        for (const address of watched)
          expect(await world.account(address)).toBeNull();
      };

      // An outsider with SOL, whose attempts are sent for real.
      const outsider = await stranger();
      /** The outsider's attempt alone, sent for real: how the chain answered. */
      const attempted = async (
        authority: OutsidePoolAuthority,
        creator?: Address
      ) =>
        await world.sendUnchecked(outsider, [
          await getOutsidePoolInstruction({
            mint,
            config,
            payer: outsider,
            authority: authority === "own-signature" ? outsider : poolCreator,
            creator,
          }),
        ]);
      for (const attempt of OUTSIDE_POOL_CASES) {
        const refused = await attempted(attempt.authority);
        expect(customErrorAt(refused.err, 0)).toBe(attempt.error);
        await nothingCreated();
      }
      // Naming the token state as the pool's creator, as Bench's first step
      // does, changes nothing: the PDA's signature is still missing.
      const asBench = await attempted("pda-unsigned", tokenState);
      expect(customErrorAt(asBench.err, 0)).toBe(ANCHOR_ACCOUNT_NOT_SIGNER);
      await nothingCreated();

      // The same attempts as the devnet script makes them
      // (scripts/close-and-launch-devnet.ts, `--outsider`): simulated, by
      // another wallet. Nothing is sent, and nothing is left.
      const newcomer = await stranger();
      const simulated = async (
        authority: OutsidePoolAuthority,
        by: KeyPairSigner = newcomer
      ) => {
        const built = await getOutsidePoolAttempt({
          mint,
          config,
          outsider: by,
          authority,
        });
        return {
          attemptAt: built.attemptAt,
          outcome: await world.simulate(by, built.instructions),
        };
      };
      const before = await Promise.all(watched.map(world.account));
      expect(failedNames(outsidePoolFreeChecks({ pool: before[0] }))).toEqual(
        []
      );
      for (const attempt of OUTSIDE_POOL_CASES)
        expect(
          failedNames(
            outsidePoolRefusalChecks({
              attempt,
              ...(await simulated(attempt.authority)),
            })
          )
        ).toEqual([]);
      expect(
        sameAccountsExist(before, await Promise.all(watched.map(world.account)))
      ).toBe(true);

      // A wallet that can't pay for the pool's accounts, which DLMM Pro
      // creates before it looks at who signed, gets no answer from DLMM
      // Pro, and the check says that, not that DLMM Pro let it through.
      const poor = await generateKeyPairSigner();
      await writeAccount(RPC!, poor.address, {
        owner: SYSTEM_PROGRAM,
        data: new Uint8Array(0),
        lamports: 4_000_000n,
      });
      const [unpaid] = outsidePoolRefusalChecks({
        attempt: OUTSIDE_POOL_CASES[0],
        ...(await simulated("own-signature", poor)),
      });
      expect(unpaid.ok).toBe(false);
      expect(unpaid.detail).toStartWith("the outsider's wallet can't pay");

      // The config's authority is all that keeps them out. With the
      // outsider's key written into Bench's config as its pool creator
      // authority (only Meteora's operator creates configs, and it created
      // this one for the program's PDA), the same attempt would land, and
      // its check fails in capitals. The config is written back before
      // anything else happens.
      const bench = (await world.account(config))!;
      const theirs = Uint8Array.from(bench.data);
      theirs.set(getAddressEncoder().encode(outsider.address), 24);
      await writeAccount(RPC!, config, { ...bench, data: theirs });
      const asAuthority = await simulated("own-signature", outsider);
      await writeAccount(RPC!, config, bench);
      expect((await world.account(config))!.data).toEqual(bench.data);
      expect(asAuthority.outcome.err).toBeNull();
      const [landed] = outsidePoolRefusalChecks({
        attempt: OUTSIDE_POOL_CASES[0],
        ...asAuthority,
      });
      expect(landed.ok).toBe(false);
      expect(landed.detail).toStartWith(
        "THE ATTEMPT WOULD HAVE LANDED: a stranger could take this token's pool address through Bench's config"
      );
      await nothingCreated();

      // Bench's first step takes the address.
      await strangersFirstStep(owner, await stranger());
      expect(
        failedNames(
          outsidePoolCreatorChecks({
            pool: await world.account(pool),
            tokenState,
          })
        )
      ).toEqual([]);
      await expectInUse(await attempted("own-signature"), pool);
      expect(
        failedNames(
          outsidePoolInUseChecks({
            pool,
            ...(await simulated("own-signature")),
          })
        )
      ).toEqual([]);

      // Once the token is live there are holders, and the address is in
      // use: by Bench's pool, which is as it was.
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      await world.buy(outsider, mint, SOL / 10n);
      const created = (await world.account(pool))!.data;
      await expectInUse(await attempted("own-signature"), pool);
      expect(
        failedNames(
          outsidePoolInUseChecks({
            pool,
            ...(await simulated("own-signature", outsider)),
          })
        )
      ).toEqual([]);
      expect((await world.account(pool))!.data).toEqual(created);
      expect(decodeDlmmPool(created).creator).toBe(tokenState);
    },
    TIMEOUT_MS
  );

  test(
    "a close that lapsed after the first step: the launcher refuses it; after the owner's next close the second step goes alone",
    async () => {
      const presale = SOL / 4n;
      const { owner } = await world.ownerWithSale("lapse", [presale]);
      await world.close(owner);
      await strangersFirstStep(owner, await stranger());

      // The close as old as a lapse and the day after it: the sale is open
      // again, and closable again from now.
      const state = await world.tokenState(owner);
      const now = await world.tick();
      const at = state.address;
      const found = (await world.account(at))!;
      const decoded = getTokenStateDecoder().decode(found.data);
      await writeAccount(RPC!, at, {
        owner: found.owner,
        lamports: found.lamports,
        data: Uint8Array.from(
          getTokenStateEncoder().encode({
            ...decoded,
            closedAt: now - CLOSE_LAPSE - REOPEN_WAIT - 120n,
          })
        ),
      });
      await world.tick();
      const before = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toMatchObject({ status: "failed", kind: "close-lapsed" });
      expect(sentSince(before)).toHaveLength(0);

      // The owner closes again; the pool was created already.
      await world.close(owner);
      const again = new Set(world.seen);
      const atStart = await beforeLaunch(owner);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      // The new close's own book opened and revealed, then the second step
      // alone with the fill in front of it.
      const launches = sentSince(again);
      expect(launches).toHaveLength(3);
      await expectLaunchedOnDlmm(owner, presale);
      const second = await landedTransaction(launches[2]);
      expect(second.own.map(callsOf)).toEqual([FILL_CALLS, SECOND_STEP_CALLS]);
      console.log(
        `[dlmm-e2e] the second step alone: ${callsOf(second.own[1])} calls, compute units ${second.computeUnits}`
      );
      expect(await scriptsReadBack(owner, presale, atStart, launches)).toEqual(
        []
      );
    },
    TIMEOUT_MS
  );

  test(
    "a close whose blockhash runs out before it reaches the cluster: the browser's code prepares and signs a fresh one by itself, which lands; then the relay's follow-up launches the smallest sale and pays it out",
    async () => {
      const { owner, depositors } = await world.ownerWithSale("unheard", [
        MIN_DEPOSIT,
      ]);
      /** What the relay's follow-up handed over to be kept alive (next/server's `after` in the app). */
      const followUps: Promise<unknown>[] = [];
      // As the owner's browser runs it (app/lib/close-sale/client.ts),
      // through the routes' handlers. The first relay's close never reaches
      // the cluster and runs out; the second relay is the real one, with
      // the relay's own follow-up.
      const relays = [
        unheardDeps,
        () =>
          world.closeDeps({
            launch: createCloseFollowUp(
              (work) => followUps.push(work),
              world.launcher
            ),
          }),
      ];
      let relayed = 0;
      const signedCloses: string[] = [];
      const stages: string[] = [];
      await world.tick();
      const outcome = await closeTrustedSale(
        { wallet: world.walletOf(owner), benchPayer: world.payer.address },
        {
          fetch: browserFetch(owner, (path) =>
            path.endsWith("/prepare")
              ? world.closeDeps()
              : relays[Math.min(relayed++, relays.length - 1)]()
          ),
          signTransaction: async (wire) => {
            const signed = await world.signAsMember(owner, wire);
            signedCloses.push(signed);
            return signed;
          },
          onStage: (stage) => stages.push(stage),
        }
      );
      // Two closes signed, each checked by the browser before it signed:
      // the owner pressed once.
      expect(signedCloses).toHaveLength(2);
      expect(stages).toEqual([
        "preparing",
        "signing",
        "confirming",
        "preparing",
        "signing",
        "confirming",
      ]);
      expect(outcome).toEqual({
        status: "closed",
        signature: expect.any(String) as never,
        launch: "launched",
      });
      if (!outcome.signature) throw new Error("the close has no signature");
      world.sent.push(outcome.signature as Signature);
      // The first close never landed, and never will: its bytes went
      // nowhere. A close's signature is its fee payer's, Bench's payer's,
      // which signs the same way each time: this is what the first close
      // would have landed as.
      const first = getTransactionDecoder().decode(
        getBase64Encoder().encode(signedCloses[0])
      );
      const firstSignature = getSignatureFromTransaction({
        ...first,
        signatures: {
          ...first.signatures,
          [world.payer.address]: await world.payer.sign(
            new Uint8Array(first.messageBytes)
          ),
        },
      });
      expect(outcome.signature).not.toBe(firstSignature);
      expect(await world.transaction(firstSignature)).toBeNull();

      // What the server is kept alive for after the answer: the payouts.
      expect(followUps).toHaveLength(1);
      await Promise.all(followUps);
      const mint = world.mints.get(owner)!;
      // The smallest sale there is buys tokens on DLMM Pro's curve too:
      // exactly what the template gives for it.
      const { record } = await expectLaunchedOnDlmm(owner, MIN_DEPOSIT);
      expect(record.tokensBought > 0n).toBe(true);
      expect(
        (await readLaunchRecord(world.reader(), mint))?.unpaidTickets
      ).toBe(0);
      // The only depositor gets everything the trusted sale bought.
      expect(
        (
          await world.tokenAccount(
            await world.associatedAccount(world.walletOf(depositors[0]), mint)
          )
        )?.amount
      ).toBe(record.tokensBought);
      expect(
        await world.account((await launchAddresses(owner)).payoutVault)
      ).toBeNull();
    },
    TIMEOUT_MS
  );

  test(
    "a sale closed another way while the relay sends: closed all the same, and the settle job launches it and pays it out",
    async () => {
      const presale = 5_000_000n;
      const { owner, depositors } = await world.ownerWithSale("other", [
        presale,
      ]);
      const { signed, lastValidBlockHeight } = await signedClose(owner);
      // The relay's sends never reach the cluster, and its blockhash runs
      // out at the sender's first look. Meanwhile, at the relay's first
      // send, the sale is closed another way: by a close of the owner's
      // that never went through Bench's relay.
      const real = createCloseSaleRpc(RPC!);
      let direct: SendOutcome | undefined;
      const rpc = {
        ...real,
        send: async () => {
          // Another transaction than the relay's, whatever the blockhash:
          // built from the same parts on the same blockhash, it would be
          // the very same close, with the same signature, and the relay
          // would rightly say its own close landed.
          direct ??= await closeDirectly(owner, CLOSE_COMPUTE_UNIT_LIMIT - 1);
        },
        chainHeight: runsOutAfterFirstLook(real),
        blockhashValid: async () => false,
      };
      await world.tick();
      expect(
        await relayCloseSale(
          { id: owner },
          signed,
          world.closeDeps({ rpc, sender: createRpcPullSubmitter({ rpc }) }),
          lastValidBlockHeight
        )
      ).toEqual({ status: "closed", launch: "pending" });
      expect(direct?.status).toBe("confirmed");
      expect((await world.tokenState(owner)).phase).toBe(SalePhase.Closed);

      // The settle job, as `npm run settle-sales -- --run` runs it: it
      // launches the closed sale and pays its depositor. Nothing of the
      // close is kept anywhere for it to send again.
      const first = await settle("run");
      expect(first.stopped).toBeUndefined();
      expect(first.launched).toBeGreaterThanOrEqual(1);

      const mint = world.mints.get(owner)!;
      expect((await world.tokenState(owner)).phase).toBe(SalePhase.Live);
      const { record } = await expectLaunchedOnDlmm(owner, presale);
      expect(
        (await readLaunchRecord(world.reader(), mint))?.unpaidTickets
      ).toBe(0);
      expect(
        (
          await world.tokenAccount(
            await world.associatedAccount(world.walletOf(depositors[0]), mint)
          )
        )?.amount
      ).toBe(record.tokensBought);
      expect((await world.tokenState(owner)).presaleTotal).toBe(presale);

      // A dry run afterwards sends nothing.
      const sendsBefore = world.sends;
      const dry = await settle("dry-run");
      expect(dry.stopped).toBeUndefined();
      expect(world.sends).toBe(sendsBefore);
    },
    TIMEOUT_MS
  );

  test(
    "every transaction was version 1, and every owner has a pull key",
    async () => {
      for (const signature of world.sent)
        expect((await transactionOf(signature))?.version).toBe(1);
      let landed = 0;
      for (const signature of world.seen) {
        const found = await transactionOf(signature);
        if (!found) continue;
        expect(found.version).toBe(1);
        landed += 1;
      }
      // At least the closes, the launches and the payouts above.
      expect(landed).toBeGreaterThanOrEqual(8);
      // No sale closed without one: each owner here registered theirs
      // through Bench's builder and relay.
      expect(world.owners.length).toBeGreaterThanOrEqual(8);
      for (const owner of world.owners) {
        const [pullKeys] = await findPullKeysPda({
          owner: world.walletOf(owner),
        });
        expect(
          (await fetchMaybePullKeys(world.rpc, pullKeys, world.atConfirmed))
            .exists
        ).toBe(true);
      }
    },
    TIMEOUT_MS
  );
});
