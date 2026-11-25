import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getDlmmPoolDecoder,
  getDlmmPoolEncoder,
} from "../../generated/bench";
import { findDlmmPoolRecordAddress } from "../dlmm/bench-addresses";
import {
  buildDlmmWithdrawAllInstruction,
  DLMM_PULL_COMPUTE_UNIT_LIMIT,
  DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/pull";
import { expectedAccounts, PULL_ACCOUNTS } from "../dlmm/test-instructions";
import { getSecp256r1Instruction } from "../pull-keys/encoding";
import {
  buildPullTransaction,
  buildWithdrawAllInstruction,
  PULL_COMPUTE_UNIT_LIMIT,
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../pull/transactions";
import { buildPullTransactionFor } from "../amm/pull";
import {
  MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT,
  MAX_PULL_COMPUTE_UNIT_LIMIT,
  PullError,
  type PullErrorCode,
} from "./pull-relay";
import { DLMM_TOKEN, setupDlmm } from "./test-dlmm-pull";
import { accountsOf, APPROVAL, LIFETIME, setup, signAs } from "./test-pull";
import { rentFor } from "./test-token-chain";

/**
 * The pull relay for a token on DLMM Pro (pull-relay.ts): the AMM, the
 * instruction and the cap come from the chain, never from what was sent,
 * and Bench's payer may end higher only by exactly what others had sent to
 * the addresses it lends rent for. What the relay checks of every pull
 * (the member, the signatures, the budget, the tip, the simulation) is in
 * pull-relay.test.ts.
 */

type DlmmSetup = Awaited<ReturnType<typeof setupDlmm>>;
type Config = Parameters<typeof setTransactionMessageConfig>[0] | null;

/** The rent of an account without data: the least a transfer can leave at a new address. */
const LEAST = rentFor(0);
/** The rent of the pull's wrapped-SOL account, which bench_payer lends. */
const WSOL_RENT = rentFor(165);

/** A transaction of these instructions, built by hand, with DLMM Pro's budget unless `config` says otherwise. */
function handBuilt(
  feePayer: Address,
  instructions: readonly Instruction[],
  config?: Config
): string {
  const base = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  const budget =
    config === undefined
      ? {
          computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit:
            DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        }
      : config;
  const message = budget
    ? setTransactionMessageConfig(
        budget,
        base as Parameters<typeof setTransactionMessageConfig>[1]
      )
    : base;
  return getBase64EncodedWireTransaction(
    compileTransaction(message as Parameters<typeof compileTransaction>[0])
  );
}

/** The member's DLMM Pro pull, as Bench's builder makes it. */
const dlmmPull = (s: DlmmSetup) =>
  buildDlmmWithdrawAllInstruction({
    payer: s.payer.address,
    owner: s.member.address,
    mint: s.mint,
    accounts: s.accounts,
    approval: APPROVAL.approval,
  });

async function refused(
  attempt: Promise<unknown>,
  code: PullErrorCode,
  message?: string
): Promise<PullError> {
  let error: unknown;
  try {
    await attempt;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(PullError);
  const pullError = error as PullError;
  expect(pullError.code).toBe(code);
  if (message) expect(pullError.message).toContain(message);
  return pullError;
}

/** After a refusal: bench_payer signed nothing and nothing was handed over. */
function untouched(s: {
  payer: { signed: unknown[] };
  submissions: unknown[];
}) {
  expect(s.payer.signed).toHaveLength(0);
  expect(s.submissions).toHaveLength(0);
}

// Nothing about a pull is logged, whatever becomes of it.
let logged: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {})
  );
});
afterEach(() => {
  for (const spy of logged) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

describe("relaying the pull of a token on DLMM Pro", () => {
  test("checked as dlmm_withdraw_all, simulated with the temporary order's three accounts watched, then signed and submitted", async () => {
    const s = await setupDlmm();
    const wire = await s.pull();
    const result = await s.relay(wire);

    expect(s.simulated).toEqual([wire]);
    expect(s.watchedAsked).toEqual([
      [s.order.orderNftMint, s.order.orderNftAccount, s.order.limitOrder],
    ]);
    expect(s.payer.signed).toHaveLength(1);
    expect(s.submissions).toHaveLength(1);
    expect(result).toEqual({
      status: "landed",
      signature: s.submissions[0].signature,
    });
  });

  test("the order's addresses the relay watches are the ones the program takes, derived from raw seeds", async () => {
    const s = await setupDlmm();
    const want = await expectedAccounts(
      { ...DLMM_TOKEN, mint: s.mint, owner: s.member.address },
      { payer: s.payer.address, owner: s.member.address },
      BENCH_PROGRAM_ADDRESS
    );
    expect(s.order).toEqual({
      orderNftMint: want.orderNftMint,
      orderNftAccount: want.orderNftAccount,
      limitOrder: want.limitOrder,
    });
    expect(s.pullWsol).toBe(want.pullWsol);
    // And the instruction the relay accepts is the hand-written list's.
    const pull = await dlmmPull(s);
    expect(pull.accounts?.map((account) => account.address)).toEqual(
      PULL_ACCOUNTS.map(([name]) => want[name])
    );
  });

  test("where pulls go through Jito, the pull carries the tip", async () => {
    const s = await setupDlmm({ tip: true });
    expect((await s.relay(await s.pull())).status).toBe("landed");
    expect(s.submissions).toHaveLength(1);
  });

  test("DLMM Pro owes no restart: the DAMM v2 flag on its record doesn't stop the pull", async () => {
    const s = await setupDlmm({ restartPending: true });
    expect((await s.relay(await s.pull())).status).toBe("landed");
  });
});

describe("the AMM is the chain's, never the transaction's", () => {
  test("DAMM v2's withdraw_all for a token on DLMM Pro: refused before anything is simulated", async () => {
    const s = await setupDlmm();
    const damm = await signAs(
      s.member,
      await buildPullTransaction(
        {
          programId: BENCH_PROGRAM_ADDRESS,
          benchPayer: s.payer.address,
          owner: s.member.address,
          mint: s.mint,
          pool: s.accounts.pool,
          lifetime: LIFETIME,
          tip: null,
        },
        APPROVAL
      )
    );
    await refused(
      s.relay(damm),
      "bad_transaction",
      "The second instruction must be dlmm_withdraw_all"
    );
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("dlmm_withdraw_all for a token on DAMM v2: refused before anything is simulated", async () => {
    const s = await setup();
    const { accounts } = await setupDlmm();
    const dlmm = await signAs(
      s.member,
      await buildPullTransactionFor(
        {
          programId: BENCH_PROGRAM_ADDRESS,
          benchPayer: s.payer.address,
          owner: s.member.address,
          venue: { amm: "dlmm", mint: s.mint, pool: s.pool },
          dlmm: { ...accounts, pool: s.pool },
          lifetime: LIFETIME,
          tip: null,
        },
        APPROVAL
      )
    );
    // DLMM Pro's budget is already over DAMM v2's cap: that refuses it
    // first. Within DAMM v2's cap, the instruction does.
    await refused(s.relay(dlmm), "bad_transaction", "compute unit limit");
    const pull = await buildDlmmWithdrawAllInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      accounts: { ...accounts, pool: s.pool },
      approval: APPROVAL.approval,
    });
    const within = await signAs(
      s.member,
      handBuilt(
        s.member.address,
        [getSecp256r1Instruction(APPROVAL.signature), pull],
        {
          computeUnitLimit: MAX_PULL_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        }
      )
    );
    await refused(
      s.relay(within),
      "bad_transaction",
      "The second instruction must be withdraw_all"
    );
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("the cap is the token's AMM's: 600,000 on DLMM Pro, and DAMM v2's 400,000 stays DAMM v2's", async () => {
    expect(MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT).toBe(600_000);
    expect(MAX_PULL_COMPUTE_UNIT_LIMIT).toBe(400_000);

    const s = await setupDlmm();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await dlmmPull(s),
    ];
    const good = {
      computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    };
    for (const [config, message] of [
      [null, "compute unit limit"],
      [
        { ...good, computeUnitLimit: MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT + 1 },
        "at most 600000",
      ],
      [
        {
          ...good,
          loadedAccountsDataSizeLimit:
            DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + 1,
        },
        "loaded accounts data size",
      ],
      [{ ...good, heapSize: 64 * 1024 }, "heap"],
      [{ ...good, priorityFeeLamports: 1n }, "priority fee"],
    ] as const) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, instructions, config as Config)
      );
      await refused(s.relay(wire), "bad_transaction", message);
    }
    untouched(s);

    // DLMM Pro's cap, and a budget between the two caps, pass for DLMM Pro.
    for (const computeUnitLimit of [
      MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT,
      500_000,
    ]) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, instructions, { ...good, computeUnitLimit })
      );
      expect((await s.relay(wire)).status).toBe("landed");
    }
    expect(s.submissions).toHaveLength(2);

    // The same budget between the caps is refused for a DAMM v2 token.
    const d = await setup();
    const damm = await signAs(
      d.member,
      handBuilt(
        d.member.address,
        [
          getSecp256r1Instruction(APPROVAL.signature),
          await buildWithdrawAllInstruction({
            payer: d.payer.address,
            owner: d.member.address,
            mint: d.mint,
            pool: d.pool,
            approval: APPROVAL.approval,
          }),
        ],
        {
          computeUnitLimit: 500_000,
          loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        }
      )
    );
    await refused(d.relay(damm), "bad_transaction", "at most 400000");
    // DAMM v2's own budget is unchanged.
    expect(PULL_COMPUTE_UNIT_LIMIT).toBeLessThanOrEqual(
      MAX_PULL_COMPUTE_UNIT_LIMIT
    );
  });
});

describe("what the relay refuses of a DLMM Pro pull before anything is signed", () => {
  test("a token whose DLMM Pro record is missing, or names another pool: the chain isn't what a launch leaves", async () => {
    const missing = await setupDlmm({ dlmmRecord: false });
    await refused(
      missing.relay(await missing.pull()),
      "send_failed",
      "The chain couldn't be read"
    );
    untouched(missing);

    const other = await setupDlmm();
    const at = await findDlmmPoolRecordAddress(other.mint);
    const record = other.chain.accounts.get(at)!;
    other.chain.set({
      ...record,
      data: Uint8Array.from(
        getDlmmPoolEncoder().encode({
          ...getDlmmPoolDecoder().decode(record.data),
          pool: address("11111111111111111111111111111112"),
        })
      ),
    });
    await refused(
      other.relay(await other.pull()),
      "send_failed",
      "The chain couldn't be read"
    );
    untouched(other);
  });

  test("dlmm_withdraw_all with another pool account, an account more or less, another role, or a byte more", async () => {
    const s = await setupDlmm();
    const pull = await dlmmPull(s);
    const accounts = pull.accounts ?? [];
    const data = pull.data ?? new Uint8Array();
    const stranger = address("Stake11111111111111111111111111111111111111");
    const at = (name: string) =>
      PULL_ACCOUNTS.findIndex(([named]) => named === name);
    const swap = (i: number, j: number) => {
      const copy = [...accounts];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    };
    const variants: Instruction[] = [
      // The two tick arrays swapped.
      { ...pull, accounts: swap(at("tickArrayLower"), at("tickArrayUpper")) },
      // Another bitmap extension, oracle, order or wrapped-SOL account.
      ...["bitmapExtension", "oracle", "limitOrder", "pullWsol"].map(
        (name) => ({
          ...pull,
          accounts: accounts.map((account, i) =>
            i === at(name) ? { ...account, address: stranger } : account
          ),
        })
      ),
      // An account more, read-only or writable, or one less.
      ...[AccountRole.READONLY, AccountRole.WRITABLE].map((role) => ({
        ...pull,
        accounts: [...accounts, { address: stranger, role }],
      })),
      { ...pull, accounts: accounts.slice(0, -1) },
      // The order's mint read-only, the pool read-only.
      ...["orderNftMint", "pool"].map((name) => ({
        ...pull,
        accounts: accounts.map((account, i) =>
          i === at(name) ? { ...account, role: AccountRole.READONLY } : account
        ),
      })),
      // The settings, which a pull only reads, named writable.
      {
        ...pull,
        accounts: accounts.map((account, i) =>
          i === at("global")
            ? { ...account, role: AccountRole.WRITABLE }
            : account
        ),
      },
      // A byte more.
      { ...pull, data: Uint8Array.from([...data, 0]) },
      // Another instruction of the program's: its tag's last byte changed.
      {
        ...pull,
        data: Uint8Array.from([
          ...data.slice(0, 7),
          data[7] ^ 0xff,
          ...data.slice(8),
        ]),
      },
    ];
    for (const variant of variants) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, [
          getSecp256r1Instruction(APPROVAL.signature),
          variant,
        ])
      );
      await refused(s.relay(wire), "bad_transaction");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);

    // The same instruction, unchanged, passes.
    const wire = await signAs(
      s.member,
      handBuilt(s.member.address, [
        getSecp256r1Instruction(APPROVAL.signature),
        pull,
      ])
    );
    expect((await s.relay(wire)).status).toBe("landed");
  });
});

describe("what Bench's payer may end with after a DLMM Pro pull", () => {
  /**
   * The same pull relayed again with the simulation moving bench_payer's
   * lamports by `moves`: whether Bench signed and handed it over this time.
   */
  async function relayedWith(
    s: DlmmSetup,
    wire: string,
    moves: bigint
  ): Promise<boolean> {
    const signed = s.payer.signed.length;
    const handed = s.submissions.length;
    const simulated = s.simulated.length;
    s.state.payerMoves = moves;
    const outcome = await s.relay(wire).then(
      () => null,
      (error: unknown) => error
    );
    expect(s.simulated.length).toBe(simulated + 1);
    if (outcome === null) {
      expect(s.payer.signed.length).toBe(signed + 1);
      expect(s.submissions.length).toBe(handed + 1);
      return true;
    }
    expect(outcome).toBeInstanceOf(PullError);
    expect(outcome).toMatchObject({ code: "payer_changed", status: 422 });
    expect(s.payer.signed.length).toBe(signed);
    expect(s.submissions.length).toBe(handed);
    return false;
  }

  /** How the node answers: every account's balances (Agave), the watched accounts only, or neither (bench_payer's account alone). */
  const NODES = ["balances", "watched", "neither"] as const;
  type Node = (typeof NODES)[number];
  async function setupFor(node: Node, orderMade: boolean) {
    const s = await setupDlmm();
    s.state.nodeBalances = node === "balances";
    s.state.watchedKnown = node === "watched";
    s.state.orderMade = orderMade;
    return s;
  }

  /**
   * Gifts of 0, the least a transfer leaves at a new address, just below,
   * at and above the wrapped-SOL account's rent, and far above.
   */
  const GIFTS = [
    0n,
    LEAST,
    WSOL_RENT - 1n,
    WSOL_RENT,
    WSOL_RENT + 1n,
    200_000_000n,
  ];
  const ADDRESSES = [
    "pullWsol",
    "orderNftMint",
    "orderNftAccount",
    "limitOrder",
  ] as const;
  const addressOf = (s: DlmmSetup, name: (typeof ADDRESSES)[number]) =>
    name === "pullWsol" ? s.pullWsol : s.order[name];
  /** What bench_payer ends higher by when `lying` was sent to each of the four addresses (run 3's rule). */
  const sparedAtAllFour = (
    lying: bigint,
    wsolRent: bigint,
    orderMade: boolean
  ) => (lying < wsolRent ? lying : wsolRent) + (orderMade ? 3n * lying : 0n);

  for (const node of NODES)
    test(`${node === "balances" ? "with the node's balances" : node === "watched" ? "with the watched accounts only" : "with neither"}: nothing sent beforehand, bench_payer ends where it began, to the lamport`, async () => {
      for (const orderMade of [true, false]) {
        const s = await setupFor(node, orderMade);
        const wire = await s.pull();
        for (const moves of [-1n, 1n, -LEAST, -WSOL_RENT, WSOL_RENT])
          expect(await relayedWith(s, wire, moves)).toBe(false);
        expect(await relayedWith(s, wire, 0n)).toBe(true);
      }
    });

  for (const node of ["balances", "watched"] as const)
    test(`${node === "balances" ? "with the node's balances" : "with the watched accounts only"}: lamports sent to one of the four addresses: bench_payer ends higher by the wrapped-SOL account's up to its rent, and by an order account's whole if the pull made an order, and by nothing else`, async () => {
      for (const name of ADDRESSES)
        for (const orderMade of [true, false])
          for (const lying of GIFTS) {
            const s = await setupFor(node, orderMade);
            const wire = await s.pull();
            if (lying > 0n) s.gift(addressOf(s, name), lying);
            const spared =
              name === "pullWsol"
                ? lying < WSOL_RENT
                  ? lying
                  : WSOL_RENT
                : orderMade
                  ? lying
                  : 0n;
            expect(await relayedWith(s, wire, spared)).toBe(true);
            for (const moves of [spared - 1n, spared + 1n])
              expect(await relayedWith(s, wire, moves)).toBe(false);
            // What a pull without an order would have left, where it
            // differs: not this pull's.
            if (name !== "pullWsol" && lying > 0n)
              expect(await relayedWith(s, wire, orderMade ? 0n : lying)).toBe(
                false
              );
          }
    }, 120_000);

  test("lamports at all four addresses at once, as run 3 measured them: with an order, the wrapped-SOL account's up to its rent and all three order accounts' whole; on the floor, the wrapped-SOL account's alone", async () => {
    for (const node of ["balances", "watched"] as const)
      for (const lying of [LEAST, 200_000_000n]) {
        for (const orderMade of [true, false]) {
          const s = await setupFor(node, orderMade);
          const wire = await s.pull();
          for (const name of ADDRESSES) s.gift(addressOf(s, name), lying);
          const spared = sparedAtAllFour(lying, WSOL_RENT, orderMade);
          expect(await relayedWith(s, wire, spared)).toBe(true);
          expect(await relayedWith(s, wire, spared + 1n)).toBe(false);
          expect(await relayedWith(s, wire, spared - 1n)).toBe(false);
        }
      }
    // The rule above, with mainnet's rents, gives what run 3 measured
    // against mainnet's DLMM Pro to the lamport: 890,880 at each of the
    // four, 3,563,520 with an order and 890,880 without (dust left);
    // 200,000,000 at each, 602,039,280 with an order.
    const MAINNET_WSOL_RENT = 2_039_280n;
    expect(sparedAtAllFour(890_880n, MAINNET_WSOL_RENT, true)).toBe(3_563_520n);
    expect(sparedAtAllFour(890_880n, MAINNET_WSOL_RENT, false)).toBe(890_880n);
    expect(sparedAtAllFour(200_000_000n, MAINNET_WSOL_RENT, true)).toBe(
      602_039_280n
    );
  }, 60_000);

  test("an order made of some of its accounts and not others, or an order account that ends with something else: refused whatever bench_payer shows", async () => {
    for (const node of ["balances", "watched"] as const) {
      const s = await setupFor(node, true);
      const wire = await s.pull();
      for (const name of ADDRESSES.slice(1)) s.gift(addressOf(s, name), LEAST);
      for (const closed of [
        [true, false, false],
        [false, true, true],
        [true, true, false],
      ]) {
        s.state.closed = closed;
        for (const moves of [0n, LEAST, 2n * LEAST, 3n * LEAST])
          expect(await relayedWith(s, wire, moves)).toBe(false);
      }

      // The order account ends with a lamport more than it had.
      const odd = await setupFor(node, false);
      const oddWire = await odd.pull();
      odd.gift(odd.order.limitOrder, LEAST);
      const simulate = odd.deps.rpc.simulate;
      odd.deps.rpc.simulate = async (transaction, benchPayer, watch) => {
        const answer = await simulate(transaction, benchPayer, watch);
        const raise = (
          accounts: readonly Address[],
          after: readonly bigint[]
        ) =>
          after.map((lamports, i) =>
            accounts[i] === odd.order.limitOrder ? lamports + 1n : lamports
          );
        return {
          ...answer,
          balances: answer.balances && {
            before: answer.balances.before,
            after: raise(accountsOf(transaction), answer.balances.after),
          },
          ...(answer.watchedAfter && watch
            ? { watchedAfter: raise(watch, answer.watchedAfter) }
            : {}),
        };
      };
      for (const moves of [0n, -1n, LEAST])
        expect(await relayedWith(odd, oddWire, moves)).toBe(false);
    }
  });

  test("with neither, bench_payer may end at either value an order or none would leave it with, and at nothing else", async () => {
    for (const orderMade of [true, false]) {
      const s = await setupFor("neither", orderMade);
      const wire = await s.pull();
      s.gift(s.pullWsol, WSOL_RENT + 7n);
      s.gift(s.order.orderNftMint, LEAST);
      s.gift(s.order.limitOrder, 5_000_000n);
      const base = WSOL_RENT;
      const all = LEAST + 5_000_000n;
      for (const moves of [base, base + all])
        expect(await relayedWith(s, wire, moves)).toBe(true);
      for (const moves of [
        0n,
        base - 1n,
        base + 1n,
        base + LEAST,
        base + 5_000_000n,
        base + all + 1n,
      ])
        expect(await relayedWith(s, wire, moves)).toBe(false);
    }
  });

  test("with the node's balances, nothing else is read for them; without, bench_payer, the wrapped-SOL address and the order's three are read in one request", async () => {
    const s = await setupDlmm();
    s.chain.accounts.delete(s.payer.address);
    expect((await s.relay(await s.pull())).status).toBe("landed");
    for (const account of [
      s.payer.address,
      s.pullWsol,
      s.order.orderNftMint,
      s.order.orderNftAccount,
      s.order.limitOrder,
    ])
      expect(s.chain.reads).not.toContain(account);

    for (const node of ["watched", "neither"] as const) {
      const t = await setupFor(node, true);
      expect((await t.relay(await t.pull())).status).toBe("landed");
      expect(t.chain.requests).toContainEqual([
        t.payer.address,
        t.pullWsol,
        t.order.orderNftMint,
        t.order.orderNftAccount,
        t.order.limitOrder,
      ]);
    }
  });

  test("a node that says nothing of bench_payer after: nothing is signed", async () => {
    const s = await setupFor("neither", true);
    s.state.payerAfterKnown = false;
    await refused(
      s.relay(await s.pull()),
      "send_failed",
      "couldn't tell what the pull does to its payer"
    );
    expect(s.simulated).toHaveLength(1);
    untouched(s);
  });
});
