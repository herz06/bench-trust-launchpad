import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getAddressEncoder,
  getBase58Decoder,
  getBase64Decoder,
  getProgramDerivedAddress,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_LAUNCH_DISCRIMINATOR,
  findTokenVaultPda,
  getLaunchRecordEncoder,
  PAYOUT_DISCRIMINATOR,
} from "../../generated/bench";
import { DLMM_PRO_PROGRAM_ADDRESS, SWAP_DISCRIMINATOR } from "../dlmm/program";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../launch-addresses";
import type { PacedSender } from "./chain-history";
import { findLaunchRecordAddress } from "./launch-chain";
import {
  createPayoutRpc,
  createSalePayouts,
  paidOutOf,
  payoutVaultsOf,
  PAYOUTS_LIST_PAGE,
  PAYOUTS_MOST_LISTED,
  PAYOUTS_READ_TIMEOUT_MS,
  PAYOUTS_REFRESH_MS,
  PAYOUTS_TOKENS_KEPT,
  PAYOUTS_WAIT_MS,
  toPayoutTransaction,
  type PayoutRpc,
  type PayoutTransaction,
} from "./sale-payouts";
import { addressOf } from "./test-market";
import type { WatchInstruction } from "./token-events-types";

/** What the module wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The module wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is the one fixed line, and none names the RPC.
  for (const line of errors)
    expect(line).toBe("[my-token] payouts: unreadable");
});

// ---------------------------------------------------------------- a token and its payouts

/** Where the tests' clock starts. */
const START = 1_762_810_830_000;
/** A live token's mint, and its two vaults as the program derives them. */
const MINT = addressOf(1, 7);
const { payoutVault: PAYOUT_VAULT, tokenVault: TOKEN_VAULT } =
  await payoutVaultsOf(MINT);
/** The nth depositor's wallet, their token account of the mint, and their ticket. */
const wallet = (n: number) => addressOf(6, n);
const destination = (n: number) => addressOf(7, n);
const ticket = (n: number) => addressOf(8, n);
/** The token's state, launch record and pool, and Bench's settings and payer. */
const TOKEN_STATE = addressOf(9, 1);
const LAUNCH_RECORD = addressOf(9, 2);
const GLOBAL = addressOf(9, 3);
const PAYER = addressOf(9, 4);
const POOL = addressOf(2, 7);
const POOL_AUTHORITY = addressOf(9, 5);
const POOL_TOKEN_VAULT = addressOf(9, 6);
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

const u64 = (value: bigint) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
};
/** The Token program's Transfer: source, destination, authority. */
const transfer = (
  from: Address,
  to: Address,
  amount = 4_200_000_000n,
  authority: Address = TOKEN_STATE,
  program: Address = TOKEN_PROGRAM_ADDRESS
): WatchInstruction => ({
  programAddress: program,
  accounts: [from, to, authority],
  data: Uint8Array.of(3, ...u64(amount)),
});
/** TransferChecked: source, mint, destination, authority, with the decimals after the amount. */
const transferChecked = (
  from: Address,
  to: Address,
  amount = 4_200_000_000n
): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [from, MINT, to, TOKEN_STATE],
  data: Uint8Array.of(12, ...u64(amount), 6),
});
/** CloseAccount: the account, where its lamports go, its owner. */
const closeAccount = (account: Address): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [account, PAYER, TOKEN_STATE],
  data: Uint8Array.of(9),
});
/** The associated token program's idempotent creation of depositor n's account, as the launcher puts it in front. */
const createAccount = (n: number): WatchInstruction => ({
  programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  accounts: [
    PAYER,
    destination(n),
    wallet(n),
    MINT,
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM_ADDRESS,
  ],
  data: Uint8Array.of(1),
});
/** Bench's payout instruction, with `[ticket, destination]` pairs after its own accounts. */
const payoutInstruction = (
  pairs: readonly (readonly [Address, Address])[]
): WatchInstruction => ({
  programAddress: BENCH_PROGRAM_ADDRESS,
  accounts: [
    GLOBAL,
    PAYER,
    TOKEN_STATE,
    LAUNCH_RECORD,
    PAYOUT_VAULT,
    TOKEN_VAULT,
    TOKEN_PROGRAM_ADDRESS,
    ...pairs.flat(),
  ],
  data: Uint8Array.from(PAYOUT_DISCRIMINATOR),
});
/** The token accounts a transaction records, as the depositors' own. */
const recorded = (depositors: readonly number[]) =>
  new Map(
    depositors.map((n) => [destination(n), { mint: MINT, owner: wallet(n) }])
  );

/**
 * A payout batch as Bench's launcher sends it: an account creation per
 * depositor, then the payout, and the transfers the payout made into each
 * depositor's account. The last batch also moves the dust into the token
 * vault and closes the payout vault.
 */
function batch(
  depositors: readonly number[],
  options: { last?: boolean } = {}
): PayoutTransaction {
  return {
    failed: false,
    instructions: [
      ...depositors.map(createAccount),
      payoutInstruction(
        depositors.map((n) => [ticket(n), destination(n)] as const)
      ),
      ...depositors.map((n) => transfer(PAYOUT_VAULT, destination(n))),
      ...(options.last
        ? [transfer(PAYOUT_VAULT, TOKEN_VAULT, 3n), closeAccount(PAYOUT_VAULT)]
        : []),
    ],
    tokenAccounts: recorded(depositors),
  };
}

/** The launch: it creates the payout vault, and the presale's buy fills it from the pool. */
const LAUNCH: PayoutTransaction = {
  failed: false,
  instructions: [
    {
      programAddress: BENCH_PROGRAM_ADDRESS,
      accounts: [
        PAYER,
        TOKEN_STATE,
        LAUNCH_RECORD,
        MINT,
        TOKEN_VAULT,
        PAYOUT_VAULT,
        POOL,
      ],
      data: Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR),
    },
    {
      programAddress: DLMM_PRO_PROGRAM_ADDRESS,
      accounts: [POOL_AUTHORITY, POOL, PAYOUT_VAULT, POOL_TOKEN_VAULT],
      data: Uint8Array.from(SWAP_DISCRIMINATOR),
    },
    transfer(POOL_TOKEN_VAULT, PAYOUT_VAULT, 40_000_000_000n, POOL_AUTHORITY),
  ],
  tokenAccounts: new Map([
    [PAYOUT_VAULT, { mint: MINT, owner: TOKEN_STATE }],
    [POOL_TOKEN_VAULT, { mint: MINT, owner: POOL_AUTHORITY }],
  ]),
};

const VAULTS = {
  mint: MINT,
  payoutVault: PAYOUT_VAULT,
  tokenVault: TOKEN_VAULT,
};

// ---------------------------------------------------------------- the limits

describe("the limits", () => {
  test("a list of 2,000 entries in pages of 1,000, a read a minute that asks for a minute, 3 seconds for an answer, 100 tokens", () => {
    expect(PAYOUTS_LIST_PAGE).toBe(1_000);
    expect(PAYOUTS_MOST_LISTED).toBe(2_000);
    expect(PAYOUTS_REFRESH_MS).toBe(60_000);
    expect(PAYOUTS_READ_TIMEOUT_MS).toBe(60_000);
    expect(PAYOUTS_WAIT_MS).toBe(3_000);
    expect(PAYOUTS_TOKENS_KEPT).toBe(100);
  });

  test("the two vaults are the program's own addresses of the mint", async () => {
    const [payoutVault] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [
        new TextEncoder().encode("payout_vault"),
        getAddressEncoder().encode(MINT),
      ],
    });
    expect(PAYOUT_VAULT).toBe(payoutVault);
    expect(TOKEN_VAULT).toBe((await findTokenVaultPda({ mint: MINT }))[0]);
    // Another mint has others.
    const other = await payoutVaultsOf(addressOf(1, 8));
    expect(other.payoutVault).not.toBe(PAYOUT_VAULT);
    expect(other.tokenVault).not.toBe(TOKEN_VAULT);
  });
});

// ---------------------------------------------------------------- what one transaction paid out

describe("what a transaction paid out of the payout vault", () => {
  test("a batch with several pairs: each depositor whose account the vault paid, in the order the transfers ran", () => {
    expect(paidOutOf(batch([3, 1, 2]), VAULTS)).toEqual({
      depositors: [wallet(3), wallet(1), wallet(2)],
      unknown: 0,
    });
  });

  test("TransferChecked pays a depositor as Transfer does", () => {
    expect(
      paidOutOf(
        {
          ...batch([1]),
          instructions: [
            payoutInstruction([[ticket(1), destination(1)]]),
            transferChecked(PAYOUT_VAULT, destination(1)),
          ],
        },
        VAULTS
      )
    ).toEqual({ depositors: [wallet(1)], unknown: 0 });
  });

  test("the last batch's dust into Bench's token vault, and the vault's close, pay nobody", () => {
    expect(paidOutOf(batch([4, 5], { last: true }), VAULTS)).toEqual({
      depositors: [wallet(4), wallet(5)],
      unknown: 0,
    });
  });

  test("tokens that don't leave the payout vault are no payout: the presale's buy into it, a transfer out of another account, one out of the token vault", () => {
    expect(paidOutOf(LAUNCH, VAULTS)).toEqual({ depositors: [], unknown: 0 });
    expect(
      paidOutOf(
        {
          failed: false,
          instructions: [
            // A holder sends tokens on, and Bench's token vault moves some (a pull's price drop).
            transfer(destination(1), destination(2), 10n, wallet(1)),
            transfer(TOKEN_VAULT, destination(3)),
            // Into the vault, as anyone may.
            transfer(destination(4), PAYOUT_VAULT, 10n, wallet(4)),
          ],
          tokenAccounts: recorded([1, 2, 3, 4]),
        },
        VAULTS
      )
    ).toEqual({ depositors: [], unknown: 0 });
  });

  test("a pair alone names nobody: a payout that names a destination it paid nothing names no depositor", () => {
    // Anyone may send a payout; a pair whose ticket is closed, empty or no
    // ticket at all is skipped without its destination being looked at.
    // Here the attacker's own account (wallet 66) stands in two pairs, and
    // only depositor 1 is paid.
    const attacker = addressOf(7, 66);
    expect(
      paidOutOf(
        {
          failed: false,
          instructions: [
            payoutInstruction([
              [ticket(9), attacker],
              [ticket(1), destination(1)],
              [SYSTEM_PROGRAM, attacker],
            ]),
            transfer(PAYOUT_VAULT, destination(1)),
            // The attacker's account is paid, but not by the vault.
            transfer(destination(5), attacker, 99n, wallet(5)),
          ],
          tokenAccounts: new Map([
            ...recorded([1, 5]),
            [attacker, { mint: MINT, owner: addressOf(6, 66) }],
          ]),
        },
        VAULTS
      )
    ).toEqual({ depositors: [wallet(1)], unknown: 0 });
  });

  test("a destination whose owner the transaction doesn't record, records as nobody's, or records as another mint's: paid, but unknown", () => {
    expect(
      paidOutOf(
        {
          ...batch([1, 2, 3, 4]),
          tokenAccounts: new Map([
            [destination(1), { mint: MINT, owner: wallet(1) }],
            // 2: not recorded at all.
            [destination(3), { mint: MINT, owner: null }],
            [destination(4), { mint: addressOf(1, 8), owner: wallet(4) }],
          ]),
        },
        VAULTS
      )
    ).toEqual({ depositors: [wallet(1)], unknown: 3 });
  });

  test("a Token-2022 transfer that names the vault as its source moves none of its tokens: no payout", () => {
    expect(
      paidOutOf(
        {
          failed: false,
          instructions: [
            transfer(
              PAYOUT_VAULT,
              destination(1),
              10n,
              TOKEN_STATE,
              TOKEN_2022_PROGRAM_ADDRESS
            ),
          ],
          tokenAccounts: recorded([1]),
        },
        VAULTS
      )
    ).toEqual({ depositors: [], unknown: 0 });
  });

  test("a payout another program called pays like one of the transaction's own: what ran is listed whole", () => {
    const wrapper = addressOf(3, 1);
    expect(
      paidOutOf(
        {
          failed: false,
          instructions: [
            { programAddress: wrapper, accounts: [], data: Uint8Array.of(0) },
            payoutInstruction([[ticket(2), destination(2)]]),
            transfer(PAYOUT_VAULT, destination(2)),
          ],
          tokenAccounts: recorded([2]),
        },
        VAULTS
      )
    ).toEqual({ depositors: [wallet(2)], unknown: 0 });
  });

  test("a transaction that failed paid nothing; one whose instructions the node didn't give can't be told", () => {
    expect(paidOutOf({ ...batch([1, 2]), failed: true }, VAULTS)).toEqual({
      depositors: [],
      unknown: 0,
    });
    expect(
      paidOutOf({ ...batch([1, 2]), instructions: null }, VAULTS)
    ).toBeNull();
  });

  test("a transfer whose data is cut short didn't run as one: nothing is read from it", () => {
    const short = transfer(PAYOUT_VAULT, destination(1));
    expect(
      paidOutOf(
        {
          failed: false,
          instructions: [{ ...short, data: short.data.subarray(0, 8) }],
          tokenAccounts: recorded([1]),
        },
        VAULTS
      )
    ).toEqual({ depositors: [], unknown: 0 });
  });
});

// ---------------------------------------------------------------- a transaction as the node gives it

/** A transaction as `getTransaction` gives it with the "json" encoding: its keys, two of them loaded from a lookup table. */
function rpcTransaction(
  meta: Record<string, unknown> | null,
  more: { innerInstructions?: unknown } = {}
) {
  const accountKeys = [
    PAYER,
    PAYOUT_VAULT,
    destination(1),
    TOKEN_PROGRAM_ADDRESS,
  ];
  const base58 = getBase58Decoder();
  return {
    slot: 410n,
    blockTime: 1_762_810_800n,
    meta:
      meta &&
      ({
        err: null,
        loadedAddresses: {
          writable: [destination(2)],
          readonly: [TOKEN_STATE],
        },
        // A node that kept no inner instructions gives null.
        innerInstructions:
          "innerInstructions" in more
            ? more.innerInstructions
            : [
                {
                  index: 0,
                  instructions: [
                    {
                      programIdIndex: 3,
                      accounts: [1, 2, 5],
                      data: base58.decode(Uint8Array.of(3, ...u64(7n))),
                    },
                    {
                      programIdIndex: 3,
                      accounts: [1, 4, 5],
                      data: base58.decode(Uint8Array.of(3, ...u64(8n))),
                    },
                  ],
                },
              ],
        ...meta,
      } as Record<string, unknown>),
    transaction: {
      message: {
        accountKeys,
        instructions: [
          {
            programIdIndex: 0,
            accounts: [],
            data: base58.decode(Uint8Array.from(PAYOUT_DISCRIMINATOR)),
          },
        ],
      },
    },
  };
}

const balance = (index: number, owner?: string, mint: string = MINT) => ({
  accountIndex: index,
  mint,
  ...(owner === undefined ? {} : { owner }),
  programId: TOKEN_PROGRAM_ADDRESS,
  uiTokenAmount: {
    amount: "1",
    decimals: 6,
    uiAmount: 0.000001,
    uiAmountString: "0.000001",
  },
});

describe("a transaction as the node gives it", () => {
  test("its token accounts by their place among the keys, the loaded ones included, and what ran", () => {
    const read = toPayoutTransaction(
      "payout-1" as Signature,
      rpcTransaction({
        preTokenBalances: [balance(1, TOKEN_STATE)],
        postTokenBalances: [
          balance(1, TOKEN_STATE),
          balance(2, wallet(1)),
          // The 5th key is the first one loaded from the lookup table.
          balance(4, wallet(2)),
        ],
      }) as never
    );
    expect(read.failed).toBe(false);
    expect(read.instructions?.map((one) => one.accounts)).toEqual([
      [],
      [PAYOUT_VAULT, destination(1), TOKEN_STATE],
      [PAYOUT_VAULT, destination(2), TOKEN_STATE],
    ]);
    expect(read.tokenAccounts).toEqual(
      new Map([
        [PAYOUT_VAULT, { mint: MINT, owner: TOKEN_STATE }],
        [destination(1), { mint: MINT, owner: wallet(1) }],
        [destination(2), { mint: MINT, owner: wallet(2) }],
      ])
    );
    expect(paidOutOf(read, VAULTS)).toEqual({
      depositors: [wallet(1), wallet(2)],
      unknown: 0,
    });
  });

  test("an account's record after the transaction has the last word; one before stands where none after names an owner", () => {
    const read = toPayoutTransaction(
      "payout-2" as Signature,
      rpcTransaction({
        // Account 2 was closed in the transaction: only its record before is there.
        preTokenBalances: [balance(2, wallet(1)), balance(4, wallet(9))],
        postTokenBalances: [balance(4, wallet(2)), balance(1)],
      }) as never
    );
    expect(read.tokenAccounts.get(destination(1))).toEqual({
      mint: MINT,
      owner: wallet(1),
    });
    expect(read.tokenAccounts.get(destination(2))).toEqual({
      mint: MINT,
      owner: wallet(2),
    });
    // A record without an owner names none.
    expect(read.tokenAccounts.get(PAYOUT_VAULT)).toEqual({
      mint: MINT,
      owner: null,
    });
  });

  test("a record after the transaction that names no owner doesn't take the place of one before that does", () => {
    const read = toPayoutTransaction(
      "payout-5" as Signature,
      rpcTransaction({
        preTokenBalances: [balance(2, wallet(1))],
        postTokenBalances: [balance(2)],
      }) as never
    );
    expect(read.tokenAccounts.get(destination(1))).toEqual({
      mint: MINT,
      owner: wallet(1),
    });
  });

  test("records that name no account of the transaction, and a node that gives none, leave nothing", () => {
    const read = toPayoutTransaction(
      "payout-3" as Signature,
      rpcTransaction({
        preTokenBalances: [balance(17, wallet(1))],
        postTokenBalances: null,
      }) as never
    );
    expect(read.tokenAccounts.size).toBe(0);
    expect(paidOutOf(read, VAULTS)).toEqual({ depositors: [], unknown: 2 });
  });

  test("an owner given as empty text is no owner", () => {
    const read = toPayoutTransaction(
      "payout-4" as Signature,
      rpcTransaction({
        preTokenBalances: [],
        postTokenBalances: [balance(2, ""), balance(4, wallet(2))],
      }) as never
    );
    expect(read.tokenAccounts.get(destination(1))).toEqual({
      mint: MINT,
      owner: null,
    });
    expect(paidOutOf(read, VAULTS)).toEqual({
      depositors: [wallet(2)],
      unknown: 1,
    });
  });

  test("a transaction that failed, one without its metadata, and one without what other programs called", () => {
    expect(
      toPayoutTransaction(
        "failed" as Signature,
        rpcTransaction({ err: { InstructionError: [0, "Custom"] } }) as never
      ).failed
    ).toBe(true);
    const bare = toPayoutTransaction(
      "bare" as Signature,
      rpcTransaction(null) as never
    );
    expect(bare.instructions).toBeNull();
    expect(paidOutOf(bare, VAULTS)).toBeNull();
    const uncalled = toPayoutTransaction(
      "uncalled" as Signature,
      rpcTransaction({}, { innerInstructions: null }) as never
    );
    expect(uncalled.instructions).toBeNull();
    expect(paidOutOf(uncalled, VAULTS)).toBeNull();
  });
});

// ---------------------------------------------------------------- the requests

type NodeCall = { method: string; params: unknown[] };

/**
 * A node behind `fetch`, where the RPC URL points: it answers the three
 * requests the module makes from what a test gives it, and notes each.
 * Nothing leaves the process.
 */
function fakeNode(answers: {
  account?: { owner: Address; data: Uint8Array } | null;
  signatures?: unknown[];
  transaction?: unknown;
}) {
  const calls: NodeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    const body = JSON.parse(String(init?.body)) as NodeCall & { id: unknown };
    calls.push({ method: body.method, params: body.params });
    let result: unknown;
    if (body.method === "getAccountInfo") {
      const account = answers.account;
      result = {
        context: { slot: 400 },
        value: account
          ? {
              data: [getBase64Decoder().decode(account.data), "base64"],
              executable: false,
              lamports: 2_220_000,
              owner: account.owner,
              rentEpoch: 0,
              space: account.data.length,
            }
          : null,
      };
    } else if (body.method === "getSignaturesForAddress")
      result = answers.signatures ?? [];
    else if (body.method === "getTransaction")
      result = answers.transaction ?? null;
    else throw new Error(`The module asked the node for ${body.method}`);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      }
    );
  }) as typeof fetch;
  return { impl, calls };
}

/** Runs `run` with the global `fetch` answered by `node`. */
async function withNode<T>(
  node: ReturnType<typeof fakeNode>,
  run: () => Promise<T>
): Promise<T> {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(node.impl);
  try {
    return await run();
  } finally {
    fetchSpy.mockRestore();
  }
}

/** A sender that counts what went through it, and sends at once. */
function countingSender() {
  const sent = { count: 0 };
  const send: PacedSender = (request) => {
    sent.count += 1;
    return request(new AbortController().signal);
  };
  return { send, sent };
}

/** A launch record's bytes, as the program writes one for `mint`. */
const recordData = (mint: Address, unpaidTickets: number) =>
  Uint8Array.from(
    getLaunchRecordEncoder().encode({
      mint,
      pool: POOL,
      position: addressOf(2, 9),
      launchedAt: 1_762_810_000n,
      tokensBought: 40_000_000_000n,
      unpaidTickets,
      bump: 255,
      payoutVaultBump: 254,
      positionNftMintBump: 253,
      restartPending: false,
      pulls: 0,
      lastPullAt: 0n,
      amm: 0,
      filledTotal: 0n,
      parkedTokens: 0n,
      reserved: new Uint8Array(34),
    })
  );

describe("the requests", () => {
  test("the launch record's unpaid tickets, at finalized, through the line", async () => {
    const node = fakeNode({
      account: { owner: BENCH_PROGRAM_ADDRESS, data: recordData(MINT, 3) },
    });
    const { send, sent } = countingSender();
    expect(
      await withNode(node, () =>
        createPayoutRpc(SECRET_RPC_URL, send).unpaidTickets(MINT)
      )
    ).toBe(3);
    expect(sent.count).toBe(1);
    // The RPC library leaves "finalized" out: it is what a node reads at
    // when it is told none. Never "confirmed", the library's own default.
    expect(node.calls).toEqual([
      {
        method: "getAccountInfo",
        params: [await findLaunchRecordAddress(MINT), { encoding: "base64" }],
      },
    ]);
  });

  test("no record there, or none of the program's or of this mint's: null", async () => {
    const data = recordData(MINT, 0);
    for (const account of [
      null,
      { owner: addressOf(3, 3), data },
      { owner: BENCH_PROGRAM_ADDRESS, data: data.subarray(0, 190) },
      {
        owner: BENCH_PROGRAM_ADDRESS,
        data: Uint8Array.from([0, ...data.subarray(1)]),
      },
      { owner: BENCH_PROGRAM_ADDRESS, data: recordData(addressOf(1, 8), 0) },
    ]) {
      const node = fakeNode({ account });
      expect(
        await withNode(node, () =>
          createPayoutRpc(SECRET_RPC_URL, countingSender().send).unpaidTickets(
            MINT
          )
        )
      ).toBeNull();
    }
  });

  test("a list of the vault's transactions at finalized, from the newest or before one, with whether each failed", async () => {
    const node = fakeNode({
      signatures: [
        {
          signature: "b",
          slot: 12,
          err: null,
          memo: null,
          blockTime: 1_762_810_900,
          confirmationStatus: "finalized",
        },
        {
          signature: "a",
          slot: 11,
          err: { InstructionError: [0, "Custom"] },
          memo: null,
          blockTime: null,
          confirmationStatus: "finalized",
        },
      ],
    });
    const { send, sent } = countingSender();
    const rpc = createPayoutRpc(SECRET_RPC_URL, send);
    const listed = await withNode(node, async () => [
      await rpc.signatures(PAYOUT_VAULT, null, 1_000),
      await rpc.signatures(PAYOUT_VAULT, "c" as Signature, 7),
    ]);
    expect(listed[0]).toEqual([
      {
        signature: "b" as Signature,
        slot: 12n,
        blockTime: 1_762_810_900n,
        failed: false,
      },
      { signature: "a" as Signature, slot: 11n, blockTime: null, failed: true },
    ]);
    expect(sent.count).toBe(2);
    // At finalized: no commitment named (see above).
    expect(node.calls).toEqual([
      {
        method: "getSignaturesForAddress",
        params: [PAYOUT_VAULT, { limit: 1_000 }],
      },
      {
        method: "getSignaturesForAddress",
        params: [PAYOUT_VAULT, { limit: 7, before: "c" }],
      },
    ]);
  });

  test("a transaction at finalized, in json, of any version Bench sends, with its token accounts' owners", async () => {
    const node = fakeNode({
      transaction: {
        ...rpcTransaction({
          preTokenBalances: [],
          postTokenBalances: [balance(2, wallet(1)), balance(4, wallet(2))],
        }),
        slot: 410,
        blockTime: 1_762_810_800,
        version: 0,
      },
    });
    const { send, sent } = countingSender();
    const read = await withNode(node, () =>
      createPayoutRpc(SECRET_RPC_URL, send).transaction("payout-1" as Signature)
    );
    expect(sent.count).toBe(1);
    // At finalized: no commitment named (see above).
    expect(node.calls).toEqual([
      {
        method: "getTransaction",
        params: [
          "payout-1",
          { maxSupportedTransactionVersion: 1, encoding: "json" },
        ],
      },
    ]);
    expect(read && paidOutOf(read, VAULTS)).toEqual({
      depositors: [wallet(1), wallet(2)],
      unknown: 0,
    });
  });

  test("a transaction the node doesn't serve: null", async () => {
    const node = fakeNode({ transaction: null });
    expect(
      await withNode(node, () =>
        createPayoutRpc(SECRET_RPC_URL, countingSender().send).transaction(
          "unknown" as Signature
        )
      )
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- the reads

/** A transaction's signature, by name. */
const sig = (name: string) => name as Signature;

/** One entry of the payout vault's list: its transaction, or a failure, or one the node doesn't serve. */
type Entry = {
  signature: Signature;
  failed?: boolean;
  transaction?: PayoutTransaction | null;
};

/**
 * The chain as the module asks it: the launch record's count, the vault's
 * list (`entries`, oldest first) and its transactions, with every request
 * noted. A request whose name is gated waits for its gate; one that is set
 * to fail throws an error that names the RPC URL.
 */
function fakeChain(chain: { unpaid: number | null; entries: Entry[] }) {
  const calls: string[] = [];
  const failing = new Set<string>();
  const gates = new Map<string, Promise<void>>();
  /** A failure as an RPC client throws it, with the URL in its text. */
  const failure = () => new Error(`fetch failed: ${SECRET_RPC_URL}`);
  const answered = async (name: string) => {
    calls.push(name);
    const gate = gates.get(name);
    if (gate) await gate;
    if (failing.has(name) || failing.has(name.split(" ")[0])) throw failure();
  };
  const rpc: PayoutRpc = {
    async unpaidTickets(mint) {
      await answered(mint === MINT ? "record" : `record ${mint}`);
      return chain.unpaid;
    },
    async signatures(address, before, limit) {
      await answered(
        `${address === PAYOUT_VAULT ? "list" : `list ${address}`} ${before ?? "newest"}`
      );
      const newestFirst = [...chain.entries].reverse();
      const from = before
        ? newestFirst.findIndex((entry) => entry.signature === before) + 1
        : 0;
      return newestFirst.slice(from, from + limit).map((entry) => ({
        signature: entry.signature,
        slot: 1n,
        blockTime: 1n,
        failed: entry.failed ?? false,
      }));
    },
    async transaction(signature) {
      await answered(`transaction ${signature}`);
      const entry = chain.entries.find((one) => one.signature === signature);
      return entry?.transaction ?? null;
    },
  };
  /** Holds back the request `name` until it is let go. */
  const gate = (name: string) => {
    let open!: () => void;
    gates.set(
      name,
      new Promise<void>((resolve) => {
        open = resolve;
      })
    );
    return () => {
      gates.delete(name);
      open();
    };
  };
  return { rpc, chain, calls, failing, gate };
}

/** A sale with depositors 1 to 5: the launch, then a batch of three and a last batch of two. */
const SETTLED_SALE = (): Entry[] => [
  { signature: sig("launch"), transaction: LAUNCH },
  { signature: sig("payout-1"), transaction: batch([1, 2, 3]) },
  { signature: sig("payout-2"), transaction: batch([4, 5], { last: true }) },
];

/** The token as the route asks for it: its mint and the tickets its sale had. */
const TOKEN = { mint: MINT, depositors: 5 };

/** The answer's wallets in their order, and whether it is settled. */
const told = (answer: { wallets: ReadonlySet<Address>; settled: boolean }) => ({
  wallets: [...answer.wallets],
  settled: answer.settled,
});

/** Lets whatever is under way get as far as it can. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("the depositors of a token", () => {
  test("a launch and its payouts: everyone the vault paid, settled once the record says no ticket is unpaid; the record first, then the list, then each transaction, the oldest first", async () => {
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3), wallet(4), wallet(5)],
      settled: true,
    });
    expect(node.calls).toEqual([
      "record",
      "list newest",
      "transaction launch",
      "transaction payout-1",
      "transaction payout-2",
    ]);
    expect(errors).toEqual([]);
  });

  test("settled, they are kept for good: hours later, and with the clock set back, nothing is read", async () => {
    let clock = START;
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
    const first = told(await payouts.depositors(TOKEN));
    const asked = node.calls.length;
    for (const at of [
      START + 1,
      START + 61_000,
      START + 10 * 3_600_000,
      START - 1,
    ]) {
      clock = at;
      expect(told(await payouts.depositors(TOKEN))).toEqual(first);
    }
    expect(node.calls).toHaveLength(asked);
  });

  test("failed entries on the list are never asked for", async () => {
    const node = fakeChain({
      unpaid: 0,
      entries: [
        { signature: sig("spam-1"), failed: true },
        ...SETTLED_SALE(),
        { signature: sig("refused"), failed: true, transaction: batch([9]) },
      ],
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
    expect(node.calls.filter((call) => call.startsWith("transaction"))).toEqual(
      ["transaction launch", "transaction payout-1", "transaction payout-2"]
    );
  });

  test("while the payouts are under way: those paid so far, nothing settled; read again a minute later at the soonest, and only what is new on the list", async () => {
    let clock = START;
    const entries = SETTLED_SALE().slice(0, 2);
    const node = fakeChain({ unpaid: 2, entries });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3)],
      settled: false,
    });
    // The last batch lands.
    entries.push(SETTLED_SALE()[2]);
    node.chain.unpaid = 0;
    const asked = node.calls.length;
    clock = START + PAYOUTS_REFRESH_MS - 1;
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(false);
    expect(node.calls).toHaveLength(asked);

    clock = START + PAYOUTS_REFRESH_MS;
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3), wallet(4), wallet(5)],
      settled: true,
    });
    expect(node.calls.slice(asked)).toEqual([
      "record",
      "list newest",
      "transaction payout-2",
    ]);
  });

  test("a payout the record already counts while it isn't on the list yet: nothing is settled", async () => {
    // The record says every ticket is paid, but the list (the node's index)
    // doesn't have the last batch: only three of the five are found.
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE().slice(0, 2) });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3)],
      settled: false,
    });
  });

  test("a destination whose owner can't be read: the others are depositors, nothing is settled, and nothing better can be read later", async () => {
    let clock = START;
    const unknown = batch([4, 5], { last: true });
    const node = fakeChain({
      unpaid: 0,
      entries: [
        ...SETTLED_SALE().slice(0, 2),
        {
          signature: sig("payout-2"),
          transaction: { ...unknown, tokenAccounts: recorded([4]) },
        },
      ],
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3), wallet(4)],
      settled: false,
    });
    const asked = node.calls.length;
    clock = START + 10 * PAYOUTS_REFRESH_MS;
    expect(told(await payouts.depositors(TOKEN)).wallets).toHaveLength(4);
    expect(node.calls).toHaveLength(asked);
  });

  test("fewer payouts than the sale had tickets: what was found is told, nothing is settled", async () => {
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    // A sixth ticket was paid nothing (its share came to 0): no transfer names it.
    expect(
      told(await payouts.depositors({ mint: MINT, depositors: 6 }))
    ).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3), wallet(4), wallet(5)],
      settled: false,
    });
  });

  test("a destination whose owner can't be read is never settled, even where the tickets counted are as many as the owners told", async () => {
    const unknown = batch([4, 5], { last: true });
    const node = fakeChain({
      unpaid: 0,
      entries: [
        ...SETTLED_SALE().slice(0, 2),
        {
          signature: sig("payout-2"),
          transaction: { ...unknown, tokenAccounts: recorded([4]) },
        },
      ],
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    // A count that lags behind what was paid can't make an unknown known.
    expect(
      told(await payouts.depositors({ mint: MINT, depositors: 4 }))
    ).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3), wallet(4)],
      settled: false,
    });
  });

  test("a transaction the node doesn't serve, or serves without what ran: not settled, asked for again a minute later, and the others aren't", async () => {
    for (const missing of [null, { ...batch([1, 2, 3]), instructions: null }]) {
      let clock = START;
      const entries = SETTLED_SALE();
      entries[1] = { signature: sig("payout-1"), transaction: missing };
      const node = fakeChain({ unpaid: 0, entries });
      const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
      expect(told(await payouts.depositors(TOKEN))).toEqual({
        wallets: [wallet(4), wallet(5)],
        settled: false,
      });
      entries[1] = SETTLED_SALE()[1];
      const asked = node.calls.length;
      clock = START + PAYOUTS_REFRESH_MS;
      expect(told(await payouts.depositors(TOKEN))).toEqual({
        wallets: [wallet(4), wallet(5), wallet(1), wallet(2), wallet(3)],
        settled: true,
      });
      expect(node.calls.slice(asked)).toEqual([
        "record",
        "list newest",
        "transaction payout-1",
      ]);
    }
  });

  test("no launch record at finalized yet: whatever was paid, nothing settled, read again later", async () => {
    let clock = START;
    const node = fakeChain({
      unpaid: null,
      entries: SETTLED_SALE().slice(0, 1),
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [],
      settled: false,
    });
    node.chain.unpaid = 0;
    node.chain.entries.push(...SETTLED_SALE().slice(1));
    clock = START + PAYOUTS_REFRESH_MS;
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
  });

  test("a list longer than a read looks at: two requests for it, and never settled, nor read again", async () => {
    let clock = START;
    // The payouts are the oldest; 2,000 transactions that pay nobody came after them.
    const spam: Entry[] = Array.from(
      { length: PAYOUTS_MOST_LISTED },
      (_, n) => ({
        signature: sig(`spam-${n}`),
        failed: n % 2 === 0,
        transaction: {
          failed: false,
          instructions: [],
          tokenAccounts: new Map(),
        },
      })
    );
    const node = fakeChain({
      unpaid: 0,
      entries: [...SETTLED_SALE(), ...spam],
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [],
      settled: false,
    });
    expect(node.calls.filter((call) => call.startsWith("list"))).toEqual([
      "list newest",
      `list spam-${PAYOUTS_MOST_LISTED - PAYOUTS_LIST_PAGE}`,
    ]);
    // Only the half that landed was asked for, and never the payouts behind them.
    expect(
      node.calls.filter((call) => call.startsWith("transaction"))
    ).toHaveLength(PAYOUTS_MOST_LISTED / 2);
    const asked = node.calls.length;
    clock = START + 10 * PAYOUTS_REFRESH_MS;
    await payouts.depositors(TOKEN);
    expect(node.calls).toHaveLength(asked);
  });

  test("a list longer than a read looks at is never settled, even with every payout among what it looked at", async () => {
    // 2,000 entries older than the launch: whatever lies there isn't looked at.
    const older: Entry[] = Array.from(
      { length: PAYOUTS_MOST_LISTED },
      (_, n) => ({ signature: sig(`older-${n}`), failed: true })
    );
    const node = fakeChain({
      unpaid: 0,
      entries: [...older, ...SETTLED_SALE()],
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3), wallet(4), wallet(5)],
      settled: false,
    });
    expect(node.calls.filter((call) => call.startsWith("list"))).toHaveLength(
      2
    );
  });

  test("a list of exactly one page is read whole: the next page is asked for and is empty", async () => {
    const spam: Entry[] = Array.from(
      { length: PAYOUTS_LIST_PAGE - 3 },
      (_, n) => ({
        signature: sig(`spam-${n}`),
        failed: true,
      })
    );
    const node = fakeChain({
      unpaid: 0,
      entries: [...SETTLED_SALE(), ...spam],
    });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
    expect(node.calls.filter((call) => call.startsWith("list"))).toEqual([
      "list newest",
      "list launch",
    ]);
  });

  test("a read that fails: one fixed line, without the error's text; what it had read is told; tried again a minute later, not before", async () => {
    for (const step of ["record", "list", "transaction"]) {
      errors = [];
      let clock = START;
      const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
      node.failing.add(step === "transaction" ? "transaction payout-2" : step);
      const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
      const answer = told(await payouts.depositors(TOKEN));
      expect(answer.settled).toBe(false);
      expect(answer.wallets).toEqual(
        step === "transaction" ? [wallet(1), wallet(2), wallet(3)] : []
      );
      expect(errors).toEqual(["[my-token] payouts: unreadable"]);

      node.failing.clear();
      const asked = node.calls.length;
      clock = START + PAYOUTS_REFRESH_MS - 1;
      await payouts.depositors(TOKEN);
      expect(node.calls).toHaveLength(asked);
      clock = START + PAYOUTS_REFRESH_MS;
      expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
      expect(errors).toHaveLength(1);
    }
  });

  test("a request that throws before it returns a promise fails the read like any other", async () => {
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const payouts = createSalePayouts({
      rpc: {
        ...node.rpc,
        unpaidTickets: () => {
          throw new Error(`invalid URL ${SECRET_RPC_URL}`);
        },
      },
      now: () => START,
    });
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [],
      settled: false,
    });
    expect(errors).toEqual(["[my-token] payouts: unreadable"]);
  });

  test("a clock that was set back reads again", async () => {
    let clock = START;
    const node = fakeChain({ unpaid: 2, entries: SETTLED_SALE().slice(0, 2) });
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => clock });
    await payouts.depositors(TOKEN);
    const asked = node.calls.length;
    clock = START - 1;
    await payouts.depositors(TOKEN);
    expect(node.calls.slice(asked)).toEqual(["record", "list newest"]);
  });

  test("a clock set back while a read is under way starts no second one beside it", async () => {
    let clock = START;
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const letGo = node.gate("record");
    const payouts = createSalePayouts({
      rpc: node.rpc,
      now: () => clock,
      waitMs: 20,
    });
    // Answered from what is kept once the wait is over; the read goes on.
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(false);
    clock = START - 5_000;
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(false);
    letGo();
    await settle();
    expect(node.calls.filter((call) => call === "record")).toHaveLength(1);
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
  });

  test("one read at a time per token: whoever asks meanwhile waits for it and gets what it found", async () => {
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const letGo = node.gate("transaction payout-1");
    const payouts = createSalePayouts({ rpc: node.rpc, now: () => START });
    const answers = Promise.all([
      payouts.depositors(TOKEN),
      payouts.depositors(TOKEN),
      payouts.depositors(TOKEN),
    ]);
    await settle();
    letGo();
    for (const answer of await answers)
      expect(told(answer)).toEqual({
        wallets: [wallet(1), wallet(2), wallet(3), wallet(4), wallet(5)],
        settled: true,
      });
    expect(node.calls.filter((call) => call === "record")).toHaveLength(1);
  });

  test("an answer waits for a read 3 seconds at the most: past that it says what is kept, and the read goes on for the next answer", async () => {
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const letGo = node.gate("transaction payout-2");
    const payouts = createSalePayouts({
      rpc: node.rpc,
      now: () => START,
      waitMs: 30,
    });
    const before = Date.now();
    expect(told(await payouts.depositors(TOKEN))).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3)],
      settled: false,
    });
    expect(Date.now() - before).toBeLessThan(1_000);
    letGo();
    await settle();
    // No new read: the one under way finished, and it is a second old at the most.
    const asked = node.calls.length;
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
    expect(node.calls).toHaveLength(asked);
  });

  test("a read that runs past its time asks for nothing more and has failed; the next goes on from what it had read", async () => {
    let clock = START;
    const node = fakeChain({ unpaid: 0, entries: SETTLED_SALE() });
    const letGo = node.gate("transaction payout-1");
    const payouts = createSalePayouts({
      rpc: node.rpc,
      now: () => clock,
      readTimeoutMs: 20,
      waitMs: 1_000,
    });
    const answer = payouts.depositors(TOKEN);
    await new Promise((resolve) => setTimeout(resolve, 40));
    // The request with the node ends late; nothing is asked after it.
    letGo();
    expect(told(await answer)).toEqual({
      wallets: [wallet(1), wallet(2), wallet(3)],
      settled: false,
    });
    expect(node.calls).toEqual([
      "record",
      "list newest",
      "transaction launch",
      "transaction payout-1",
    ]);
    expect(errors).toEqual(["[my-token] payouts: unreadable"]);

    clock = START + PAYOUTS_REFRESH_MS;
    expect(told(await payouts.depositors(TOKEN)).settled).toBe(true);
    expect(node.calls.slice(4)).toEqual([
      "record",
      "list newest",
      "transaction payout-2",
    ]);
  });

  test("tokens are kept apart, and 100 at the most: the one asked for least recently goes, and is read anew", async () => {
    const mint = (n: number) => addressOf(1, 100 + n);
    let reads = 0;
    const payouts = createSalePayouts({
      rpc: {
        async unpaidTickets() {
          reads += 1;
          return 0;
        },
        async signatures() {
          return [];
        },
        async transaction() {
          return null;
        },
      },
      now: () => START,
    });
    for (let n = 0; n <= PAYOUTS_TOKENS_KEPT; n++)
      expect(
        told(await payouts.depositors({ mint: mint(n), depositors: 0 }))
      ).toEqual({ wallets: [], settled: true });
    expect(reads).toBe(PAYOUTS_TOKENS_KEPT + 1);
    // The second is kept: no read. Asked for now, it goes last of all.
    await payouts.depositors({ mint: mint(1), depositors: 0 });
    expect(reads).toBe(PAYOUTS_TOKENS_KEPT + 1);
    // The first went when the 101st came: read anew. Kept again, it puts
    // out the one asked for least recently: the third, not the second.
    await payouts.depositors({ mint: mint(0), depositors: 0 });
    expect(reads).toBe(PAYOUTS_TOKENS_KEPT + 2);
    await payouts.depositors({ mint: mint(1), depositors: 0 });
    expect(reads).toBe(PAYOUTS_TOKENS_KEPT + 2);
    await payouts.depositors({ mint: mint(2), depositors: 0 });
    expect(reads).toBe(PAYOUTS_TOKENS_KEPT + 3);
  });

  test("one token's list is its own payout vault's", async () => {
    const other = addressOf(1, 8);
    const { payoutVault } = await payoutVaultsOf(other);
    const listed: Address[] = [];
    const payouts = createSalePayouts({
      rpc: {
        async unpaidTickets() {
          return 0;
        },
        async signatures(address) {
          listed.push(address);
          return [];
        },
        async transaction() {
          return null;
        },
      },
      now: () => START,
    });
    await payouts.depositors({ mint: other, depositors: 0 });
    await payouts.depositors(TOKEN);
    expect(listed).toEqual([payoutVault, PAYOUT_VAULT]);
  });
});
