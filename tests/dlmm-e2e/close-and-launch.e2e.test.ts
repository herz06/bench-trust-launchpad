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
 *   token's pool is the launch pool of the token and wrapped SOL, created
 *   by the token state, with no partner; the two steps make 42 and 18 of
 *   the 64 calls a transaction may make; Meteora keeps a fifth of the fee
 *   on the trusted sale's buy.
 * - Every future address funded below its rent beforehand: the two steps no
 *   longer fit 64 calls together, and the launcher sends them one after the
 *   other.
 * - A stranger's first step: it leaves the whole supply in Bench's vault
 *   and nothing of the two accounts it showed DLMM Pro, and costs its payer
 *   the rent of what it created. Then a stranger's index account for the
 *   pool, and the settle job finishing with the second step alone.
 * - Nobody else can create a token's pool: DLMM Pro refuses a stranger who
 *   doesn't hold the token, and before a launch nobody does; once Bench's
 *   pool exists, its address is taken. Sent for real, and simulated the way
 *   the devnet script makes the same attempts (scripts/lib/
 *   dlmm-outside-pool.ts).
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
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getSyncNativeInstruction,
} from "@solana-program/token";
import {
  AccountRole,
  generateKeyPairSigner,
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
  REOPEN_WAIT,
  SalePhase,
} from "@/app/generated/bench";
import { closeTrustedSale } from "@/app/lib/close-sale/client";
import { BENCH_LOADED_DATA_LIMIT } from "@/app/lib/chain/loaded-data";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "@/app/lib/chain/transactions";
import { decodeDlmmPool } from "@/app/lib/dlmm/accounts";
import { findDlmmLaunchPoolAddress } from "@/app/lib/dlmm/addresses";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
  type DlmmLaunchAddresses,
} from "@/app/lib/dlmm/bench-addresses";
import {
  dlmmLaunchTemplate,
  dlmmPresaleTokens,
} from "@/app/lib/dlmm/launch-template";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  POOL_TYPE_LAUNCH,
} from "@/app/lib/dlmm/program";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "@/app/lib/launch-addresses";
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
  findOutsidePoolAddresses,
  getOutsidePoolAttempt,
  getOutsidePoolInstruction,
  OUTSIDE_POOL_CASES,
  outsidePoolCreatorChecks,
  outsidePoolInUseChecks,
  outsidePoolRefusalChecks,
  outsidePoolVaultChecks,
  type OutsidePoolProof,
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
 * between the two steps (step 15) 61 of the 64 a transaction may make, 62
 * where the fill left refunds, which the launch moves into the fill's book
 * in one call more. Pinned here too: two or three calls are all the room
 * one transaction has left, and a build of Meteora's that needs more must
 * be noticed by this suite, which also runs against the live program, not
 * on a member's launch.
 */
const FIRST_STEP_CALLS = 42;
const FILL_CALLS = 1;
const SECOND_STEP_CALLS = 18;
const REFUND_CALLS = 1;
/**
 * The first step's calls where every address it creates was sent less than
 * its rent beforehand: DLMM Pro then creates each of its nine accounts in
 * three calls, not one.
 */
const FIRST_STEP_CALLS_FUNDED_BELOW_RENT = 60;
/** DLMM Pro's interface file: for an instruction of DLMM Pro's that the app never builds. */
const DLMM_INTERFACE = dlmmInterface as unknown as {
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string; writable?: boolean; signer?: boolean }[];
  }[];
};
/** An address of all zeroes: how DLMM Pro writes "nobody". */
const NOBODY = "11111111111111111111111111111111" as Address;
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

  /** Every address of `ownerId`'s DLMM Pro launch, from today's settings. */
  async function launchAddresses(
    ownerId: string
  ): Promise<DlmmLaunchAddresses> {
    const settings = await readDlmmSettings(world.reader());
    if (!settings) throw new Error("no DLMM Pro settings");
    return await findDlmmLaunchAddresses({
      mint: world.mints.get(ownerId)!,
      owner: world.walletOf(ownerId),
      floorArrayIndex: settings.floorArrayIndex,
      topArrayIndex: settings.topArrayIndex,
    });
  }

  /** The 16 addresses a DLMM Pro launch creates (the program's tests' list). */
  const futureAddresses = (a: DlmmLaunchAddresses): Address[] => [
    ...new Set([
      a.dlmmPoolRecord,
      a.launchPayer,
      a.launchTokens,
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
    ]),
  ];

  /** A stranger with SOL: anyone may send either launch step. */
  async function stranger(): Promise<KeyPairSigner> {
    const someone = await generateKeyPairSigner();
    await world.airdrop(someone.address, 5n);
    return someone;
  }

  /** The accounts the first step leaves, which its fee payer pays the rent of (the program's tests' list). */
  const createdByTheFirstStep = (a: DlmmLaunchAddresses): Address[] => [
    a.dlmmPoolRecord,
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
   * addresses beforehand, and what it must leave: the whole supply in
   * Bench's vault again, nothing of the two accounts that showed DLMM Pro
   * one base unit of the token and one lamport of wrapped SOL, and a fee
   * payer who paid the rent of what the step created and nothing else.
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
    const signature = await world.send(someone, signedBy(create, someone));
    const sent = await landedTransaction(signature);

    expect((await world.tokenAccount(a.tokenVault))?.amount).toBe(TOTAL_SUPPLY);
    expect(await world.account(a.launchTokens)).toBeNull();
    expect(await world.account(a.launchWsol)).toBeNull();
    expect(await world.balance(a.launchPayer)).toBe(0n);
    // The unit went out of the vault and came back inside the step, as its
    // own calls show.
    const [step] = sent.own;
    expect(vaultMovesOf(step.called, a.tokenVault)).toEqual({
      out: 1n,
      back: 1n,
    });
    // The lent rent, the two accounts' rent and the lamport all came back.
    expect(before - (await world.balance(someone.address))).toBe(
      (await rentOf(createdByTheFirstStep(a))) + sent.fee
    );
    expect(sent.own.map(callsOf)).toEqual([FIRST_STEP_CALLS]);
    console.log(
      `[dlmm-e2e] the first step alone: ${callsOf(step)} calls, compute units ${sent.computeUnits}`
    );
    return signature;
  }

  /** `lamports` of wrapped SOL in `owner`'s own account for it, which stays (a buy's is closed again); returns the account. */
  async function wrap(owner: KeyPairSigner, lamports: bigint) {
    const wsol = await world.associatedAccount(
      owner.address,
      WSOL_MINT_ADDRESS
    );
    await world.send(owner, [
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: owner,
        owner: owner.address,
        mint: WSOL_MINT_ADDRESS,
      }),
      transfer(owner, wsol, lamports),
      getSyncNativeInstruction({ account: wsol }),
    ]);
    return wsol;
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

  /** The addresses the devnet script holds Bench's payer to around a launch: what the launch leaves, and its three helper accounts. */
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
    helpers: [a.launchPayer, a.launchTokens, a.launchWsol],
  });

  /** What the devnet script reads before it launches: the lamports at Bench's payer and at every address the launch touches, the tokens in Bench's vault, and whether the first step's two accounts are there. */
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
      // Whether either account that held what the first step showed DLMM Pro
      // is a token account now: lamports sent to its address alone are none.
      shownLeft: (
        await Promise.all([a.launchTokens, a.launchWsol].map(world.account))
      ).some((found) => found?.owner === TOKEN_PROGRAM_ADDRESS),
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
          })
        : dlmmBetweenStepsChecks({
            vaultTokens: before.vaultTokens,
            shownLeft: before.shownLeft,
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
    // The pool is the launch pool of the token and wrapped SOL, at the one
    // address the two mints give, and the token state created it.
    expect(dlmm.pool).toBe(
      await findDlmmLaunchPoolAddress({
        mintA: ref.mint,
        mintB: WSOL_MINT_ADDRESS,
      })
    );
    expect(pool.creator).toBe((await world.tokenState(ownerId)).address);
    // A launch pool without a partner: the type is what makes Meteora's
    // part of each fee a fifth, and nobody gets a partner's share of it.
    expect(pool.poolType).toBe(POOL_TYPE_LAUNCH);
    expect(pool.poolPartner.partner).toBe(NOBODY);
    expect(pool.partnerFeeBps).toBe(0);
    // Nothing is left of the accounts that exist only inside the launch.
    const a = await launchAddresses(ownerId);
    expect(await world.balance(a.launchPayer)).toBe(0n);
    expect(await world.account(a.launchTokens)).toBeNull();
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

      // The calls of the two steps and the fill between them: together 61
      // of the 64 a transaction may make.
      const { own, watch } = await landedTransaction(launches[2]);
      expect(own.map(callsOf)).toEqual([
        FIRST_STEP_CALLS,
        FILL_CALLS,
        SECOND_STEP_CALLS,
      ]);

      // DLMM Pro's own account of the trusted sale's buy, the launch's one
      // swap: the pool's 1.5% fee on the whole sale, a fifth of it Meteora's
      // (a launch pool's share), nothing for a referral or a partner.
      const swaps = dlmmSwapEventsOf(watch.instructions ?? [], record.pool);
      expect(swaps).toHaveLength(1);
      const fee = presaleFee(presale);
      expect(swaps[0].amountIn).toBe(presale);
      expect(swaps[0].mmFee + swaps[0].protocolFee).toBe(fee);
      expect(swaps[0].protocolFee).toBe(fee / 5n);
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
      // 62 of the 64.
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
      // Its accounts and their roles as the interface file names them.
      const initialize = DLMM_INTERFACE.instructions.find(
        ({ name }) => name === "initialize_tick_bitmap_extension"
      )!;
      const named: Record<string, Address> = {
        pool: dlmm!.pool,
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
    "nobody else can create a token's pool: DLMM Pro refuses a stranger who shows an empty token account, Bench's vault or another token; once Bench's first step has run the address is taken, also for a holder after the launch",
    async () => {
      // A token and wrapped SOL have one launch pool, at an address anyone
      // can work out, and whoever creates it sets its fees and who may add
      // liquidity, for good. Bench has no config of Meteora's that keeps
      // that address for it. What keeps a stranger from creating the pool
      // of a token that hasn't launched is one rule of DLMM Pro's, that the
      // payer must hold some of both tokens, together with the fact that
      // Bench's vault holds every token there is until the launch. If
      // Meteora ever dropped or loosened that rule, a stranger could take
      // an unlaunched token's one pool address, and that token could never
      // launch on DLMM Pro: nothing could be stolen, but the token would be
      // stuck. The weekly check of the live programs
      // (.github/workflows/live-programs.yml) runs this suite against
      // mainnet's DLMM Pro whenever Meteora has upgraded it. If the three
      // attempts below ever stop failing, or fail in another way, that run
      // is how Bench finds out before a member's token does.
      const presale = SOL / 2n;
      const { owner } = await world.ownerWithSale("taken", [presale]);
      await world.close(owner);
      const mint = world.mints.get(owner)!;
      const a = await launchAddresses(owner);
      const tokenState = (await world.tokenState(owner)).address;
      expect((await world.tokenAccount(a.tokenVault))?.amount).toBe(
        TOTAL_SUPPLY
      );

      // An outsider with wrapped SOL, which anyone can have, and a token
      // account of their own, which holds nothing.
      const outsider = await stranger();
      const wsol = await wrap(outsider, SOL);
      const { pool, tokens, vault } = await findOutsidePoolAddresses({
        mint,
        outsider: outsider.address,
      });
      expect([pool, vault]).toEqual([a.pool, a.tokenVault]);
      await world.send(
        outsider,
        await getCreateAssociatedTokenIdempotentInstructionAsync({
          payer: outsider,
          owner: outsider.address,
          mint,
        })
      );
      expect(await world.tokenAccount(tokens)).toEqual({
        mint,
        owner: outsider.address,
        amount: 0n,
      });
      expect((await world.tokenAccount(wsol))?.amount).toBe(SOL);
      /** The outsider's attempt alone, sent for real: how the chain answered. */
      const attempted = async (proofX: Address, proofY: Address) =>
        await world.sendUnchecked(outsider, [
          await getOutsidePoolInstruction({
            mint,
            payer: outsider,
            proofX,
            proofY,
          }),
        ]);

      // Their own token account is empty; the vault holds the supply but
      // isn't theirs; and no other token stands in for this one.
      const shown = { "own-account": tokens, vault, "wrapped-sol": wsol };
      for (const attempt of OUTSIDE_POOL_CASES) {
        const refused = await attempted(shown[attempt.proof], wsol);
        expect(customErrorAt(refused.err, 0)).toBe(attempt.error);
        expect(await world.account(pool)).toBeNull();
      }

      // The same attempts as the devnet script makes them
      // (scripts/close-and-launch-devnet.ts, `--outsider`): simulated, by a
      // wallet that has neither token account, each transaction creating
      // both in front of the attempt. Nothing is sent, and nothing is left.
      const newcomer = await stranger();
      const theirs = await findOutsidePoolAddresses({
        mint,
        outsider: newcomer.address,
      });
      const simulated = async (
        proof: OutsidePoolProof,
        by: KeyPairSigner = newcomer
      ) => {
        const built = await getOutsidePoolAttempt({
          mint,
          outsider: by,
          proof,
        });
        return {
          attemptAt: built.attemptAt,
          outcome: await world.simulate(by, built.instructions),
        };
      };
      expect(
        failedNames(
          outsidePoolVaultChecks({
            vaultTokens: (await world.tokenAccount(vault))?.amount ?? null,
          })
        )
      ).toEqual([]);
      for (const attempt of OUTSIDE_POOL_CASES)
        expect(
          failedNames(
            outsidePoolRefusalChecks({
              attempt,
              ...(await simulated(attempt.proof)),
            })
          )
        ).toEqual([]);
      for (const address of [theirs.tokens, theirs.wsol, pool])
        expect(await world.account(address)).toBeNull();

      // A wallet that can't pay for what such a transaction creates on its
      // way gets no answer from DLMM Pro, and the check says that, not that
      // DLMM Pro let it through.
      const poor = await generateKeyPairSigner();
      await writeAccount(RPC!, poor.address, {
        owner: SYSTEM_PROGRAM,
        data: new Uint8Array(0),
        lamports: 4_000_000n,
      });
      const [unpaid] = outsidePoolRefusalChecks({
        attempt: OUTSIDE_POOL_CASES[0],
        ...(await simulated("own-account", poor)),
      });
      expect(unpaid.ok).toBe(false);
      expect(unpaid.detail).toStartWith("the outsider's wallet can't pay");

      // The token is all that keeps them out. With one base unit written
      // into the outsider's token account (no instruction can give anyone
      // one before the launch), the same attempt would land, and its check
      // fails in capitals. The unit is taken away again before anything
      // else happens.
      const empty = (await world.account(tokens))!;
      const holding = Uint8Array.from(empty.data);
      holding.set(getU64Encoder().encode(1n), 64);
      await writeAccount(RPC!, tokens, { ...empty, data: holding });
      const asHolder = await simulated("own-account", outsider);
      await writeAccount(RPC!, tokens, empty);
      expect((await world.tokenAccount(tokens))?.amount).toBe(0n);
      expect(asHolder.outcome.err).toBeNull();
      const [landed] = outsidePoolRefusalChecks({
        attempt: OUTSIDE_POOL_CASES[0],
        ...asHolder,
      });
      expect(landed.ok).toBe(false);
      expect(landed.detail).toStartWith(
        "THE ATTEMPT WOULD HAVE LANDED: a stranger could take this token's one pool address"
      );
      expect(await world.account(pool)).toBeNull();

      // Bench's first step takes the address, and still nobody holds a
      // token.
      await strangersFirstStep(owner, await stranger());
      expect(
        failedNames(
          outsidePoolCreatorChecks({
            pool: await world.account(pool),
            tokenState,
          })
        )
      ).toEqual([]);
      await expectInUse(await attempted(tokens, wsol), pool);
      expect(
        failedNames(
          outsidePoolInUseChecks({
            pool,
            ...(await simulated("own-account")),
          })
        )
      ).toEqual([]);

      // Once the token is live there are holders, and the address is in
      // use: by Bench's pool, which is as it was.
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      await world.buy(outsider, mint, SOL / 10n);
      expect((await world.tokenAccount(tokens))!.amount).toBeGreaterThan(0n);
      // The buy closed their wrapped-SOL account again.
      const wsolAgain = await wrap(outsider, SOL / 100n);
      const created = (await world.account(pool))!.data;
      await expectInUse(await attempted(tokens, wsolAgain), pool);
      expect(
        failedNames(
          outsidePoolInUseChecks({
            pool,
            ...(await simulated("own-account", outsider)),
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
