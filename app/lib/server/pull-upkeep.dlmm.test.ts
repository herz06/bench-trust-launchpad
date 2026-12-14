/**
 * pull-upkeep.ts on DLMM Pro: Bench's half of a DLMM Pro token's fees, read
 * the DLMM Pro way and collected with `dlmm_collect_fees`. On the made-up
 * chain, with the pool, its tick arrays and the position as the real
 * program's recorded run left them (anchor/programs/bench/tests/fixtures/
 * dlmm.vectors.json); the transaction Bench sends is read with an
 * independent reader (app/lib/testing/v1-wire.ts) and held to the
 * instruction's accounts written out by hand (app/lib/dlmm/
 * test-instructions.ts), not to the app's builders. What must hold:
 * - a pool DLMM Pro opened, and one a pull emptied, read as nothing to
 *   collect, never as a failure: three failures in a row stop the settle
 *   job's collections of every token (launcher.ts);
 * - the collection is `dlmm_collect_fees` alone, with its own budget, from
 *   bench_payer, at the job's threshold (COLLECT_MIN_LAMPORTS);
 * - the program's `NothingToCollect` is "nothing", by its name and number.
 * No network:
 *   bun test --conditions=react-server app/lib/server/pull-upkeep.dlmm.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  address,
  getBase64Encoder,
  type Address,
  type Base64EncodedWireTransaction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
} from "../../generated/bench";
import { findDlmmTokenAccounts } from "../dlmm/bench-addresses";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { COLLECT_ACCOUNTS, expectedAccounts } from "../dlmm/test-instructions";
import { poolOfTokenState } from "../dlmm/test-pools";
import { anchorDiscriminator } from "../testing/relay-harness";
import {
  addressesOf,
  isSigner,
  isWritable,
  parseV1,
  type V1,
} from "../testing/v1-wire";
import type { SenderRpc } from "./bench-sender";
import { UnrecognizedPoolError } from "./fee-chain";
import {
  COLLECT_MIN_LAMPORTS,
  COLLECT_PRIORITY_FEE,
  collectFees,
  readCollectableFees,
  type UpkeepDependencies,
} from "./pull-upkeep";
import { hold, RENT, SOL } from "./test-claim-fees";
import { DLMM_OPENED_AT } from "./test-dlmm-claim-fees";
import {
  liveDlmmToken,
  recordedAccounts,
  type RecordedToken,
} from "./test-dlmm-pull";
import { newKeys } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
} from "./test-token-chain";

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const tokenNamed = (name: string): RecordedToken => {
  const found = vectors.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`no recorded token ${name}`);
  return found;
};

/** The pool's four accounts as a recorded claim, trade or pull found them. */
type PoolBytes = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
  position: string;
};

/** The first recorded claim: the position had earned 24,179,120 lamports. */
const EARNED = vectors.claims[0];
/** The recorded claim right after another: nothing left to claim. */
const NOTHING = vectors.claims.find((claim) => claim.feesLamports === "0")!;
/** The recorded trade into a pool a pull emptied: nothing in it any more. */
const EMPTIED = vectors.trades.find(
  (trade) => trade.error === 6023 || trade.note.includes("holds nothing")
)!;

/** Bench's half of `fees`, by the program's rule: half, rounded down. */
const half = (fees: bigint) => fees / 2n;

/** Where a slot of a position keeps the token-Y fees it counted (app/lib/dlmm/accounts.ts). */
const FEE_PENDING_Y_AT = 144 + 104;
/** The pool's status (u16) and how it collects its fee (u8), in its header (app/lib/dlmm/accounts.ts). */
const POOL_STATUS_AT = 566;
const COLLECT_FEE_MODE_AT = 574;

/**
 * bench_payer's RPC for the sender (bench-sender.ts), recording what it is
 * asked: every simulation passes unless `state.simulation` says otherwise,
 * and every transaction sent lands at once.
 */
function fakeSender() {
  const simulated: Base64EncodedWireTransaction[] = [];
  const sent: Base64EncodedWireTransaction[] = [];
  const state = {
    simulation: {
      err: null as unknown,
      logs: ["Program log: Instruction: DlmmCollectFees"] as
        readonly string[] | null,
    },
  };
  let blockhashes = 0;
  const rpc: SenderRpc = {
    async latestBlockhash() {
      return {
        blockhash: testBlockhash(blockhashes++),
        lastValidBlockHeight: 1_000n,
      };
    },
    async blockHeight() {
      return 900n;
    },
    async simulate(transaction) {
      simulated.push(transaction);
      return { ...state.simulation, unitsConsumed: 70_000n };
    },
    async send(transaction) {
      sent.push(transaction);
    },
    async signatureStatus() {
      return { confirmed: true, err: null };
    },
  };
  return { rpc, simulated, sent, state };
}

/**
 * A member whose live token is on DLMM Pro, its pool's accounts as `found`
 * says (the recorded token's), Bench's fee account and the token's SOL
 * vault at their rent minimum, bench_payer with 1 SOL, and the upkeep's
 * dependencies. `opened` writes DLMM Pro's mark that the pool was opened to
 * everyone; `pendingFees` writes fees the position's first slot counted.
 */
async function world(
  found: PoolBytes = EARNED,
  options: {
    opened?: boolean;
    pendingFees?: bigint;
    dlmmRecord?: boolean;
    /** What Meteora's operators switched off in the pool (its status). */
    status?: number;
    /** The pool's fee collected another way: it no longer reads as Bench's. */
    unrecognized?: boolean;
  } = {}
) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const member = await newKeys();
  const token = tokenNamed(found.token);
  const mint = address(token.mint);
  await liveDlmmToken(
    chain,
    member.address,
    mint,
    { dlmmRecord: options.dlmmRecord },
    token
  );
  const accounts = await recordedAccounts(token);
  const dlmm = (at: Address, data: Uint8Array) =>
    chain.set({
      address: at,
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  const { tokenState } = await findDlmmTokenAccounts({
    owner: member.address,
    mint,
  });
  const pool = poolOfTokenState(bytes(found.pool), tokenState);
  if (options.opened) pool[DLMM_OPENED_AT] = 1;
  if (options.status !== undefined)
    new DataView(pool.buffer).setUint16(POOL_STATUS_AT, options.status, true);
  if (options.unrecognized) pool[COLLECT_FEE_MODE_AT] = 0;
  const position = bytes(found.position);
  if (options.pendingFees !== undefined)
    new DataView(position.buffer).setBigUint64(
      FEE_PENDING_Y_AT,
      options.pendingFees,
      true
    );
  dlmm(accounts.pool, pool);
  dlmm(accounts.tickArrayLower, bytes(found.floorTickArray));
  dlmm(accounts.tickArrayUpper, bytes(found.topTickArray));
  dlmm(accounts.position, position);
  const bench = await findDlmmTokenAccounts({ owner: member.address, mint });
  const [benchFees] = await findBenchFeesPda();
  hold(chain, bench.saleVault, RENT);
  hold(chain, benchFees, RENT);
  hold(chain, payer.address, SOL);
  const sender = fakeSender();
  const deps: UpkeepDependencies = {
    accounts: chain.reader,
    sender: { rpc: sender.rpc, benchPayer: payer },
    // No waiting between sends: every transaction lands at once here.
    send: { sleep: async () => {}, resendIntervalMs: 0 },
  };
  return {
    chain,
    payer,
    member,
    token,
    mint,
    accounts,
    bench,
    benchFees,
    sender,
    deps,
    /** The token as the settle job lists it. */
    listed: { owner: member.address, mint },
  };
}

/** A sent transaction, read with the independent reader. */
function decoded(wire: Base64EncodedWireTransaction): V1 {
  const parsed = parseV1(new Uint8Array(Buffer.from(wire, "base64")));
  if (!parsed.ok) throw new Error(parsed.why);
  return parsed.tx;
}

/** An account's role in a message: writable signer, writable, read-only. */
const roleOf = (tx: V1, index: number) =>
  isSigner(tx, index)
    ? isWritable(tx, index)
      ? "WS"
      : "RS"
    : isWritable(tx, index)
      ? "W"
      : "R";

describe("what a collection would bring Bench from a DLMM Pro token", () => {
  test("Bench's half of what the position earned, read from the pool, its tick arrays, the position, the SOL vault and Bench's fee account in one request", async () => {
    const w = await world();
    const fees = BigInt(EARNED.feesLamports);
    expect(fees).toBe(27_201_511n);
    expect((await readCollectableFees(w.listed, w.deps)).lamports).toBe(
      half(fees)
    );
    expect(w.chain.requests).toContainEqual([
      w.accounts.pool,
      w.accounts.tickArrayLower,
      w.accounts.tickArrayUpper,
      w.accounts.position,
      w.bench.saleVault,
      w.benchFees,
      // Meteora's switch over the whole of DLMM Pro.
      DLMM_POOL_AUTHORITY_ADDRESS,
    ]);
  });

  test("a pool DLMM Pro opened to everyone: nothing to collect, and no failure", async () => {
    const w = await world(EARNED, { opened: true });
    expect((await readCollectableFees(w.listed, w.deps)).lamports).toBe(0n);
    for (const minLamports of [undefined, 1n, 0n])
      expect(await collectFees(w.mint, w.deps, { minLamports })).toEqual({
        status: "below-threshold",
        lamports: 0n,
      });
    expect(w.sender.simulated).toHaveLength(0);
    expect(w.sender.sent).toHaveLength(0);
  });

  test("a pool a pull emptied: what its position still counts, nothing once the pull has claimed it; no failure", async () => {
    const w = await world(EMPTIED);
    expect((await readCollectableFees(w.listed, w.deps)).lamports).toBe(0n);
    for (const minLamports of [undefined, 0n])
      expect(await collectFees(w.mint, w.deps, { minLamports })).toEqual({
        status: "below-threshold",
        lamports: 0n,
      });
    expect(w.sender.simulated).toHaveLength(0);

    // Fees a slot counted before the pool was emptied: DLMM Pro still pays
    // them, so they are Bench's to collect.
    const counted = await world(EMPTIED, { pendingFees: 30_000_001n });
    expect(
      (await readCollectableFees(counted.listed, counted.deps)).lamports
    ).toBe(15_000_000n);
    expect(await collectFees(counted.mint, counted.deps)).toEqual({
      status: "collected",
      lamports: 15_000_000n,
    });
  });

  test("three opened pools in a row read as nothing, one after the other: none of them a failure", async () => {
    for (let i = 0; i < 3; i++) {
      const w = await world(EARNED, { opened: true });
      expect((await readCollectableFees(w.listed, w.deps)).lamports).toBe(0n);
    }
  });

  test("a position with nothing left to claim: 0", async () => {
    const w = await world(NOTHING);
    expect((await readCollectableFees(w.listed, w.deps)).lamports).toBe(0n);
    expect(await collectFees(w.mint, w.deps, { minLamports: 0n })).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
  });

  test("a pool Meteora paused (its swaps, its adding or both switched off): Bench's half read and collected as from an open pool", async () => {
    const lamports = half(BigInt(EARNED.feesLamports));
    for (const status of [1, 2, 3]) {
      const w = await world(EARNED, { status });
      expect((await readCollectableFees(w.listed, w.deps)).lamports).toBe(
        lamports
      );
      expect(await collectFees(w.mint, w.deps)).toEqual({
        status: "collected",
        lamports,
      });
      expect(w.sender.sent).toHaveLength(1);
    }
  });

  test("a pool that doesn't read as Bench's although the chain answered: its own error, and a collection's own kind of failure, not the chain's", async () => {
    const w = await world(EARNED, { unrecognized: true });
    const error = await readCollectableFees(w.listed, w.deps).catch(
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(UnrecognizedPoolError);
    for (const minLamports of [undefined, 1n])
      expect(await collectFees(w.mint, w.deps, { minLamports })).toEqual({
        status: "failed",
        kind: "unrecognized-pool",
      });
    expect(w.sender.simulated).toHaveLength(0);
    // A chain that can't be read stays the chain's matter.
    w.chain.failReads = true;
    const unread = await readCollectableFees(w.listed, w.deps).catch(
      (thrown: unknown) => thrown
    );
    expect(unread).toBeInstanceOf(Error);
    expect(unread).not.toBeInstanceOf(UnrecognizedPoolError);
    expect(await collectFees(w.mint, w.deps)).toEqual({
      status: "failed",
      kind: "chain-error",
    });
  });

  test("an answer without the pool or the position isn't a reading of them: the chain's matter, not a pool that isn't Bench's", async () => {
    for (const missing of ["pool", "position"] as const) {
      const w = await world();
      w.chain.accounts.delete(w.accounts[missing]);
      const error = await readCollectableFees(w.listed, w.deps).catch(
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(UnrecognizedPoolError);
      expect(await collectFees(w.mint, w.deps)).toEqual({
        status: "failed",
        kind: "chain-error",
      });
    }
  });

  test("a token whose DLMM Pro record is missing: the chain doesn't read as the program wrote it, a failure", async () => {
    const w = await world(EARNED, { dlmmRecord: false });
    await expect(readCollectableFees(w.listed, w.deps)).rejects.toThrow();
    expect(await collectFees(w.mint, w.deps)).toEqual({
      status: "failed",
      kind: "chain-error",
    });
  });
});

describe("collecting from a DLMM Pro token", () => {
  test("from the minimum on: one version 1 transaction of bench_payer's, `dlmm_collect_fees` alone, with its own budget", async () => {
    const w = await world();
    const lamports = half(BigInt(EARNED.feesLamports));
    expect(lamports >= COLLECT_MIN_LAMPORTS).toBe(true);
    expect(await collectFees(w.mint, w.deps)).toEqual({
      status: "collected",
      lamports,
    });
    // Simulated, then sent as it was simulated.
    expect(w.sender.simulated).toHaveLength(1);
    expect(w.sender.sent).toEqual([w.sender.simulated[0]]);
    const tx = decoded(w.sender.sent[0]);
    const keys = addressesOf(tx);
    expect(keys[0]).toBe(w.payer.address);
    expect(tx.header.signers).toBe(1);
    expect(w.payer.signed).toHaveLength(1);
    expect(tx.config).toEqual({
      computeUnitLimit: 150_000,
      loadedAccountsDataSizeLimit: 32 * 1024 * 1024,
      priorityFee: COLLECT_PRIORITY_FEE.startLamports,
    });
    expect(tx.instructions).toHaveLength(1);
  });

  test("its bytes: the instruction's 25 accounts in the program's order and roles, and its discriminator", async () => {
    const w = await world();
    await collectFees(w.mint, w.deps);
    const tx = decoded(w.sender.sent[0]);
    const keys = addressesOf(tx);
    const [instruction] = tx.instructions;
    expect(keys[instruction.program]).toBe(BENCH_PROGRAM_ADDRESS);
    // Every account from raw seeds and the recorded pool, by hand.
    const names = await expectedAccounts(
      w.token,
      { payer: w.payer.address, owner: w.member.address },
      BENCH_PROGRAM_ADDRESS
    );
    expect(COLLECT_ACCOUNTS).toHaveLength(25);
    expect(instruction.accounts.map((index) => keys[index])).toEqual(
      COLLECT_ACCOUNTS.map(([name]) => names[name])
    );
    expect(instruction.accounts.map((index) => roleOf(tx, index))).toEqual(
      COLLECT_ACCOUNTS.map(([, role]) => role)
    );
    expect([...instruction.data]).toEqual([
      ...anchorDiscriminator("dlmm_collect_fees"),
    ]);
    // Nobody but bench_payer signs, and the owner's wallet isn't named.
    expect(keys).not.toContain(w.member.address);
    // The message names nothing else.
    expect(new Set(keys)).toEqual(
      new Set(COLLECT_ACCOUNTS.map(([name]) => names[name]))
    );
  });

  test("the threshold: Bench's half below it stays in the position, nothing simulated; at it, collected", async () => {
    const w = await world();
    const lamports = half(BigInt(EARNED.feesLamports));
    expect(
      await collectFees(w.mint, w.deps, { minLamports: lamports + 1n })
    ).toEqual({ status: "below-threshold", lamports });
    expect(w.sender.simulated).toHaveLength(0);
    expect(
      await collectFees(w.mint, w.deps, { minLamports: lamports })
    ).toEqual({ status: "collected", lamports });
    expect(w.sender.sent).toHaveLength(1);
  });

  test("the program's NothingToCollect, by its name and number: someone collected in between, nothing sent", async () => {
    const w = await world();
    w.sender.state.simulation = {
      err: {
        InstructionError: [0, { Custom: BENCH_ERROR__NOTHING_TO_COLLECT }],
      },
      logs: [
        `Program log: AnchorError occurred. Error Code: NothingToCollect. Error Number: ${BENCH_ERROR__NOTHING_TO_COLLECT}. Error Message: Nothing to collect.`,
      ],
    };
    expect(await collectFees(w.mint, w.deps)).toEqual({ status: "nothing" });
    expect(w.sender.sent).toHaveLength(0);
  });

  test("the same number without the program's name for it is another program's refusal: a failure", async () => {
    const w = await world();
    for (const logs of [
      null,
      [
        `Program log: Custom program error: 0x${BENCH_ERROR__NOTHING_TO_COLLECT.toString(16)}`,
      ],
      [
        `Program log: AnchorError occurred. Error Code: SomethingElse. Error Number: ${BENCH_ERROR__NOTHING_TO_COLLECT}.`,
      ],
    ]) {
      w.sender.state.simulation = {
        err: {
          InstructionError: [0, { Custom: BENCH_ERROR__NOTHING_TO_COLLECT }],
        },
        logs,
      };
      expect(await collectFees(w.mint, w.deps)).toEqual({
        status: "failed",
        kind: "simulation-failed",
      });
    }
    expect(w.sender.sent).toHaveLength(0);
  });

  test("what goes wrong is a kind: the chain unread, a token that isn't live", async () => {
    const w = await world();
    w.chain.failReads = true;
    expect(await collectFees(w.mint, w.deps)).toEqual({
      status: "failed",
      kind: "chain-error",
    });
    await expect(readCollectableFees(w.listed, w.deps)).rejects.toThrow();
    w.chain.failReads = false;
    const stranger = (await newKeys()).address;
    expect(await collectFees(stranger, w.deps)).toEqual({
      status: "failed",
      kind: "not-live",
    });
    expect(
      (
        await readCollectableFees(
          { owner: w.member.address, mint: stranger },
          w.deps
        )
      ).lamports
    ).toBe(0n);
    expect(w.sender.sent).toHaveLength(0);
  });
});
