/**
 * TESTS ONLY. A member whose live token's position on DLMM Pro owes fees,
 * on the made-up chain, and the claim's dependencies with a fake RPC that
 * records what it is asked (claim-fees-relay.test.ts,
 * claim-fees-handlers.test.ts and the DLMM Pro claim tests). The pool, its
 * two tick arrays and the position are the bytes the real program's
 * recorded claim found (dlmm.vectors.json, `claims[0]`), so what the claim
 * pays is the recorded claim's fees, unless `pending` or `owe` sets what the
 * position owes. The fake RPC doesn't run the program: a test changes the
 * chain itself where a landing would.
 */
import {
  address,
  getBase64Encoder,
  type Address,
  type Signature,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { findBenchFeesPda } from "../../generated/bench";
import {
  decodeDlmmPositionArray,
  DLMM_POOL_HEADER_SIZE,
  DLMM_POSITION_ARRAY_HEADER_SIZE,
  DLMM_POSITION_SLOT_SIZE,
} from "../dlmm/accounts";
import {
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
  type DlmmTokenAccounts,
} from "../dlmm/bench-addresses";
import { claimableFees, feeGrowthInside } from "../dlmm/claimable";
import { benchPoolOf, slotLiquidity, type DlmmBenchPool } from "../dlmm/pool";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { poolOfTokenState } from "../dlmm/test-pools";
import {
  prepareClaimFees,
  relayClaimFees,
  type ClaimFeesDependencies,
} from "./claim-fees-relay";
import { hold, RENT, SOL } from "./test-claim-fees";
import {
  liveDlmmToken,
  recordedAccounts,
  type RecordedToken,
} from "./test-dlmm-pull";
import { SECRET_RPC_URL } from "./test-env";
import { MEMBER, newKeys, signAs, type Keys } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
  type FakeChain,
} from "./test-token-chain";

/** The recorded claim whose pool the made-up chain's token is on. */
export const DLMM_CLAIM = vectors.claims[0];
/** Its token, as the run recorded it. */
export const DLMM_CLAIM_TOKEN = vectors.tokens.find(
  (token) => token.name === DLMM_CLAIM.token
)!;
/** What the recorded claim's position had earned, in lamports. */
export const DLMM_FEES = BigInt(DLMM_CLAIM.feesLamports);

/**
 * Another recorded token's pool, position and tick arrays, for a second
 * member: the token "thin" right after its launch, before its first pull.
 */
const OTHER_STATE = vectors.pulls.find((pull) => pull.token === "thin")!;
const OTHER_TOKEN = vectors.tokens.find(
  (token) => token.name === OTHER_STATE.token
)!;

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));

/** Where DLMM Pro marks that the pool's access rule reached its target (app/lib/dlmm/pool.ts: dlmmPoolOpened). */
export const DLMM_OPENED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;

/**
 * `position`'s bytes, a position of `pool`, owing exactly `lamports` of
 * fees: every slot's fees counted up to now (its checkpoint set to the fee
 * growth inside the pool's range, so nothing more accrues until the pool
 * trades) and `lamports` pending in the first slot that holds liquidity
 * (the first slot if none does), nothing pending in the others. The token
 * fees stay as recorded: a Bench pool takes its fee in SOL. Where the
 * position's fields are, and what a claim of it pays, are the app's own
 * reading (dlmm/accounts.ts, dlmm/claimable.ts: claimableFees), checked.
 *
 * `checkpointAhead` counts the slots that far past the pool's fee growth:
 * a position as it was after a claim beside its pool as it was before it,
 * which no single read of the chain gives (and which isn't checked, since
 * no claim can pay what it comes to).
 */
export function positionOwing(
  position: Uint8Array,
  pool: DlmmBenchPool,
  lamports: bigint,
  options: { checkpointAhead?: bigint } = {}
): Uint8Array {
  const ahead = options.checkpointAhead ?? 0n;
  const slots = decodeDlmmPositionArray(position).slots;
  const end = (which: DlmmBenchPool["floor"]) => ({
    tick: which.tick,
    liquidityGross: pool.liquidity,
    feeGrowthOutsideX: which.feeGrowthOutsideX,
    feeGrowthOutsideY: which.feeGrowthOutsideY,
  });
  const inside = feeGrowthInside({
    tickCurrent: pool.tickCurrent,
    lower: end(pool.floor),
    upper: end(pool.top),
    feeGrowthGlobalX: pool.feeGrowthGlobalX,
    feeGrowthGlobalY: pool.feeGrowthGlobalY,
  });
  const owing = Math.max(
    0,
    slots.findIndex((slot) => slotLiquidity(slot) !== 0n)
  );
  const data = Uint8Array.from(position);
  const view = new DataView(data.buffer);
  slots.forEach((slot, i) => {
    const at = DLMM_POSITION_ARRAY_HEADER_SIZE + i * DLMM_POSITION_SLOT_SIZE;
    if (slotLiquidity(slot) !== 0n) {
      // The fee growth checkpoint in SOL, a u128 (around the end of 128 bits, as the program counts).
      const checkpoint = BigInt.asUintN(128, inside.y + ahead);
      view.setBigUint64(at + 80, BigInt.asUintN(64, checkpoint), true);
      view.setBigUint64(at + 88, checkpoint >> 64n, true);
    }
    // The fees pending in SOL, a u64.
    view.setBigUint64(at + 104, i === owing ? lamports : 0n, true);
  });
  if (ahead === 0n) {
    const owed = claimableFees(pool, decodeDlmmPositionArray(data)).lamports;
    if (owed !== lamports)
      throw new Error(`the position owes ${owed}, not ${lamports}`);
  }
  return data;
}

/**
 * Writes `owner`'s live token on the pool of `token` as `state` recorded
 * it, its position owing `pending` (the recorded position as it is if
 * `pending` is left out), and its SOL vault at its rent minimum. Returns
 * its addresses and `owe`, which sets what the position owes.
 */
async function tokenOwing(
  chain: FakeChain,
  owner: Address,
  token: RecordedToken,
  state: {
    pool: string;
    floorTickArray: string;
    topTickArray: string;
    position: string;
  },
  pending?: bigint
) {
  const mint = address(token.mint);
  await liveDlmmToken(chain, owner, mint, {}, token);
  const accounts: DlmmPoolAccounts = await recordedAccounts(token);
  const dlmm = (at: Address, data: Uint8Array) =>
    chain.set({
      address: at,
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  const bench: DlmmTokenAccounts = await findDlmmTokenAccounts({
    owner,
    mint,
  });
  const poolData = poolOfTokenState(bytes(state.pool), bench.tokenState);
  const floorTickArray = bytes(state.floorTickArray);
  const topTickArray = bytes(state.topTickArray);
  dlmm(accounts.pool, poolData);
  dlmm(accounts.tickArrayLower, floorTickArray);
  dlmm(accounts.tickArrayUpper, topTickArray);
  const pool = benchPoolOf({
    address: accounts.pool,
    mint,
    pool: { owner: DLMM_PRO_PROGRAM_ADDRESS, data: poolData },
    floorTickArray: { owner: DLMM_PRO_PROGRAM_ADDRESS, data: floorTickArray },
    topTickArray: { owner: DLMM_PRO_PROGRAM_ADDRESS, data: topTickArray },
  });
  if (!pool)
    throw new Error(`the recorded pool of ${token.name} isn't Bench's`);
  const recorded = bytes(state.position);
  /** Sets what the position owes, in lamports (positionOwing). */
  const owe = (lamports: bigint, options: { checkpointAhead?: bigint } = {}) =>
    dlmm(accounts.position, positionOwing(recorded, pool, lamports, options));
  /** Puts back the position as the recorded state had it. */
  const asRecorded = () => dlmm(accounts.position, recorded);
  if (pending === undefined) asRecorded();
  else owe(pending);
  hold(chain, bench.saleVault, RENT);
  return { mint, accounts, bench, owe, asRecorded };
}

/**
 * A member whose live token on DLMM Pro owes the recorded claim's fees (or
 * `pending`), bench_payer with 1 SOL, Bench's fee account at its rent
 * minimum, and the claim's dependencies. `opened` writes DLMM Pro's mark
 * that the pool was opened to everyone. The member's wallet holds nothing,
 * as most do.
 */
export async function setupDlmmClaim(
  options: { opened?: boolean; pending?: bigint } = {}
) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const member = await newKeys();
  const token = await tokenOwing(
    chain,
    member.address,
    DLMM_CLAIM_TOKEN,
    DLMM_CLAIM,
    options.pending
  );
  const { mint, accounts, bench } = token;
  if (options.opened) {
    const now = chain.accounts.get(accounts.pool)!;
    const data = Uint8Array.from(now.data);
    data[DLMM_OPENED_AT] = 1;
    chain.set({ ...now, data });
  }
  const [benchFees] = await findBenchFeesPda();
  hold(chain, benchFees, RENT);
  hold(chain, payer.address, SOL);

  /** Opens the pool, as a buy of the range's last token does on DLMM Pro. */
  const open = () => {
    const now = chain.accounts.get(accounts.pool)!;
    const data = Uint8Array.from(now.data);
    data[DLMM_OPENED_AT] = 1;
    chain.set({ ...now, data });
  };

  const wallets = new Map<string, Address>([[MEMBER, member.address]]);
  const simulated: string[] = [];
  /** How many messages bench_payer had signed when each simulation ran. */
  const signedAtSimulation: number[] = [];
  const sent: string[] = [];
  const confirmed: Signature[] = [];
  const state = {
    simulation: {
      err: null as unknown,
      logs: ["Program log: Instruction: DlmmClaimFees"] as string[] | null,
    },
    /** Whether the RPC fails each of its three calls outright. */
    simulateThrows: false,
    blockhashThrows: false,
    sendThrows: false,
    /** Blockhashes handed out. */
    blockhashes: 0,
    /** What became of a sent claim: it landed (with this error, if any), or was never seen. */
    landing: { err: null as unknown } as { err: unknown } | "unseen",
    /** Whether the member is within the rate limit. */
    allowed: true,
  };
  const deps: ClaimFeesDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) => wallets.get(id) ?? null,
    allow: () => state.allowed,
    benchPayer: payer,
    rpc: {
      async latestBlockhash() {
        if (state.blockhashThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        return {
          blockhash: testBlockhash(state.blockhashes++),
          lastValidBlockHeight: 1_000n,
        };
      },
      async simulate(transaction) {
        simulated.push(transaction);
        signedAtSimulation.push(payer.signed.length);
        if (state.simulateThrows || !state.simulation)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        return state.simulation;
      },
      async send(transaction) {
        if (state.sendThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        sent.push(transaction);
      },
      async confirm(signature) {
        confirmed.push(signature);
        if (state.landing === "unseen")
          throw new Error("The transaction wasn't confirmed in time");
        return state.landing;
      },
    },
  };

  const prepare = (memberId: string = MEMBER) =>
    prepareClaimFees({ id: memberId }, deps);
  /** The member's claim as their browser sends it: prepared by Bench, signed with their wallet. */
  const claim = async (signer: Keys = member, memberId: string = MEMBER) =>
    signAs(signer, (await prepare(memberId)).transaction);
  const relay = (transaction: string, memberId: string = MEMBER) =>
    relayClaimFees({ id: memberId }, transaction, deps);
  /**
   * Another member, with a live token of their own on another recorded
   * pool (the token "thin"), whose position owes `pending`.
   */
  const anotherMember = async (id: string, pending: bigint = DLMM_FEES) => {
    const keys = await newKeys();
    wallets.set(id, keys.address);
    return {
      keys,
      ...(await tokenOwing(
        chain,
        keys.address,
        OTHER_TOKEN,
        OTHER_STATE,
        pending
      )),
    };
  };
  return {
    chain,
    payer,
    member,
    mint,
    accounts,
    bench,
    benchFees,
    wallets,
    deps,
    state,
    simulated,
    signedAtSimulation,
    sent,
    confirmed,
    open,
    owe: token.owe,
    asRecorded: token.asRecorded,
    prepare,
    claim,
    relay,
    anotherMember,
  };
}
