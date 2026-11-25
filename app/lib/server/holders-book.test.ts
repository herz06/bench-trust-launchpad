import { SECRET_RPC_URL } from "./test-env";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import {
  address,
  getAddressEncoder,
  getBase58Encoder,
  getProgramDerivedAddress,
  none,
  some,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AccountState,
  getMintEncoder,
  getTokenEncoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import idl from "../../../anchor/idls/cp_amm.json";
import dlmmIdl from "../../../anchor/idls/dlmm_pro.json";
import dlmmRecord from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { findTokenVaultPda } from "../../generated/bench";
import {
  findDlmmLaunchAddresses,
  findDlmmTokenAccounts,
} from "../dlmm/bench-addresses";
import { tickArrayIndexOf } from "../dlmm/ticks";
import {
  findLaunchAddresses,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import {
  createHoldersBook,
  createHoldersRpc,
  findOwnTokenAccounts,
  holdersOf,
  HOLDERS_KEPT,
  HOLDERS_MIN_INTERVAL_MS,
  HOLDERS_READ_TIMEOUT_MS,
  HOLDERS_STALE_MS,
  HOLDERS_TOKENS_KEPT,
  type HoldersRead,
  type TokenAccountOfMint,
} from "./holders-book";
import { addressOf } from "./test-market";

/** What the book wrote to the error log. */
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
        throw new Error(`The book wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is the one fixed line, and none names the RPC.
  for (const line of errors) expect(line).toBe("[holders] unreadable");
});

/** Where the tests' clock starts: a whole second, in milliseconds. */
const START = 1_762_810_830_000;
/** A live token: its mint and its pool. */
const MINT = addressOf(1, 7);
const POOL = addressOf(2, 7);
const TOKEN = { mint: MINT, pool: POOL };
/** The nth wallet. */
const wallet = (n: number) => addressOf(6, n);
/** The nth token account of a mint: `owner`'s, holding `amount`. */
const account = (
  n: number,
  owner: Address,
  amount: bigint
): TokenAccountOfMint => ({ address: addressOf(7, n), owner, amount });

/** A read that a test finishes by hand. */
function held<T>() {
  let finish!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

/** Lets whatever is under way get as far as it can. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("the limits", () => {
  test("a token's holders every 15 seconds at most, a failed read's for 10 minutes, 10 seconds for a read, 10,000 holders of 500 tokens", () => {
    expect(HOLDERS_MIN_INTERVAL_MS).toBe(15_000);
    expect(HOLDERS_STALE_MS).toBe(600_000);
    expect(HOLDERS_READ_TIMEOUT_MS).toBe(10_000);
    expect(HOLDERS_KEPT).toBe(10_000);
    expect(HOLDERS_TOKENS_KEPT).toBe(500);
  });
});

// ---------------------------------------------------------------- holders from token accounts

describe("holders from token accounts", () => {
  test("a wallet's amount is the sum over its token accounts; the largest wallet first", () => {
    expect(
      holdersOf(
        [
          account(1, wallet(1), 5n),
          account(2, wallet(2), 40n),
          account(3, wallet(1), 30n),
          account(4, wallet(3), 20n),
          account(5, wallet(1), 7n),
        ],
        new Set()
      )
    ).toEqual({
      holders: [
        { wallet: wallet(1), amount: 42n },
        { wallet: wallet(2), amount: 40n },
        { wallet: wallet(3), amount: 20n },
      ],
      count: 3,
      cut: false,
    });
  });

  test("a wallet that holds nothing is no holder", () => {
    expect(
      holdersOf(
        [
          // An emptied account, two of one wallet, and one beside what its wallet holds.
          account(1, wallet(1), 0n),
          account(2, wallet(2), 0n),
          account(3, wallet(2), 0n),
          account(4, wallet(3), 0n),
          account(5, wallet(3), 9n),
        ],
        new Set()
      )
    ).toEqual({
      holders: [{ wallet: wallet(3), amount: 9n }],
      count: 1,
      cut: false,
    });
  });

  test("the token's own accounts are left out, each by its own address", () => {
    const machinery = wallet(90);
    const vault = account(1, machinery, 20_000_000_000_000n);
    const payouts = account(2, wallet(91), 796_036_174_716n);
    expect(
      holdersOf(
        [
          vault,
          payouts,
          account(3, wallet(1), 10n),
          // Not the token's own, though its owner is the vault's: tokens
          // somebody sent to another account of that owner.
          account(4, machinery, 3n),
        ],
        new Set([vault.address, payouts.address])
      )
    ).toEqual({
      holders: [
        { wallet: wallet(1), amount: 10n },
        { wallet: machinery, amount: 3n },
      ],
      count: 2,
      cut: false,
    });
    // Named by nobody, they are holders like any other.
    expect(holdersOf([vault, payouts], new Set()).count).toBe(2);
    // An address of a wallet is no address of an account.
    expect(
      holdersOf([account(3, wallet(1), 10n)], new Set([wallet(1)])).count
    ).toBe(1);
  });

  test("wallets that hold the same come in the order of their addresses, as text", () => {
    // Five addresses whose text begins with 1, 9, S, T and c: digits sort
    // before capitals, and capitals before small letters.
    const one = address("11111111111111111111111111111111");
    const nine = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
    const capitalS = address("So11111111111111111111111111111111111111112");
    const capitalT = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const smallC = address("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
    const found = holdersOf(
      [
        account(1, capitalT, 7n),
        account(2, smallC, 7n),
        account(3, one, 7n),
        account(4, wallet(1), 8n),
        account(5, capitalS, 7n),
        account(6, nine, 7n),
        account(7, wallet(2), 6n),
      ],
      new Set()
    );
    expect(found.holders.map((holder) => holder.wallet)).toEqual([
      wallet(1),
      one,
      nine,
      capitalS,
      capitalT,
      smallC,
      wallet(2),
    ]);
  });

  test("amounts are whole numbers, beyond what a double tells apart", () => {
    const most = 18_446_744_073_709_551_615n;
    // 2^53 + 1 and 2^53: as doubles they are the same number. The wallet
    // with one more comes first, though its address sorts after the other's.
    const [first, second] = [wallet(1), wallet(2)].sort().reverse();
    expect(
      holdersOf(
        [
          account(1, second, 9_007_199_254_740_992n),
          account(2, first, 9_007_199_254_740_993n),
          // Two accounts of the largest amount an account holds.
          account(3, wallet(3), most),
          account(4, wallet(3), most),
        ],
        new Set()
      ).holders
    ).toEqual([
      { wallet: wallet(3), amount: 36_893_488_147_419_103_230n },
      { wallet: first, amount: 9_007_199_254_740_993n },
      { wallet: second, amount: 9_007_199_254_740_992n },
    ]);
  });

  test("at most 10,000 holders are kept, the largest, with the true count", () => {
    const wallets = (count: number) =>
      Array.from({ length: count }, (_, n) =>
        account(n, wallet(n), BigInt(n + 1))
      );
    const cut = holdersOf(wallets(10_001), new Set());
    expect(cut.count).toBe(10_001);
    expect(cut.cut).toBe(true);
    expect(cut.holders).toHaveLength(10_000);
    expect(cut.holders[0]).toEqual({ wallet: wallet(10_000), amount: 10_001n });
    // The one left out is the smallest.
    expect(cut.holders[9_999]).toEqual({ wallet: wallet(1), amount: 2n });

    // Exactly 10,000 holders are all there. What is no holder isn't counted.
    const whole = holdersOf(
      [
        ...wallets(10_000),
        account(10_001, wallet(10_001), 0n),
        account(10_002, wallet(10_002), 5n),
      ],
      new Set([addressOf(7, 10_002)])
    );
    expect(whole.count).toBe(10_000);
    expect(whole.cut).toBe(false);
    expect(whole.holders).toHaveLength(10_000);
    expect(whole.holders[9_999]).toEqual({ wallet: wallet(0), amount: 1n });
  });

  test("no accounts, no holders; and the accounts given stay as they were", () => {
    expect(holdersOf([], new Set())).toEqual({
      holders: [],
      count: 0,
      cut: false,
    });
    const accounts = Object.freeze(
      [account(1, wallet(1), 1n), account(2, wallet(2), 2n)].map((one) =>
        Object.freeze(one)
      )
    );
    expect(holdersOf(accounts, new Set()).count).toBe(2);
    expect(accounts.map((one) => one.amount)).toEqual([1n, 2n]);
  });
});

// ---------------------------------------------------------------- the token's own accounts

type IdlSeed =
  | { kind: "const"; value: number[] }
  | { kind: "account" | "arg"; path: string };
type IdlInstruction = {
  name: string;
  accounts: { name: string; pda?: { seeds: IdlSeed[] } }[];
  args: { name: string; type: unknown }[];
};
const dammInstruction = (name: string) => {
  const found = (idl.instructions as unknown as IdlInstruction[]).find(
    (instruction) => instruction.name === name
  );
  if (!found) throw new Error(`the IDL has no instruction ${name}`);
  return found;
};

/**
 * The address DAMM v2's IDL (anchor/idls/cp_amm.json, which the program's CPI
 * types are generated from) gives an instruction's account: the IDL's seeds,
 * with `named` for the accounts and the arguments they name.
 */
async function dammAddress(
  instruction: string,
  account: string,
  named: Record<string, ReadonlyUint8Array>
): Promise<Address> {
  const seeds = dammInstruction(instruction).accounts.find(
    (one) => one.name === account
  )?.pda?.seeds;
  if (!seeds) throw new Error(`the IDL seeds no ${account}`);
  const [found] = await getProgramDerivedAddress({
    programAddress: address(idl.address),
    seeds: seeds.map((seed) => {
      if (seed.kind === "const") return Uint8Array.from(seed.value);
      if (!named[seed.path]) throw new Error(`no ${seed.path} was given`);
      return named[seed.path];
    }),
  });
  return found;
}

describe("the token's own accounts", () => {
  /** TT 10 on devnet, its pool, and Bench's devnet DAMM v2 config. */
  const TT10 = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
  const TT10_POOL = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");
  const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");

  test("Bench's token vault and payout vault, and the pool's token vault and two reward vaults", async () => {
    expect(await findOwnTokenAccounts({ mint: TT10, pool: TT10_POOL })).toEqual(
      [
        // The program's client derives the token vault.
        (await findTokenVaultPda({ mint: TT10 }))[0],
        // The payout vault, derived independently (web3.js v1) for the
        // devnet program ID, and the pool's token vault as Meteora's SDK
        // derives it (launch-addresses.test.ts).
        address("3VSpPQdfwvN7327XVGqaS7BweLSMGrgYzvA4MBDEiKgP"),
        address("9T9AXKBb4T929tp2SyKrr59r7rMmGih8jzx5saTGiq7M"),
        // The reward vaults, from the IDL's seeds alone (below): no pool of
        // Bench's has one to hold them against.
        address("8uEMKN1Lkp5cFT587npH3nAatQ8Xmupt3nC9t1fdYRbp"),
        address("9treeLCTWNNSsGSVZSUMttmj1J4AR5NZwd8e6Rqm1rJC"),
        // DLMM Pro's reserve of the token in a pool at this address, from
        // the seeds of DLMM Pro's interface file (below). TT 10's pool is on
        // DAMM v2, so DLMM Pro has no account there: naming it leaves out
        // nothing anyone holds.
        address("2w8uDYmfk7mNDXktb1KYvZCAcqKMe3gooarVtKdPymW5"),
      ]
    );
  });

  test("Bench's two and the pool's token vault are the addresses the launch and the pull name, for any mint", async () => {
    for (const mint of [TT10, addressOf(1, 31), addressOf(1, 4_000)]) {
      const launch = await findLaunchAddresses({ mint, dammConfig: CONFIG });
      const own = await findOwnTokenAccounts({ mint, pool: launch.pool });
      expect(own.slice(0, 3)).toEqual([
        launch.tokenVault,
        launch.payoutVault,
        launch.dammTokenAVault,
      ]);
      // Six accounts, and none of them the pool's wrapped-SOL vault.
      expect(new Set([...own, launch.dammTokenBVault]).size).toBe(7);
      const pull = await findPullAccounts({
        owner: wallet(1),
        mint,
        pool: launch.pool,
      });
      expect([own[0], own[2]]).toEqual([pull.tokenVault, pull.dammTokenAVault]);
    }
  });

  test("Bench's two and DLMM Pro's reserve are the addresses DLMM Pro's launch and pull name, for any mint", async () => {
    // The template of the record's launches: the floor's and the top's
    // tick arrays follow from it.
    const { floorTick, topTick, tickSpacing } = dlmmRecord.template;
    for (const mint of [TT10, addressOf(1, 31), addressOf(1, 4_000)]) {
      const launch = await findDlmmLaunchAddresses({
        mint,
        owner: wallet(1),
        floorArrayIndex: tickArrayIndexOf(floorTick, tickSpacing),
        topArrayIndex: tickArrayIndexOf(topTick, tickSpacing),
      });
      const own = await findOwnTokenAccounts({ mint, pool: launch.pool });
      // Bench's two first, DLMM Pro's reserve of the token last.
      expect([own[0], own[1], own[5]]).toEqual([
        launch.tokenVault,
        launch.payoutVault,
        launch.reserveX,
      ]);
      // Six accounts, and none of them the pool's wrapped-SOL reserve.
      expect(new Set([...own, launch.reserveY]).size).toBe(7);
      const pull = await findDlmmTokenAccounts({ owner: wallet(1), mint });
      expect(own[0]).toBe(pull.tokenVault);
    }
  });

  test("the pool's vaults have the seeds DAMM v2's own IDL gives them", async () => {
    const key = getAddressEncoder();
    const own = await findOwnTokenAccounts({ mint: TT10, pool: TT10_POOL });
    const pool = key.encode(TT10_POOL);
    // The vault of the pool's token A, whichever instruction made the pool.
    for (const instruction of [
      "initialize_pool",
      "initialize_pool_with_dynamic_config",
      "initialize_customizable_pool",
    ])
      expect(
        await dammAddress(instruction, "token_a_vault", {
          token_a_mint: key.encode(TT10),
          pool,
        })
      ).toBe(own[2]);
    // A reward vault is seeded by the pool and the reward's index, one
    // byte; a pool keeps two rewards, so there are no others.
    expect(
      dammInstruction("initialize_reward").args.find(
        (arg) => arg.name === "reward_index"
      )?.type
    ).toBe("u8");
    for (const index of [0, 1])
      expect(
        await dammAddress("initialize_reward", "reward_vault", {
          pool,
          reward_index: Uint8Array.of(index),
        })
      ).toBe(own[3 + index]);
    const rewards = (
      idl.types as unknown as {
        name: string;
        type: { fields?: { name: string; type: unknown }[] };
      }[]
    )
      .find((type) => type.name === "Pool")
      ?.type.fields?.find((field) => field.name === "reward_infos")?.type;
    expect(rewards).toEqual({
      array: [{ defined: { name: "RewardInfo" } }, 2],
    });
    expect(own).toHaveLength(6);
  });

  test("the pool's vaults follow the pool it is given; Bench's two follow the mint alone", async () => {
    const here = await findOwnTokenAccounts({ mint: TT10, pool: TT10_POOL });
    const there = await findOwnTokenAccounts({ mint: TT10, pool: POOL });
    expect(there.slice(0, 2)).toEqual(here.slice(0, 2));
    for (const index of [2, 3, 4, 5])
      expect(there[index]).not.toBe(here[index]);
    // Another token in the same pool, which no token of Bench's is: its
    // own three differ, and so does DLMM Pro's reserve, which is of the
    // mint too; the reward vaults are the pool's alone.
    const other = await findOwnTokenAccounts({ mint: MINT, pool: TT10_POOL });
    for (const index of [0, 1, 2, 5])
      expect(other[index]).not.toBe(here[index]);
    expect(other.slice(3, 5)).toEqual(here.slice(3, 5));
  });

  test("on DLMM Pro, the pool's reserve of the token: every recorded pool's own, by the seeds of DLMM Pro's interface file", async () => {
    const key = getAddressEncoder();
    // Bench's pools are created as their pairs' launch pools.
    const seeds = (dlmmIdl.instructions as unknown as IdlInstruction[])
      .find(({ name }) => name === "initialize_launch_pool")
      ?.accounts.find(({ name }) => name === "reserve_x")?.pda?.seeds;
    if (!seeds) throw new Error("the interface file seeds no reserve_x");
    expect(
      seeds.map((seed) =>
        seed.kind === "const"
          ? new TextDecoder().decode(Uint8Array.from(seed.value))
          : seed.path
      )
    ).toEqual(["reserve", "token_x_mint", "pool"]);
    for (const token of dlmmRecord.tokens) {
      const mint = address(token.mint);
      const pool = address(token.pool);
      const named: Record<string, ReadonlyUint8Array> = {
        token_x_mint: key.encode(mint),
        pool: key.encode(pool),
      };
      const [fromIdl] = await getProgramDerivedAddress({
        programAddress: address(dlmmIdl.address),
        seeds: seeds.map((seed) =>
          seed.kind === "const" ? Uint8Array.from(seed.value) : named[seed.path]
        ),
      });
      const own = await findOwnTokenAccounts({ mint, pool });
      // The reserve the real program's pool has, as the record wrote it
      // down, last of the six.
      expect([token.name, own[5], fromIdl]).toEqual([
        token.name,
        address(token.reserveX),
        address(token.reserveX),
      ]);
      expect(own).toHaveLength(6);
      // The pool's wrapped-SOL reserve holds no token of the mint anyway.
      expect(own).not.toContain(address(token.reserveY));
    }
    // So the tokens nobody has bought, in the reserve, are nobody's holding.
    const life = dlmmRecord.tokens.find(({ name }) => name === "life")!;
    const own = await findOwnTokenAccounts({
      mint: address(life.mint),
      pool: address(life.pool),
    });
    expect(
      holdersOf(
        [
          {
            address: address(life.reserveX),
            owner: wallet(90),
            amount: 20_000_000_000_000n,
          },
          account(1, wallet(1), 5n),
        ],
        new Set(own)
      )
    ).toEqual({
      holders: [{ wallet: wallet(1), amount: 5n }],
      count: 1,
      cut: false,
    });
  });
});

// ---------------------------------------------------------------- the request

type NodeAccount = { address: Address; owner: Address; data: Uint8Array };
type NodeFilter =
  | { dataSize: number }
  | { memcmp: { offset: number; bytes: string; encoding?: string } };
type NodeCall = {
  url: string;
  httpMethod: string | undefined;
  body: {
    jsonrpc: string;
    id: unknown;
    method: string;
    params: [
      Address,
      {
        encoding?: string;
        commitment?: string;
        dataSlice?: { offset: number; length: number };
        filters?: NodeFilter[];
      },
    ];
  };
};

/**
 * A node behind `fetch`, where the RPC URL points: it answers
 * `getProgramAccounts` from `accounts` the way a node does, applying the
 * request's filters to each account's whole data and cutting what it returns
 * to the request's data slice. Nothing leaves the process. So a wrong filter
 * shows as a wrong list, and a wrong slice as wrong owners and amounts.
 */
function fakeNode(accounts: NodeAccount[]) {
  const calls: NodeCall[] = [];
  const state = {
    /** The node can't be reached. */
    down: false,
    /** The node answers with this HTTP status. */
    status: 200,
    /** The node refuses the call. */
    refuses: false,
    /** The node returns every account whole, whatever part was asked for. */
    ignoresSlice: false,
    /** What the node gives as its result in place of the accounts found. */
    result: undefined as unknown,
  };
  const matches = (filter: NodeFilter, data: Uint8Array) => {
    if ("dataSize" in filter) return data.length === filter.dataSize;
    const { offset, bytes } = filter.memcmp;
    const wanted = getBase58Encoder().encode(bytes);
    return (
      offset + wanted.length <= data.length &&
      wanted.every((byte, i) => data[offset + i] === byte)
    );
  };
  const found = ([program, config]: NodeCall["body"]["params"]) => {
    const slice = state.ignoresSlice ? undefined : config.dataSlice;
    return accounts
      .filter(
        (one) =>
          one.owner === program &&
          (config.filters ?? []).every((filter) => matches(filter, one.data))
      )
      .map((one) => ({
        pubkey: one.address,
        account: {
          data: [
            Buffer.from(
              slice
                ? one.data.subarray(slice.offset, slice.offset + slice.length)
                : one.data
            ).toString("base64"),
            "base64",
          ],
          executable: false,
          lamports: 2_039_280,
          owner: one.owner,
          rentEpoch: 0,
          space: one.data.length,
        },
      }));
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as NodeCall["body"];
    calls.push({ url, httpMethod: init?.method, body });
    if (url !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    if (state.down) throw new TypeError(`fetch failed: ${SECRET_RPC_URL}`);
    if (body.method !== "getProgramAccounts")
      throw new Error(`The book asked the node for ${body.method}`);
    if (state.status !== 200)
      return new Response(`No answer from ${SECRET_RPC_URL}`, {
        status: state.status,
        statusText: `Refused at ${SECRET_RPC_URL}`,
        headers: { "x-served-by": SECRET_RPC_URL },
      });
    return new Response(
      JSON.stringify(
        state.refuses
          ? {
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32005,
                message: `Too many requests to ${SECRET_RPC_URL}`,
              },
            }
          : {
              jsonrpc: "2.0",
              id: body.id,
              result:
                state.result === undefined ? found(body.params) : state.result,
            }
      ),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
  return { impl, calls, state };
}

/** A token account's 165 bytes, as the SPL Token program writes them. */
function tokenAccountData(fields: {
  mint: Address;
  owner: Address;
  amount: bigint;
  delegate?: Address;
  delegatedAmount?: bigint;
  closeAuthority?: Address;
}): Uint8Array {
  return Uint8Array.from(
    getTokenEncoder().encode({
      mint: fields.mint,
      owner: fields.owner,
      amount: fields.amount,
      delegate: fields.delegate ? some(fields.delegate) : none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: fields.delegatedAmount ?? 0n,
      closeAuthority: fields.closeAuthority
        ? some(fields.closeAuthority)
        : none(),
    })
  );
}

/** The nth account on the node: a token account of the SPL Token program unless `owner` says otherwise. */
const onNode = (
  n: number,
  data: Uint8Array,
  owner: Address = TOKEN_PROGRAM_ADDRESS
): NodeAccount => ({ address: addressOf(7, n), owner, data });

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

/** Everything of `error` that a log or an answer could show. */
function shown(error: unknown): string {
  const parts = [String(error), Bun.inspect(error)];
  if (error instanceof Error)
    parts.push(
      error.message,
      error.stack ?? "",
      Bun.inspect(error.cause),
      JSON.stringify(Object.getOwnPropertyNames(error)),
      JSON.stringify(error, Object.getOwnPropertyNames(error))
    );
  return parts.join("\n");
}

describe("the request for a mint's token accounts", () => {
  const OTHER_MINT = addressOf(1, 8);
  const most = 18_446_744_073_709_551_615n;

  /** What a node holds around one mint: its token accounts, and what must not be taken for one. */
  const accounts = () => [
    onNode(1, tokenAccountData({ mint: MINT, owner: wallet(1), amount: 5n })),
    // Every field after the amount is set: none of them is the owner or the amount.
    onNode(
      2,
      tokenAccountData({
        mint: MINT,
        owner: wallet(2),
        amount: most,
        delegate: wallet(80),
        delegatedAmount: 777n,
        closeAuthority: wallet(81),
      })
    ),
    onNode(3, tokenAccountData({ mint: MINT, owner: wallet(1), amount: 0n })),
    // Another mint's token account, and one of another mint that the mint's
    // own address owns: its bytes at 32 are the mint's.
    onNode(
      4,
      tokenAccountData({ mint: OTHER_MINT, owner: wallet(3), amount: 1n })
    ),
    onNode(5, tokenAccountData({ mint: OTHER_MINT, owner: MINT, amount: 2n })),
    // The mint's bytes first, but not a token account's size.
    onNode(
      6,
      Uint8Array.from([
        ...tokenAccountData({ mint: MINT, owner: wallet(4), amount: 3n }),
        0,
        0,
        0,
        0,
        0,
      ])
    ),
    onNode(
      7,
      tokenAccountData({ mint: MINT, owner: wallet(5), amount: 4n }).subarray(
        0,
        82
      )
    ),
    // A mint account, which is the SPL Token program's too.
    onNode(
      8,
      Uint8Array.from(
        getMintEncoder().encode({
          mintAuthority: none(),
          supply: 21_000_000_000_000n,
          decimals: 6,
          isInitialized: true,
          freezeAuthority: none(),
        })
      )
    ),
    // A token account of the mint under another program.
    onNode(
      9,
      tokenAccountData({ mint: MINT, owner: wallet(6), amount: 6n }),
      TOKEN_2022_PROGRAM_ADDRESS
    ),
    onNode(10, tokenAccountData({ mint: MINT, owner: wallet(7), amount: 8n })),
  ];

  test("one getProgramAccounts on the SPL Token program: by a token account's size and the mint, only the owner and the amount, at confirmed", async () => {
    const node = fakeNode(accounts());
    await withNode(node, async () => {
      const rpc = createHoldersRpc(SECRET_RPC_URL);
      // Nothing is asked before somebody asks.
      expect(node.calls).toHaveLength(0);
      expect(await rpc.tokenAccountsOfMint(MINT)).toEqual([
        { address: addressOf(7, 1), owner: wallet(1), amount: 5n },
        { address: addressOf(7, 2), owner: wallet(2), amount: most },
        { address: addressOf(7, 3), owner: wallet(1), amount: 0n },
        { address: addressOf(7, 10), owner: wallet(7), amount: 8n },
      ]);
    });
    expect(node.calls).toHaveLength(1);
    const [call] = node.calls;
    expect(call.url).toBe(SECRET_RPC_URL);
    expect(call.httpMethod).toBe("POST");
    expect(call.body.method).toBe("getProgramAccounts");
    // The whole request: nothing else is asked for, and nothing that changes is filtered on.
    expect(call.body.params).toEqual([
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address,
      {
        encoding: "base64",
        commitment: "confirmed",
        dataSlice: { offset: 32, length: 40 },
        filters: [
          { dataSize: 165 },
          { memcmp: { offset: 0, bytes: MINT, encoding: "base58" } },
        ],
      },
    ]);
    // The SPL Token program's own client says the same of a token account.
    expect(call.body.params[0]).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(getTokenSize()).toBe(165);
  });

  test("each mint is asked for by itself; a mint without token accounts has none", async () => {
    const node = fakeNode(accounts());
    await withNode(node, async () => {
      const rpc = createHoldersRpc(SECRET_RPC_URL);
      expect(await rpc.tokenAccountsOfMint(OTHER_MINT)).toEqual([
        { address: addressOf(7, 4), owner: wallet(3), amount: 1n },
        { address: addressOf(7, 5), owner: MINT, amount: 2n },
      ]);
      expect(await rpc.tokenAccountsOfMint(addressOf(1, 9))).toEqual([]);
    });
    expect(node.calls.map(({ body }) => body.params[1].filters?.[1])).toEqual([
      { memcmp: { offset: 0, bytes: OTHER_MINT, encoding: "base58" } },
      { memcmp: { offset: 0, bytes: addressOf(1, 9), encoding: "base58" } },
    ]);
  });

  test("an answer that isn't what was asked for is no answer", async () => {
    const node = fakeNode(accounts());
    await withNode(node, async () => {
      const rpc = createHoldersRpc(SECRET_RPC_URL);
      // Whole accounts instead of the 40 bytes: the mint would be read as the owner.
      node.state.ignoresSlice = true;
      await expect(rpc.tokenAccountsOfMint(MINT)).rejects.toThrow(
        "The mint's token accounts can't be read"
      );
      node.state.ignoresSlice = false;

      const entry = (data: unknown) => ({
        pubkey: addressOf(7, 1),
        account: {
          data,
          executable: false,
          lamports: 2_039_280,
          owner: TOKEN_PROGRAM_ADDRESS,
          rentEpoch: 0,
          space: 165,
        },
      });
      const base64 = (length: number) =>
        Buffer.from(new Uint8Array(length).fill(7)).toString("base64");
      for (const result of [
        null,
        "accounts",
        7,
        { context: { slot: 1 }, value: [] },
        [null],
        [{ pubkey: addressOf(7, 1) }],
        // A byte short, a byte long, nothing, and no base64 at all.
        [entry([base64(39), "base64"])],
        [entry([base64(41), "base64"])],
        [entry(["", "base64"])],
        [entry(["not base64!", "base64"])],
        [entry(base64(40))],
        // One good entry doesn't carry a bad one.
        [entry([base64(40), "base64"]), entry([base64(8), "base64"])],
      ]) {
        node.state.result = result;
        await expect(rpc.tokenAccountsOfMint(MINT)).rejects.toThrow(
          "The mint's token accounts can't be read"
        );
      }
      // And 40 bytes are an owner and an amount: here every byte is a 7.
      node.state.result = [entry([base64(40), "base64"])];
      expect(await rpc.tokenAccountsOfMint(MINT)).toEqual([
        {
          address: addressOf(7, 1),
          owner: addressOf(7, 0x0707),
          amount: 0x0707_0707_0707_0707n,
        },
      ]);
    });
  });

  test("an error it passes on says nothing of what the node or the network said", async () => {
    const node = fakeNode(accounts());
    await withNode(node, async () => {
      const rpc = createHoldersRpc(SECRET_RPC_URL);
      const failures: (() => void)[] = [
        () => (node.state.down = true),
        () => (node.state.refuses = true),
        () => (node.state.status = 429),
        () => (node.state.status = 500),
        () => (node.state.ignoresSlice = true),
        () => (node.state.result = `accounts of ${SECRET_RPC_URL}`),
      ];
      for (const fail of failures) {
        Object.assign(node.state, {
          down: false,
          refuses: false,
          status: 200,
          ignoresSlice: false,
          result: undefined,
        });
        // It works, until this goes wrong.
        expect(await rpc.tokenAccountsOfMint(MINT)).toHaveLength(4);
        fail();
        const asked = node.calls.length;
        const error: unknown = await rpc.tokenAccountsOfMint(MINT).then(
          () => null,
          (thrown: unknown) => thrown
        );
        // One request, failed: it isn't sent again.
        expect(node.calls).toHaveLength(asked + 1);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(
          "The mint's token accounts can't be read"
        );
        expect((error as Error).cause).toBeUndefined();
        expect(Object.getOwnPropertyNames(error).sort()).toEqual(
          Object.getOwnPropertyNames(new Error("one of its own")).sort()
        );
        for (const secret of ["api-key", "secret-test-key", "rpc.example.com"])
          expect(shown(error)).not.toContain(secret);
      }
    });
  });
});

// ---------------------------------------------------------------- the book

/** A stand-in for the token's own accounts: the one `world`'s tokens have. */
const VAULT = addressOf(8, 1);

/**
 * The book over a chain that holds what a test puts on it and counts its
 * requests, and a clock that only moves when a test moves it.
 */
function world() {
  const state = {
    time: START,
    /** Each mint's token accounts, as the chain has them now. */
    chain: new Map<Address, TokenAccountOfMint[]>(),
    /** Every request: the mint it asked for. */
    requests: [] as Address[],
    /** The node can't be reached. */
    down: false,
    /** Every time a token's own accounts were asked for. */
    ownAsked: [] as { mint: Address; pool: Address }[],
  };
  const book = createHoldersBook({
    rpc: {
      async tokenAccountsOfMint(mint) {
        state.requests.push(mint);
        if (state.down) throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        return [...(state.chain.get(mint) ?? [])];
      },
    },
    async ownTokenAccounts(token) {
      state.ownAsked.push(token);
      return [VAULT];
    },
    now: () => state.time,
  });
  return { state, book };
}

/** A read as the book gives it: these wallets and amounts, in this order, read at `at` (in milliseconds). */
const read = (at: number, holders: [Address, bigint][]): HoldersRead => ({
  holders: holders.map(([wallet, amount]) => ({ wallet, amount })),
  count: holders.length,
  cut: false,
  readAt: at / 1000,
  stale: false,
});

/** A book whose every request waits until the test finishes it. */
function heldBook() {
  const reads: (ReturnType<typeof held<TokenAccountOfMint[]>> & {
    mint: Address;
  })[] = [];
  const state = { time: START };
  const book = createHoldersBook({
    rpc: {
      tokenAccountsOfMint(mint) {
        const one = { ...held<TokenAccountOfMint[]>(), mint };
        reads.push(one);
        return one.promise;
      },
    },
    ownTokenAccounts: async () => [],
    now: () => state.time,
  });
  return { reads, state, book };
}

describe("a token's holders, kept for everyone who asks", () => {
  test("nothing is read until somebody asks; then one request, and the holders without the token's own accounts", async () => {
    const w = world();
    w.state.chain.set(MINT, [
      account(1, wallet(1), 5n),
      { address: VAULT, owner: wallet(90), amount: 20_000_000_000_000n },
      account(2, wallet(2), 7n),
      account(3, wallet(1), 4n),
      account(4, wallet(3), 0n),
    ]);
    expect(w.state.requests).toHaveLength(0);
    expect(w.state.ownAsked).toHaveLength(0);

    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toEqual(
      read(START, [
        [wallet(1), 9n],
        [wallet(2), 7n],
      ])
    );
    expect(w.state.requests).toEqual([MINT]);
    // Its own accounts are those of its mint and its pool.
    expect(w.state.ownAsked).toEqual([{ mint: MINT, pool: POOL }]);
    expect(errors).toEqual([]);
  });

  test("while the pool stands where it stood, the holders in hand are served, however old", async () => {
    const w = world();
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    const first = await w.book.holders({ ...TOKEN, moved: 1n });
    expect(first).toEqual(read(START, [[wallet(1), 5n]]));

    // Tokens go from one wallet to another without the pool: that isn't seen.
    w.state.chain.set(MINT, [
      account(1, wallet(1), 2n),
      account(2, wallet(2), 3n),
    ]);
    for (const later of [
      1,
      14_999,
      15_000,
      60_000,
      600_000,
      3_600_000,
      30 * 24 * 3_600_000,
    ]) {
      w.state.time = START + later;
      for (let i = 0; i < 20; i++)
        expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBe(first);
    }
    expect(w.state.requests).toHaveLength(1);
    expect(w.state.ownAsked).toHaveLength(1);
    // Old, but not stale: no read has failed.
    expect(first).toEqual(read(START, [[wallet(1), 5n]]));
  });

  test("once the pool has moved the holders are read again, but not before 15 seconds have passed since the last read began", async () => {
    const w = world();
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    const first = await w.book.holders({ ...TOKEN, moved: 1n });

    // A buy, a second later.
    w.state.chain.set(MINT, [
      account(1, wallet(1), 5n),
      account(2, wallet(2), 8n),
    ]);
    w.state.time = START + 1_000;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBe(first);
    w.state.time = START + 14_999;
    for (let i = 0; i < 50; i++)
      expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBe(first);
    expect(w.state.requests).toHaveLength(1);
    // Behind by a trade, but not stale: no read has failed.
    expect(first?.stale).toBe(false);

    w.state.time = START + 15_000;
    const second = await w.book.holders({ ...TOKEN, moved: 2n });
    expect(second).toEqual(
      read(START + 15_000, [
        [wallet(2), 8n],
        [wallet(1), 5n],
      ])
    );
    expect(w.state.requests).toHaveLength(2);
    // The pool stays there: nothing more is read, whoever asks and whenever.
    for (const later of [15_001, 29_999, 30_000, 3_600_000]) {
      w.state.time = START + later;
      expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBe(second);
    }
    expect(w.state.requests).toHaveLength(2);

    // It moves on within the next 15 seconds, and then back to where it
    // stood at the first read: that is a move too.
    w.state.chain.set(MINT, [account(2, wallet(2), 8n)]);
    w.state.time = START + 3_600_000;
    const third = await w.book.holders({ ...TOKEN, moved: 3n });
    expect(third).toEqual(read(START + 3_600_000, [[wallet(2), 8n]]));
    w.state.chain.set(MINT, []);
    w.state.time = START + 3_614_999;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBe(third);
    expect(w.state.requests).toHaveLength(3);
    w.state.time = START + 3_615_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toEqual(
      read(START + 3_615_000, [])
    );
    expect(w.state.requests).toEqual([MINT, MINT, MINT, MINT]);
    // The token's own accounts are worked out with every read.
    expect(w.state.ownAsked).toHaveLength(4);
    expect(errors).toEqual([]);
  });

  test("a read says when it began, in whole seconds", async () => {
    const w = world();
    w.state.time = START + 999;
    expect((await w.book.holders({ ...TOKEN, moved: 1n }))?.readAt).toBe(
      START / 1000
    );
    w.state.time = START + 16_500;
    expect((await w.book.holders({ ...TOKEN, moved: 2n }))?.readAt).toBe(
      START / 1000 + 16
    );
  });

  test("the 15 seconds, and a read's time, count from when the read began, however long it took", async () => {
    const { reads, state, book } = heldBook();
    const asked = book.holders({ ...TOKEN, moved: 1n });
    await settle();
    // The node takes nine seconds.
    state.time = START + 9_000;
    reads[0].finish([account(1, wallet(1), 5n)]);
    expect(await asked).toEqual(read(START, [[wallet(1), 5n]]));

    state.time = START + 14_999;
    expect(await book.holders({ ...TOKEN, moved: 2n })).toEqual(
      read(START, [[wallet(1), 5n]])
    );
    expect(reads).toHaveLength(1);
    state.time = START + 15_000;
    const next = book.holders({ ...TOKEN, moved: 2n });
    await settle();
    expect(reads).toHaveLength(2);
    reads[1].finish([]);
    expect(await next).toEqual(read(START + 15_000, []));
  });

  test("one read in flight per token: whoever asks meanwhile waits for it and gets its holders", async () => {
    const { reads, state, book } = heldBook();
    const other = { mint: addressOf(1, 8), pool: addressOf(2, 8) };
    const asked = Array.from({ length: 50 }, () =>
      book.holders({ ...TOKEN, moved: 1n })
    );
    // Later visitors, the pool somewhere else by now, while the same read is
    // still under way.
    state.time = START + 30_000;
    asked.push(
      book.holders({ ...TOKEN, moved: 2n }),
      book.holders({ ...TOKEN, moved: 3n })
    );
    await settle();
    expect(reads.map((one) => one.mint)).toEqual([MINT]);
    // Another token's read doesn't wait for this one.
    const beside = book.holders({ ...other, moved: 1n });
    await settle();
    expect(reads.map((one) => one.mint)).toEqual([MINT, other.mint]);
    reads[1].finish([account(2, wallet(2), 6n)]);
    expect(await beside).toEqual(read(START + 30_000, [[wallet(2), 6n]]));

    // Nobody has an answer before the read has one.
    let answered = 0;
    for (const one of asked) void one.then(() => (answered += 1));
    await settle();
    expect(answered).toBe(0);
    reads[0].finish([account(1, wallet(1), 5n)]);
    const answers = await Promise.all(asked);
    expect(answers[0]).toEqual(read(START, [[wallet(1), 5n]]));
    for (const answer of answers) expect(answer).toBe(answers[0]);
    expect(reads).toHaveLength(2);

    // The holders are the ones of the pool where the read's first asker
    // said it stood: for the others it has moved, and 15 seconds are over.
    expect(await book.holders({ ...TOKEN, moved: 1n })).toBe(answers[0]);
    expect(reads).toHaveLength(2);
    const moved = book.holders({ ...TOKEN, moved: 2n });
    await settle();
    expect(reads.map((one) => one.mint)).toEqual([MINT, other.mint, MINT]);
    reads[2].finish([]);
    expect(await moved).toEqual(read(START + 30_000, []));
  });

  test("each token has its own holders and its own 15 seconds", async () => {
    const w = world();
    const other = { mint: addressOf(1, 8), pool: addressOf(2, 8) };
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    w.state.chain.set(other.mint, [account(2, wallet(2), 6n)]);
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toEqual(
      read(START, [[wallet(1), 5n]])
    );
    // A second later the other token: read at once, at the same price.
    w.state.time = START + 1_000;
    expect(await w.book.holders({ ...other, moved: 1n })).toEqual(
      read(START + 1_000, [[wallet(2), 6n]])
    );
    expect(w.state.requests).toEqual([MINT, other.mint]);
    expect(w.state.ownAsked).toEqual([TOKEN, other]);

    // The first token's pool moves: its holders are read after its own 15
    // seconds, and the other's stay as they are.
    w.state.time = START + 15_000;
    await w.book.holders({ ...TOKEN, moved: 2n });
    await w.book.holders({ ...other, moved: 1n });
    expect(w.state.requests).toEqual([MINT, other.mint, MINT]);
    // The other's 15 seconds began a second later.
    await w.book.holders({ ...other, moved: 2n });
    expect(w.state.requests).toHaveLength(3);
    w.state.time = START + 16_000;
    await w.book.holders({ ...other, moved: 2n });
    expect(w.state.requests).toEqual([MINT, other.mint, MINT, other.mint]);

    // A token is its mint: the request is the mint's, so the 15 seconds are
    // too, whatever pool an asker names.
    w.state.time = START + 29_999;
    await w.book.holders({ mint: MINT, pool: other.pool, moved: 3n });
    expect(w.state.requests).toHaveLength(4);
    w.state.time = START + 30_000;
    await w.book.holders({ mint: MINT, pool: other.pool, moved: 3n });
    expect(w.state.requests).toHaveLength(5);
    expect(w.state.ownAsked[4]).toEqual({ mint: MINT, pool: other.pool });
  });

  test("the wall clock, and the token's own accounts as its mint and its pool give them, by default", async () => {
    const own = await findOwnTokenAccounts(TOKEN);
    let requests = 0;
    const book = createHoldersBook({
      rpc: {
        async tokenAccountsOfMint() {
          requests += 1;
          return [
            account(1, wallet(1), 5n),
            ...own.map((address, n) => ({
              address,
              owner: wallet(90 + n),
              amount: 1_000n + BigInt(n),
            })),
          ];
        },
      },
    });
    const before = Math.floor(Date.now() / 1000);
    const got = await book.holders({ ...TOKEN, moved: 1n });
    expect(got).toEqual({
      holders: [{ wallet: wallet(1), amount: 5n }],
      count: 1,
      cut: false,
      readAt: expect.any(Number),
      stale: false,
    });
    expect(got?.readAt).toBeGreaterThanOrEqual(before);
    expect(got?.readAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(await book.holders({ ...TOKEN, moved: 1n })).toBe(got);
    expect(requests).toBe(1);
  });
});

describe("a read that fails", () => {
  test("the last holders are served, marked stale, while they are younger than 10 minutes; then there are none", async () => {
    const w = world();
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    const good = read(START, [[wallet(1), 5n]]);
    const first = await w.book.holders({ ...TOKEN, moved: 1n });
    expect(first).toEqual(good);

    w.state.down = true;
    w.state.time = START + 15_000;
    // The same holders, with the time of their own read.
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toEqual({
      ...good,
      stale: true,
    });
    expect(w.state.requests).toHaveLength(2);
    expect(errors).toEqual(["[holders] unreadable"]);
    // What an earlier asker was given isn't changed behind their back.
    expect(first).toEqual(good);
    // Not read again before the failed read's 15 seconds are over, whoever
    // asks and wherever the pool stands.
    w.state.time = START + 29_999;
    for (const moved of [1n, 2n, 3n])
      expect(await w.book.holders({ ...TOKEN, moved })).toEqual({
        ...good,
        stale: true,
      });
    expect(w.state.requests).toHaveLength(2);
    expect(errors).toHaveLength(1);

    // Then it is tried again, though the pool hasn't moved since the read
    // that failed...
    w.state.time = START + 30_000;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toEqual({
      ...good,
      stale: true,
    });
    expect(w.state.requests).toHaveLength(3);
    // ...and though it stands where it stood when the holders in hand were
    // read: it has moved since, and nobody could read what that did.
    w.state.time = START + 45_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toEqual({
      ...good,
      stale: true,
    });
    expect(w.state.requests).toHaveLength(4);

    // Younger than 10 minutes, counted from when their own read began.
    w.state.time = START + 599_999;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toEqual({
      ...good,
      stale: true,
    });
    expect(w.state.requests).toHaveLength(5);
    w.state.time = START + 600_000;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBeNull();
    w.state.time = START + 3_600_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(w.state.requests).toHaveLength(6);
    // One line per failed read, never per visitor, and never the error's text.
    expect(errors).toEqual(Array(5).fill("[holders] unreadable"));
    for (let i = 0; i < 20; i++) await w.book.holders({ ...TOKEN, moved: 2n });
    expect(errors).toHaveLength(5);
    expect(w.state.requests).toHaveLength(6);

    // The node is back: the holders as they are now, and no longer stale.
    w.state.down = false;
    w.state.chain.set(MINT, [account(2, wallet(2), 8n)]);
    w.state.time = START + 3_615_000;
    const back = await w.book.holders({ ...TOKEN, moved: 2n });
    expect(back).toEqual(read(START + 3_615_000, [[wallet(2), 8n]]));
    // They are the pool's again: served however old, and never as stale.
    w.state.time = START + 7_200_000;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBe(back);
    expect(w.state.requests).toHaveLength(7);
    expect(errors).toHaveLength(5);
  });

  test("holders that were the pool's a moment ago don't stand in if they were read more than 10 minutes ago", async () => {
    const w = world();
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    const good = await w.book.holders({ ...TOKEN, moved: 1n });
    // An hour on the pool still stands there: they are its holders.
    w.state.time = START + 3_600_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBe(good);

    // Now it moves, and the node is down: an hour is too old to stand in.
    w.state.down = true;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBeNull();
    expect(w.state.requests).toHaveLength(2);
    expect(errors).toEqual(["[holders] unreadable"]);
    // Nor for whoever names the price they were read at: a read is owed.
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(w.state.requests).toHaveLength(2);

    w.state.down = false;
    w.state.time = START + 3_615_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toEqual(
      read(START + 3_615_000, [[wallet(1), 5n]])
    );
  });

  test("a token that could never be read has no holders, and is tried again every 15 seconds, not with every visitor", async () => {
    const w = world();
    w.state.down = true;
    for (let i = 0; i < 20; i++)
      expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(w.state.requests).toHaveLength(1);
    w.state.time = START + 14_999;
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toBeNull();
    expect(w.state.requests).toHaveLength(1);
    w.state.time = START + 15_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(w.state.requests).toHaveLength(2);
    expect(errors).toEqual(["[holders] unreadable", "[holders] unreadable"]);

    w.state.down = false;
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    w.state.time = START + 29_999;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    w.state.time = START + 30_000;
    expect(await w.book.holders({ ...TOKEN, moved: 1n })).toEqual(
      read(START + 30_000, [[wallet(1), 5n]])
    );
    expect(w.state.requests).toHaveLength(3);
    expect(errors).toHaveLength(2);
  });

  test("the 10 minutes count from when the holders' own read began, however long it took", async () => {
    const { reads, state, book } = heldBook();
    const asked = book.holders({ ...TOKEN, moved: 1n });
    await settle();
    state.time = START + 9_000;
    reads[0].finish([account(1, wallet(1), 5n)]);
    const good = read(START, [[wallet(1), 5n]]);
    expect(await asked).toEqual(good);

    const failing = async (at: number) => {
      state.time = at;
      const answer = book.holders({ ...TOKEN, moved: 2n });
      await settle();
      reads[reads.length - 1].fail(
        new Error(`fetch failed: ${SECRET_RPC_URL}`)
      );
      return answer;
    };
    expect(await failing(START + 599_999)).toEqual({ ...good, stale: true });
    // Ten minutes after it began, not after the nine seconds it took.
    state.time = START + 600_000;
    expect(await book.holders({ ...TOKEN, moved: 2n })).toBeNull();
    state.time = START + 608_999;
    expect(await book.holders({ ...TOKEN, moved: 2n })).toBeNull();
    expect(reads).toHaveLength(2);
    expect(errors).toEqual(["[holders] unreadable"]);
  });

  test("holders never rejects, whatever a read throws and however", async () => {
    const thrown: unknown[] = [
      new Error(`fetch failed: ${SECRET_RPC_URL}`),
      new TypeError(`fetch failed: ${SECRET_RPC_URL}`),
      "a string",
      undefined,
      null,
    ];
    let failed = 0;
    const none = async (book: ReturnType<typeof createHoldersBook>) => {
      expect(await book.holders({ ...TOKEN, moved: 1n })).toBeNull();
      failed += 1;
      expect(errors).toHaveLength(failed);
    };
    for (const error of thrown) {
      // The request rejects, or throws before it is a promise.
      await none(
        createHoldersBook({
          rpc: { tokenAccountsOfMint: () => Promise.reject(error) },
          ownTokenAccounts: async () => [],
        })
      );
      await none(
        createHoldersBook({
          rpc: {
            tokenAccountsOfMint: () => {
              throw error;
            },
          },
          ownTokenAccounts: async () => [],
        })
      );
      // So do the token's own accounts, and then the node isn't asked.
      let requests = 0;
      const rpc = {
        tokenAccountsOfMint: async () => {
          requests += 1;
          return [];
        },
      };
      await none(
        createHoldersBook({
          rpc,
          ownTokenAccounts: () => Promise.reject(error),
        })
      );
      await none(
        createHoldersBook({
          rpc,
          ownTokenAccounts: () => {
            throw error;
          },
        })
      );
      expect(requests).toBe(0);
    }
    // An answer that is no list of token accounts is no answer.
    for (const answer of [null, undefined, {}, [null]])
      await none(
        createHoldersBook({
          rpc: {
            tokenAccountsOfMint: async () =>
              answer as unknown as TokenAccountOfMint[],
          },
          ownTokenAccounts: async () => [],
        })
      );
  });
});

describe("a hung node", () => {
  test("a read that doesn't come back in time has failed, and what it still brings is dropped", async () => {
    const reads: ReturnType<typeof held<TokenAccountOfMint[]>>[] = [];
    const state = { time: START, hangs: true };
    const book = createHoldersBook({
      rpc: {
        tokenAccountsOfMint() {
          if (!state.hangs) return Promise.resolve([account(2, wallet(2), 9n)]);
          const one = held<TokenAccountOfMint[]>();
          reads.push(one);
          return one.promise;
        },
      },
      ownTokenAccounts: async () => [],
      now: () => state.time,
      readTimeoutMs: 20,
    });
    // Nobody waits longer than the limit, and the failure is the fixed line.
    expect(await book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(errors).toEqual(["[holders] unreadable"]);

    // The node answers after all: too late, nothing of it is kept.
    reads[0].finish([account(1, wallet(1), 5n)]);
    await settle();
    state.time = START + 14_999;
    expect(await book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(reads).toHaveLength(1);

    // The next read hangs too, and fails late: one line for it, not two.
    state.time = START + 15_000;
    expect(await book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(reads).toHaveLength(2);
    reads[1].fail(new Error(`fetch failed: ${SECRET_RPC_URL}`));
    await settle();
    expect(errors).toEqual(["[holders] unreadable", "[holders] unreadable"]);

    // Fifteen seconds on the node answers again.
    state.hangs = false;
    state.time = START + 30_000;
    expect(await book.holders({ ...TOKEN, moved: 1n })).toEqual(
      read(START + 30_000, [[wallet(2), 9n]])
    );
    expect(errors).toHaveLength(2);
  });

  test("holders in hand stand in for a read that hangs", async () => {
    const state = { time: START, hangs: false };
    const book = createHoldersBook({
      rpc: {
        tokenAccountsOfMint: () =>
          state.hangs
            ? new Promise(() => {})
            : Promise.resolve([account(1, wallet(1), 5n)]),
      },
      ownTokenAccounts: async () => [],
      now: () => state.time,
      readTimeoutMs: 20,
    });
    const good = read(START, [[wallet(1), 5n]]);
    expect(await book.holders({ ...TOKEN, moved: 1n })).toEqual(good);
    state.hangs = true;
    state.time = START + 15_000;
    expect(await book.holders({ ...TOKEN, moved: 2n })).toEqual({
      ...good,
      stale: true,
    });
    expect(errors).toEqual(["[holders] unreadable"]);
  });

  test("the token's own accounts get no longer than the node: the read's time is one", async () => {
    let requests = 0;
    const book = createHoldersBook({
      rpc: {
        tokenAccountsOfMint: async () => {
          requests += 1;
          return [];
        },
      },
      ownTokenAccounts: () => new Promise(() => {}),
      now: () => START,
      readTimeoutMs: 20,
    });
    expect(await book.holders({ ...TOKEN, moved: 1n })).toBeNull();
    expect(errors).toEqual(["[holders] unreadable"]);
    expect(requests).toBe(0);
  });

  test("by default a read gets 10 seconds", async () => {
    const book = createHoldersBook({
      rpc: { tokenAccountsOfMint: () => new Promise(() => {}) },
      ownTokenAccounts: async () => [],
      now: () => START,
    });
    /** As many turns as the book needs between two waits. */
    const turns = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    // With the timers in the test's hands nothing here may wait for an
    // answer: one that never came would hold the test for good.
    jest.useFakeTimers();
    try {
      let answer: HoldersRead | null | undefined;
      void book.holders({ ...TOKEN, moved: 1n }).then((got) => {
        answer = got;
      });
      await turns();
      jest.advanceTimersByTime(9_999);
      await turns();
      expect(answer).toBeUndefined();
      expect(errors).toEqual([]);
      jest.advanceTimersByTime(1);
      await turns();
      expect(answer).toBeNull();
      expect(errors).toEqual(["[holders] unreadable"]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a read that has come back, or has failed, leaves no timer running", async () => {
    const w = world();
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    const set = spyOn(globalThis, "setTimeout");
    const cleared = spyOn(globalThis, "clearTimeout");
    try {
      await w.book.holders({ ...TOKEN, moved: 1n });
      w.state.down = true;
      w.state.time = START + 15_000;
      await w.book.holders({ ...TOKEN, moved: 2n });
      // One timer per read, each for the read's 10 seconds, each stopped.
      const timers: unknown[] = set.mock.results.map((result) => result.value);
      const stopped: unknown[] = cleared.mock.calls.map((call) => call[0]);
      expect(timers).toHaveLength(2);
      expect(set.mock.calls.map((call) => call[1])).toEqual([10_000, 10_000]);
      expect(stopped).toEqual(timers);
    } finally {
      set.mockRestore();
      cleared.mockRestore();
    }
    expect(errors).toEqual(["[holders] unreadable"]);
  });
});

describe("a clock that was set back", () => {
  test("neither stops the reads nor keeps old holders alive", async () => {
    const w = world();
    w.state.chain.set(MINT, [account(1, wallet(1), 5n)]);
    await w.book.holders({ ...TOKEN, moved: 1n });
    // An hour back, and the pool has moved: the holders are read, not held
    // off for an hour and 15 seconds.
    w.state.time = START - 3_600_000;
    w.state.chain.set(MINT, [account(2, wallet(2), 8n)]);
    expect(await w.book.holders({ ...TOKEN, moved: 2n })).toEqual(
      read(START - 3_600_000, [[wallet(2), 8n]])
    );
    expect(w.state.requests).toHaveLength(2);

    // And holders from "later" than now don't stand in for a failed read.
    w.state.down = true;
    w.state.time = START - 7_200_000;
    expect(await w.book.holders({ ...TOKEN, moved: 3n })).toBeNull();
    expect(w.state.requests).toHaveLength(3);
    expect(errors).toEqual(["[holders] unreadable"]);
  });
});

describe("what is kept at the most", () => {
  test("the holders of 500 tokens: beyond that the token asked for least recently goes", async () => {
    const w = world();
    const token = (n: number) => ({
      mint: addressOf(1, n),
      pool: addressOf(2, n),
      moved: 1n,
    });
    for (let n = 0; n < 500; n++) {
      w.state.chain.set(token(n).mint, [account(n, wallet(n), 1n)]);
      await w.book.holders(token(n));
    }
    expect(w.state.requests).toHaveLength(500);
    // All 500 are kept: none is read again, in whatever order they are asked for.
    for (let n = 499; n >= 0; n--) await w.book.holders(token(n));
    expect(w.state.requests).toHaveLength(500);

    // One more token. Asked for least recently by now: token 499, then 498.
    w.state.chain.set(token(500).mint, [account(500, wallet(500), 1n)]);
    await w.book.holders(token(500));
    expect(w.state.requests).toHaveLength(501);
    // Token 0, asked for just before it, is still there, and so is 498.
    await w.book.holders(token(0));
    await w.book.holders(token(498));
    expect(w.state.requests).toHaveLength(501);
    // Token 499 went: it is read anew, though its pool hasn't moved and no
    // time has passed.
    expect(await w.book.holders(token(499))).toEqual(
      read(START, [[wallet(499), 1n]])
    );
    expect(w.state.requests).toHaveLength(502);
    expect(w.state.requests[501]).toBe(token(499).mint);
    // For it went the one asked for least recently by then: 497, not 498
    // or 0, which were asked for since.
    await w.book.holders(token(498));
    await w.book.holders(token(0));
    await w.book.holders(token(500));
    await w.book.holders(token(496));
    expect(w.state.requests).toHaveLength(502);
    await w.book.holders(token(497));
    expect(w.state.requests).toHaveLength(503);
    expect(w.state.requests[502]).toBe(token(497).mint);
    expect(errors).toEqual([]);
  });

  test("a token that goes while its read is under way: whoever waits for it is answered, and its next asker starts anew", async () => {
    const { reads, book } = heldBook();
    const token = (n: number) => ({
      mint: addressOf(1, n),
      pool: addressOf(2, n),
      moved: 1n,
    });
    const waiting = book.holders(token(0));
    const others = Array.from({ length: 500 }, (_, n) =>
      book.holders(token(n + 1))
    );
    await settle();
    expect(reads).toHaveLength(501);

    // Token 0 was asked for least recently: it went with the 501st.
    reads[0].finish([account(1, wallet(1), 5n)]);
    expect(await waiting).toEqual(read(START, [[wallet(1), 5n]]));
    const again = book.holders(token(0));
    await settle();
    expect(reads).toHaveLength(502);
    expect(reads[501].mint).toBe(token(0).mint);

    for (const one of reads) one.finish([]);
    expect(await again).toEqual(read(START, []));
    for (const other of await Promise.all(others))
      expect(other).toEqual(read(START, []));
  });

  test("10,000 holders of a token, the largest, with the true count", async () => {
    const w = world();
    w.state.chain.set(
      MINT,
      Array.from({ length: 10_001 }, (_, n) =>
        account(n, wallet(n), BigInt(n + 1))
      )
    );
    const got = await w.book.holders({ ...TOKEN, moved: 1n });
    expect(got?.count).toBe(10_001);
    expect(got?.cut).toBe(true);
    expect(got?.holders).toHaveLength(10_000);
    expect(got?.holders[0]).toEqual({
      wallet: wallet(10_000),
      amount: 10_001n,
    });
    expect(got?.holders[9_999]).toEqual({ wallet: wallet(1), amount: 2n });
    expect(got?.stale).toBe(false);
  });
});

// ---------------------------------------------------------------- from the node to the holders

describe("from the node's accounts to a token's holders", () => {
  test("the request, the token's own accounts by their addresses, the wallets' sums; and nothing of the URL when the node is down", async () => {
    const [tokenVault, payoutVault, poolTokenVault, , rewardVault] =
      await findOwnTokenAccounts(TOKEN);
    const tokenState = wallet(90);
    const poolAuthority = wallet(91);
    const onChain = [
      // What a pull's price drop didn't sell, the depositors' tokens until
      // they are paid out, and what nobody has bought.
      {
        address: tokenVault,
        owner: TOKEN_PROGRAM_ADDRESS,
        data: tokenAccountData({
          mint: MINT,
          owner: tokenState,
          amount: 4_000n,
        }),
      },
      {
        address: payoutVault,
        owner: TOKEN_PROGRAM_ADDRESS,
        data: tokenAccountData({
          mint: MINT,
          owner: tokenState,
          amount: 3_000n,
        }),
      },
      {
        address: poolTokenVault,
        owner: TOKEN_PROGRAM_ADDRESS,
        data: tokenAccountData({
          mint: MINT,
          owner: poolAuthority,
          amount: 20_999_999_991_900n,
        }),
      },
      // A reward of the pool's, paid in the token itself.
      {
        address: rewardVault,
        owner: TOKEN_PROGRAM_ADDRESS,
        data: tokenAccountData({
          mint: MINT,
          owner: poolAuthority,
          amount: 50_000n,
        }),
      },
      // Three wallets: one with two accounts, one that sold everything.
      onNode(
        1,
        tokenAccountData({ mint: MINT, owner: wallet(1), amount: 300n })
      ),
      onNode(
        2,
        tokenAccountData({ mint: MINT, owner: wallet(2), amount: 600n })
      ),
      onNode(
        3,
        tokenAccountData({ mint: MINT, owner: wallet(1), amount: 200n })
      ),
      onNode(4, tokenAccountData({ mint: MINT, owner: wallet(3), amount: 0n })),
      // Another token's holder.
      onNode(
        5,
        tokenAccountData({
          mint: addressOf(1, 8),
          owner: wallet(4),
          amount: 9n,
        })
      ),
    ];
    const node = fakeNode(onChain);
    const state = { time: START };
    await withNode(node, async () => {
      const book = createHoldersBook({
        rpc: createHoldersRpc(SECRET_RPC_URL),
        now: () => state.time,
      });
      const good = read(START, [
        [wallet(2), 600n],
        [wallet(1), 500n],
      ]);
      expect(await book.holders({ ...TOKEN, moved: 1n })).toEqual(good);
      expect(node.calls.map((call) => call.body.method)).toEqual([
        "getProgramAccounts",
      ]);

      // The pool moves while the node is down: the last holders, stale, and
      // one line that says nothing of the node.
      node.state.down = true;
      state.time = START + 15_000;
      expect(await book.holders({ ...TOKEN, moved: 2n })).toEqual({
        ...good,
        stale: true,
      });
      expect(node.calls).toHaveLength(2);
      expect(errors).toEqual(["[holders] unreadable"]);

      // Back, after a fourth wallet's buy out of the pool's vault.
      onChain.push(
        onNode(
          6,
          tokenAccountData({ mint: MINT, owner: wallet(5), amount: 700n })
        )
      );
      node.state.down = false;
      state.time = START + 30_000;
      expect(await book.holders({ ...TOKEN, moved: 2n })).toEqual(
        read(START + 30_000, [
          [wallet(5), 700n],
          [wallet(2), 600n],
          [wallet(1), 500n],
        ])
      );
      expect(node.calls).toHaveLength(3);
      expect(errors).toHaveLength(1);
    });
    expect(new Set(node.calls.map((call) => call.url))).toEqual(
      new Set([SECRET_RPC_URL])
    );
  });
});
