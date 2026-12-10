/**
 * TESTS ONLY. A member with a live token on DLMM Pro on a made-up chain,
 * bench_payer, and the pull relay's dependencies (pull-relay.test.ts,
 * pull-handler.test.ts and the DLMM Pro relay tests): the token's launch
 * record names DLMM Pro, and its DLMM Pro record names the pool's accounts
 * (one of the real program's recorded tokens,
 * anchor/programs/bench/tests/fixtures/dlmm.vectors.json). The simulation
 * moves bench_payer as `state` says and closes the temporary order's
 * accounts or leaves them, as a pull does.
 */
import { address, type Address } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  getDlmmPoolEncoder,
  getLaunchRecordEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { buildPullTransactionFor } from "../amm/pull";
import {
  dlmmPoolAccountsOf,
  findDlmmOrderAddresses,
  findDlmmPoolRecordAddress,
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { RECORDED_DLMM_CONFIG } from "./test-dlmm-launch";
import { relayPull, type PullRelayDependencies } from "./pull-relay";
import type { PullOutcome, PullSubmission } from "./pull-submitter";
import { SECRET_RPC_URL } from "./test-env";
import {
  accountsOf,
  APPROVAL,
  LIFETIME,
  MEMBER,
  newKeys,
  PAYER_LAMPORTS,
  signAs,
  TIP,
  URI,
} from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  SYSTEM_PROGRAM,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

/** A token the real program launched on DLMM Pro, as the fixture recorded it. */
export type RecordedToken = (typeof vectors.tokens)[number];

/** The recorded token whose pool the made-up chain's token is on. */
export const DLMM_TOKEN: RecordedToken = vectors.tokens[0];

/** The pool's accounts as a recorded token's DLMM Pro record names them. */
export function recordedAccounts(
  token: RecordedToken
): Promise<DlmmPoolAccounts> {
  return dlmmPoolAccountsOf({
    pool: address(token.pool),
    oracle: address(token.oracle),
    reserveX: address(token.reserveX),
    reserveY: address(token.reserveY),
    position: address(token.position),
    positionNftAccount: address(token.positionNftAccount),
    tickArrayLower: address(token.floorTickArray),
    tickArrayUpper: address(token.topTickArray),
  });
}

/** The pool's accounts as the recorded token's DLMM Pro record names them. */
export const DLMM_ACCOUNTS: Promise<DlmmPoolAccounts> =
  recordedAccounts(DLMM_TOKEN);

/**
 * `owner`'s token `mint` as `dlmm_launch` leaves it: live, its launch record
 * naming DLMM Pro and the pool, its DLMM Pro record naming the pool's
 * accounts (`token`'s, a token the real program recorded).
 * `record.restartPending` writes the flag DLMM Pro never sets;
 * `record.dlmmRecord: false` leaves the DLMM Pro record out;
 * `record.phase` other than live leaves the token in that phase of its
 * trusted sale, with no launch record and no DLMM Pro record.
 */
export async function liveDlmmToken(
  chain: FakeChain,
  owner: Address,
  mint: Address,
  record: {
    restartPending?: boolean;
    dlmmRecord?: boolean;
    phase?: SalePhase;
  } = {},
  token: RecordedToken = DLMM_TOKEN
) {
  const accounts = await recordedAccounts(token);
  await writeToken(chain, { owner, mint, number: 32, uri: URI });
  const a = await findDlmmTokenAccounts({ owner, mint });
  const state = chain.accounts.get(a.tokenState)!;
  const phase = record.phase ?? SalePhase.Live;
  chain.set({
    ...state,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(state.data),
        phase,
      })
    ),
  });
  if (phase !== SalePhase.Live) return;
  chain.set({
    address: a.launchRecord,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(191),
    executable: false,
    data: Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint,
        pool: accounts.pool,
        position: accounts.position,
        launchedAt: 1_800_000_600n,
        tokensBought: 1_000_000n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 255,
        positionNftMintBump: 255,
        restartPending: record.restartPending ?? false,
        pulls: 0,
        lastPullAt: 0n,
        amm: 1,
        filledTotal: 0n,
        parkedTokens: 0n,
        reserved: new Uint8Array(34),
      })
    ),
  });
  if (record.dlmmRecord === false) return;
  chain.set({
    address: await findDlmmPoolRecordAddress(mint),
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(413),
    executable: false,
    data: Uint8Array.from(
      getDlmmPoolEncoder().encode({
        mint,
        pool: accounts.pool,
        oracle: accounts.oracle,
        reserveX: accounts.reserveX,
        reserveY: accounts.reserveY,
        position: accounts.position,
        positionNftAccount: accounts.positionNftAccount,
        tickArrayLower: accounts.tickArrayLower,
        tickArrayUpper: accounts.tickArrayUpper,
        floorSqrtPrice: BigInt(vectors.template.floorSqrtPrice),
        floorTick: vectors.template.floorTick,
        topTick: vectors.template.topTick,
        tickSpacing: vectors.template.tickSpacing,
        orderLamports: BigInt(vectors.template.orderLamports),
        orderSaleTokens: BigInt(vectors.template.orderSaleTokens),
        createdAt: 1_800_000_500n,
        bump: 255,
        positionNftMintBump: 255,
        orderNftMintBump: 255,
        config: RECORDED_DLMM_CONFIG,
        reserved: new Uint8Array(32),
      })
    ),
  });
}

/**
 * A member with a live DLMM Pro token, bench_payer, and the relay's
 * dependencies. The fake RPC's simulation moves bench_payer's lamports by
 * `state.payerMoves` (nothing, as the program does), and gives every
 * account's balances as Agave does, or, with `state.nodeBalances` off,
 * only the watched accounts after it (`state.watchedKnown` off: not
 * those either, as Surfpool).
 */
export async function setupDlmm(
  options: {
    tip?: boolean;
    restartPending?: boolean;
    dlmmRecord?: boolean;
  } = {}
) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  chain.set({
    address: payer.address,
    owner: SYSTEM_PROGRAM,
    lamports: PAYER_LAMPORTS,
    executable: false,
    data: new Uint8Array(),
  });
  const member = await newKeys();
  const mint = (await newKeys()).address;
  await liveDlmmToken(chain, member.address, mint, options);
  const accounts = await DLMM_ACCOUNTS;
  const [tokenState] = await findTokenStatePda({ owner: member.address });
  const order = await findDlmmOrderAddresses({ mint, tokenState });
  const { pullWsol } = await findDlmmTokenAccounts({
    owner: member.address,
    mint,
  });

  const simulated: string[] = [];
  /** How many messages bench_payer had signed when each simulation ran. */
  const signedAtSimulation: number[] = [];
  /** Whose account each simulation was asked to give after it. */
  const watched: Address[] = [];
  /** What each simulation was asked to watch besides bench_payer. */
  const watchedAsked: (readonly Address[] | undefined)[] = [];
  const submissions: PullSubmission[] = [];
  /** The limits each submission was handed: the relay's deadline. */
  const submitLimits: ({ deadline?: number } | undefined)[] = [];
  const state = {
    simulation: { err: null as unknown, logs: ["Program log: ok"] as string[] },
    /** Whether the RPC fails the simulation outright. */
    simulateThrows: false,
    /** Whether the member is within the rate limit. */
    allowed: true,
    outcome: { status: "landed" } as PullOutcome,
    /** What the simulated pull does to bench_payer's lamports. */
    payerMoves: 0n,
    /** Whether the simulated pull made an order: its three accounts end closed. */
    orderMade: true,
    /** Per order account (mint, NFT account, order): closed after the pull; overrides `orderMade`. */
    closed: null as readonly boolean[] | null,
    nodeBalances: true,
    payerAfterKnown: true,
    /** Whether the node answers the watched accounts after the simulation. */
    watchedKnown: true,
  };
  const orderAccounts = [
    order.orderNftMint,
    order.orderNftAccount,
    order.limitOrder,
  ];
  const closedAfter = (address: Address) => {
    const index = orderAccounts.indexOf(address);
    if (index < 0) return false;
    return state.closed ? state.closed[index] : state.orderMade;
  };
  const lamportsOf = (address: Address) =>
    chain.accounts.get(address)?.lamports ?? 0n;
  const deps: PullRelayDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) => (id === MEMBER ? member.address : null),
    allow: () => state.allowed,
    benchPayer: payer,
    rpc: {
      async simulate(transaction, benchPayer, watch) {
        simulated.push(transaction);
        signedAtSimulation.push(payer.signed.length);
        watched.push(benchPayer);
        watchedAsked.push(watch);
        if (state.simulateThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        const accountsInMessage = accountsOf(transaction);
        const before = accountsInMessage.map(lamportsOf);
        const after = accountsInMessage.map((account, i) =>
          account === benchPayer
            ? before[i] + state.payerMoves
            : // A pull closes its wrapped-SOL account, and its order's
              // accounts where it made one.
              closedAfter(account) || account === pullWsol
              ? 0n
              : before[i]
        );
        return {
          ...state.simulation,
          balances: state.nodeBalances ? { before, after } : null,
          benchPayerAfter: state.payerAfterKnown
            ? lamportsOf(benchPayer) + state.payerMoves
            : null,
          ...(watch
            ? {
                watchedAfter: state.watchedKnown
                  ? watch.map((account) =>
                      closedAfter(account) ? 0n : lamportsOf(account)
                    )
                  : null,
              }
            : {}),
        };
      },
    },
    submitter: {
      async submit(submission, limits) {
        submissions.push(submission);
        submitLimits.push(limits);
        return state.outcome;
      },
    },
    tip: options.tip ?? false,
  };
  /** Lamports sent beforehand to `at`, as anyone may send them. */
  const gift = (at: Address, lamports: bigint) =>
    chain.set({
      address: at,
      owner: SYSTEM_PROGRAM,
      lamports,
      executable: false,
      data: new Uint8Array(),
    });
  const context = {
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer: payer.address,
    owner: member.address,
    venue: { amm: "dlmm" as const, mint, pool: accounts.pool },
    dlmm: accounts,
    lifetime: LIFETIME,
    tip: options.tip ? TIP : null,
  };
  /** The member's DLMM Pro pull as their browser sends it. */
  const pull = async () =>
    signAs(member, await buildPullTransactionFor(context, APPROVAL));
  /** Relays `transaction`, with its blockhash's last valid height as the browser read it (LIFETIME's). */
  const relay = (transaction: string, memberId = MEMBER) =>
    relayPull(
      {
        memberId,
        transaction,
        lastValidBlockHeight: LIFETIME.lastValidBlockHeight,
      },
      deps
    );
  return {
    chain,
    payer,
    member,
    mint,
    accounts,
    order,
    pullWsol,
    deps,
    state,
    context,
    simulated,
    signedAtSimulation,
    watched,
    watchedAsked,
    submissions,
    submitLimits,
    gift,
    pull,
    relay,
    secret: SECRET_RPC_URL,
  };
}
