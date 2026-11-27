import "./test-env";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getI64Encoder,
  getProgramDerivedAddress,
  getU128Encoder,
  getU32Encoder,
  getU64Encoder,
  type Address,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  CLAIM_TOKENS_DISCRIMINATOR,
  CLOSE_LAPSE,
  CLOSE_SALE_DISCRIMINATOR,
  FILL_BOOK_SEED,
  FILL_ORDERS_SEED,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalEncoder,
  getLaunchRecordEncoder,
  getTicketEncoder,
  getTokenStateEncoder,
  PAYOUT_DISCRIMINATOR,
  SalePhase,
} from "../../generated/bench";
import { tokensWaitingSeal } from "../chain/ticket-seal";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  buildClaimTokensInstruction,
  buildCloseSaleInstruction,
  buildPayoutInstruction,
  compareAddresses,
  effectivePhase,
  findLaunchRecordAddress,
  inAddressOrder,
  listDeposits,
  listEmptyTickets,
  listRetiredMints,
  listSales,
  listSalesInPhase,
  listUnpaidLaunches,
  listUnpaidTickets,
  listWaitingRefunds,
  listWaitingTokens,
  readLaunchRecord,
  readLaunchSettings,
  readTreasury,
  readTokenState,
  TOKEN_STATE_PHASE_OFFSET,
} from "./launch-chain";
import type { PacedSender } from "./chain-history";
import { createIndexHoldersDependencies } from "./index-holders-runtime";
import { createIndexDependencies } from "./index-tokens-runtime";
import { createSettleDependencies } from "./launcher-runtime";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testPayer,
  writeToken,
} from "./test-token-chain";
import { createMemoryTokenEventStore } from "./token-events-store";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
/** The config devnet's global settings still name in their retired bytes, which nothing reads. */
const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/** TT 10 on devnet, and stand-ins for its owner and Bench's payer. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const OWNER = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const PAYER = address("HnbaK9jQPW4SJ5iHxAZ5fkLQ6ZvdCxWo6iVd6eam6eHN");

const startsWith = (data: ArrayLike<number>, prefix: ArrayLike<number>) =>
  Array.from(prefix).every((byte, i) => data[i] === byte);

/** The program's account of `mint` under the text `seed` (its launch record, its vaults), derived here from the raw seeds. */
const benchAccountOf = async (seed: string, mint: Address) =>
  (
    await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [new TextEncoder().encode(seed), getAddressEncoder().encode(mint)],
    })
  )[0];

describe("effectivePhase", () => {
  test("a close counts as open again once it's 7 days old", () => {
    const closedAt = 1_800_000_000n;
    const closed = { phase: SalePhase.Closed, closedAt };
    expect(effectivePhase(closed, closedAt)).toBe(SalePhase.Closed);
    expect(effectivePhase(closed, closedAt + CLOSE_LAPSE - 1n)).toBe(
      SalePhase.Closed
    );
    expect(effectivePhase(closed, closedAt + CLOSE_LAPSE)).toBe(SalePhase.Open);
    expect(CLOSE_LAPSE).toBe(7n * 24n * 60n * 60n);
  });

  test("open and live sales stay what they are", () => {
    const later = 2_000_000_000n;
    expect(effectivePhase({ phase: SalePhase.Open, closedAt: 0n }, later)).toBe(
      SalePhase.Open
    );
    expect(
      effectivePhase({ phase: SalePhase.Live, closedAt: 1_800_000_000n }, later)
    ).toBe(SalePhase.Live);
  });
});

describe("the close, launch and payout instructions", () => {
  test("close_sale: the owner signs for their own token and pull keys, with the Instructions sysvar", async () => {
    const instruction = await buildCloseSaleInstruction(OWNER);
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(startsWith(instruction.data ?? [], CLOSE_SALE_DISCRIMINATOR)).toBe(
      true
    );
    expect(instruction.data?.length).toBe(8);
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const [pullKeys] = await findPullKeysPda({ owner: OWNER });
    expect(
      (instruction.accounts ?? []).map((meta) => [meta.address, meta.role])
    ).toEqual([
      [OWNER, AccountRole.READONLY_SIGNER],
      [global, AccountRole.READONLY],
      [tokenState, AccountRole.WRITABLE],
      [pullKeys, AccountRole.READONLY],
      [
        address("Sysvar1nstructions1111111111111111111111111"),
        AccountRole.READONLY,
      ],
    ]);
  });

  test("payout: the fixed accounts with the close's fill book and orders, then a writable ticket, wallet and destination per depositor", async () => {
    const pairs = [
      {
        ticket: address("AXPd3qn2DegELmqkPdxYG39y9jdqXLzQt4mLiHMyZrzR"),
        wallet: address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"),
        destination: address("3VSpPQdfwvN7327XVGqaS7BweLSMGrgYzvA4MBDEiKgP"),
      },
      {
        ticket: address("35LxExJA4czEoewZfyq7pSuoP8m7rLjzvgFkWDJvd4kf"),
        wallet: address("8szGkuLTAux9XMgZ2vtY39jVSowEcpBfFfD8hXSEqdGC"),
        destination: address("2iN99soW5woN5qH1p11v2ZfwAkJKqiqCNXvS637nJ52j"),
      },
    ];
    const closedAt = 1_800_000_000n;
    const instruction = await buildPayoutInstruction({
      benchPayer: PAYER,
      owner: OWNER,
      mint: MINT,
      closedAt,
      entries: pairs,
    });
    const closeSeed = getI64Encoder().encode(closedAt);
    const [fillBook] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [FILL_BOOK_SEED, getAddressEncoder().encode(MINT), closeSeed],
    });
    const [fillOrders] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [FILL_ORDERS_SEED, getAddressEncoder().encode(MINT), closeSeed],
    });
    // Of the token's own accounts a payout names three, each from the mint
    // alone: its launch record, its payout vault and its token vault.
    const [launchRecord, payoutVault, tokenVault] = await Promise.all([
      benchAccountOf("launch", MINT),
      benchAccountOf("payout_vault", MINT),
      benchAccountOf("token_vault", MINT),
    ]);
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const W = AccountRole.WRITABLE;
    const R = AccountRole.READONLY;
    expect(
      (instruction.accounts ?? []).map((meta) => [meta.address, meta.role])
    ).toEqual([
      [global, R],
      [PAYER, W],
      [tokenState, R],
      [launchRecord, W],
      [payoutVault, W],
      [tokenVault, W],
      [TOKEN_PROGRAM_ADDRESS, R],
      [fillBook, W],
      [fillOrders, W],
      [pairs[0].ticket, W],
      [pairs[0].wallet, W],
      [pairs[0].destination, W],
      [pairs[1].ticket, W],
      [pairs[1].wallet, W],
      [pairs[1].destination, W],
    ]);
    expect(startsWith(instruction.data ?? [], PAYOUT_DISCRIMINATOR)).toBe(true);
    expect(instruction.data?.length).toBe(8);
  });

  test("claim_tokens (H-04): the token's own accounts from its mint and owner, the ticket, the depositor unsigned, and their account; bench_payer and the record writable", async () => {
    const ticket = address("AXPd3qn2DegELmqkPdxYG39y9jdqXLzQt4mLiHMyZrzR");
    const depositor = address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
    const destination = address("3VSpPQdfwvN7327XVGqaS7BweLSMGrgYzvA4MBDEiKgP");
    const instruction = await buildClaimTokensInstruction({
      benchPayer: PAYER,
      owner: OWNER,
      mint: MINT,
      ticket,
      depositor,
      destination,
    });
    const [launchRecord, payoutVault, tokenVault] = await Promise.all([
      benchAccountOf("launch", MINT),
      benchAccountOf("payout_vault", MINT),
      benchAccountOf("token_vault", MINT),
    ]);
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const W = AccountRole.WRITABLE;
    const R = AccountRole.READONLY;
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(
      (instruction.accounts ?? []).map((meta) => [meta.address, meta.role])
    ).toEqual([
      [global, R],
      [PAYER, W],
      [tokenState, R],
      [launchRecord, W],
      [payoutVault, W],
      [tokenVault, W],
      [ticket, W],
      [depositor, R],
      [destination, W],
      [TOKEN_PROGRAM_ADDRESS, R],
    ]);
    expect(startsWith(instruction.data ?? [], CLAIM_TOKENS_DISCRIMINATOR)).toBe(
      true
    );
    expect(instruction.data?.length).toBe(8);
  });
});

// ---------------------------------------------------------------- accounts as the program writes them

const URI = `https://arweave.net/${"D".repeat(43)}`;
const OTHER_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/** A distinct, valid address from a seed byte. */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

function tokenStateData(fields: {
  owner: Address;
  mint: Address;
  number?: number;
  phase: SalePhase;
  closedAt?: bigint;
  presaleTotal?: bigint;
  depositors?: number;
}): Uint8Array {
  return Uint8Array.from(
    getTokenStateEncoder().encode({
      owner: fields.owner,
      mint: fields.mint,
      number: fields.number ?? 31,
      phase: fields.phase,
      createdAt: 1_800_000_000n,
      bump: 255,
      tokenVaultBump: 254,
      saleVaultBump: 253,
      presaleTotal: fields.presaleTotal ?? 0n,
      depositors: fields.depositors ?? 0,
      closedAt: fields.closedAt ?? 0n,
      reopenedAt: 0n,
      reserved: new Uint8Array(36),
    })
  );
}

function ticketData(fields: {
  depositor: Address;
  mint: Address;
  amount: bigint;
  lastApprovalExpiresAt?: bigint;
  seal?: Uint8Array;
}): Uint8Array {
  return Uint8Array.from(
    getTicketEncoder().encode({
      depositor: fields.depositor,
      mint: fields.mint,
      amount: fields.amount,
      lastApprovalExpiresAt: fields.lastApprovalExpiresAt ?? 1_800_000_000n,
      bump: 255,
      seal: fields.seal ?? new Uint8Array(32),
    })
  );
}

function launchRecordData(fields: {
  mint: Address;
  unpaidTickets: number;
  pool?: Address;
  position?: Address;
  tokensBought?: bigint;
  restartPending?: boolean;
  /** The AMM the record names. Default: DLMM Pro; a retired token's names another. */
  amm?: number;
}): Uint8Array {
  return Uint8Array.from(
    getLaunchRecordEncoder().encode({
      mint: fields.mint,
      pool: fields.pool ?? addressOf(201),
      position: fields.position ?? addressOf(202),
      launchedAt: 1_800_000_600n,
      tokensBought: fields.tokensBought ?? 796_036_174_716n,
      unpaidTickets: fields.unpaidTickets,
      bump: 255,
      payoutVaultBump: 254,
      positionNftMintBump: 253,
      restartPending: fields.restartPending ?? false,
      pulls: fields.restartPending ? 1 : 0,
      lastPullAt: fields.restartPending ? 1_800_001_000n : 0n,
      amm: fields.amm ?? AMM_DLMM_PRO,
      filledTotal: 0n,
      parkedTokens: 0n,
      reserved: new Uint8Array(34),
    })
  );
}

describe("reading one token's accounts", () => {
  test("the token state: null without a token, and for an account that isn't the program's token state", async () => {
    const chain = createFakeChain();
    expect(await readTokenState(chain.reader, OWNER)).toBeNull();
    await writeToken(chain, { owner: OWNER, mint: MINT, number: 31, uri: URI });
    expect(await readTokenState(chain.reader, OWNER)).toMatchObject({
      owner: OWNER,
      mint: MINT,
      number: 31,
      phase: SalePhase.Open,
      presaleTotal: 0n,
      depositors: 0,
      closedAt: 0n,
    });
    // Read at the owner's own address, and nowhere else.
    const [stateAddress] = await findTokenStatePda({ owner: OWNER });
    expect(chain.reads).toEqual([stateAddress, stateAddress]);

    const account = chain.accounts.get(stateAddress)!;
    const breaks: Array<Partial<typeof account>> = [
      { owner: OTHER_PROGRAM },
      { data: account.data.subarray(0, account.data.length - 1) },
      { data: Uint8Array.from(account.data, (byte, i) => (i ? byte : ~byte)) },
    ];
    for (const broken of breaks) {
      chain.set({ ...account, ...broken });
      expect(await readTokenState(chain.reader, OWNER)).toBeNull();
    }
  });

  test('the launch record: at ["launch", mint], from the mint alone; null until the token is live', async () => {
    const chain = createFakeChain();
    const record = await findLaunchRecordAddress(MINT);
    expect(record).toBe(await benchAccountOf("launch", MINT));
    expect(await findLaunchRecordAddress(MINT, OTHER_PROGRAM)).not.toBe(record);

    expect(await readLaunchRecord(chain.reader, MINT)).toBeNull();
    // Lamports someone sent to the address aren't a record.
    chain.set({
      address: record,
      owner: address("11111111111111111111111111111111"),
      lamports: 5_000n,
      executable: false,
      data: new Uint8Array(0),
    });
    expect(await readLaunchRecord(chain.reader, MINT)).toBeNull();

    // A record as `dlmm_launch` writes it.
    chain.set({
      address: record,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(191),
      executable: false,
      data: launchRecordData({
        mint: MINT,
        unpaidTickets: 3,
        pool: addressOf(7),
        position: addressOf(8),
        amm: AMM_DLMM_PRO,
      }),
    });
    expect(await readLaunchRecord(chain.reader, MINT)).toMatchObject({
      mint: MINT,
      pool: addressOf(7),
      position: addressOf(8),
      tokensBought: 796_036_174_716n,
      unpaidTickets: 3,
      amm: AMM_DLMM_PRO,
    });
  });

  test("the launch settings: null without global settings, else the payer and whether launches are open; the retired bytes count for nothing", async () => {
    const chain = createFakeChain();
    expect(await readLaunchSettings(chain.reader)).toBeNull();
    await deployPrograms(chain, { benchPayer: PAYER });
    expect(await readLaunchSettings(chain.reader)).toEqual({
      benchPayer: PAYER,
      launchesOpen: false,
    });

    const [global, bump] = await findGlobalPda();
    chain.set({
      ...chain.accounts.get(global)!,
      data: Uint8Array.from(
        getGlobalEncoder().encode({
          admin: addressOf(1),
          passkeyOriginLen: 0,
          passkeyOrigin: new Uint8Array(64),
          bump,
          benchPayer: PAYER,
          approvalSigner: addressOf(2),
          launchesOpen: true,
          templateFrozen: false,
          // The previous builds' config and template (50 SOL), in their
          // order, where devnet's settings still keep theirs; their switch on 1.
          retired: Uint8Array.from([
            ...getAddressEncoder().encode(CONFIG),
            ...getU64Encoder().encode(50_000_000_000n),
            ...getU128Encoder().encode(900_108_944_359_803_676n),
            ...getU128Encoder().encode(
              18_902_287_831_770_629_596_802_439_841_552n
            ),
            ...getU32Encoder().encode(22_803),
          ]),
          // No treasury yet: unset reads as the zero address.
          treasury: SYSTEM_PROGRAM,
          benchFeesBump: 0,
          // No payer waits to confirm: unset reads as the zero address.
          pendingBenchPayer: SYSTEM_PROGRAM,
          // No admin waits to confirm either.
          pendingAdmin: SYSTEM_PROGRAM,
          retiredSwitch: 1,
          reserved: new Uint8Array(16),
        })
      ),
    });
    expect(await readLaunchSettings(chain.reader)).toEqual({
      benchPayer: PAYER,
      launchesOpen: true,
    });
  });

  test("the treasury: undefined without global settings, null until the admin sets one", async () => {
    const chain = createFakeChain();
    expect(await readTreasury(chain.reader)).toBeUndefined();
    await deployPrograms(chain, { benchPayer: PAYER });
    expect(await readTreasury(chain.reader)).toBeNull();

    const [global] = await findGlobalPda();
    const settings = chain.accounts.get(global)!;
    chain.set({
      ...settings,
      data: Uint8Array.from(
        getGlobalEncoder().encode({
          ...getGlobalDecoder().decode(settings.data),
          treasury: addressOf(77),
          benchFeesBump: 254,
        })
      ),
    });
    expect(await readTreasury(chain.reader)).toBe(addressOf(77));

    // An account at that address that isn't the program's settings.
    chain.set({ ...settings, owner: SYSTEM_PROGRAM });
    expect(await readTreasury(chain.reader)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- a node, as far as the listings ask it

type StubAccount = { address: Address; owner: Address; data: Uint8Array };
type StubFilter =
  | { dataSize: number }
  | { memcmp: { offset: number; bytes: string; encoding: string } };
type StubCall =
  | {
      id: unknown;
      method: "getProgramAccounts";
      params: [
        Address,
        {
          encoding: string;
          commitment: string;
          dataSlice?: { offset: number; length: number };
          filters: StubFilter[];
        },
      ];
    }
  | {
      id: unknown;
      method: "getMultipleAccounts";
      params: [Address[], { encoding: string; commitment: string }];
    };
type StubMethod = StubCall["method"];

/**
 * A JSON-RPC endpoint on this machine, standing in for a node:
 * - `getProgramAccounts` answers from `index`, the node's program-account
 *   index, applying the request's filters and data slice the way a node does;
 * - `getMultipleAccounts` answers from `accounts`, what the accounts
 *   themselves hold now (the same as the index unless given), with null for
 *   an address that has none.
 * So an index that trails its accounts can be set up, and a wrong filter
 * shows as a wrong list. `fail` makes one method answer an error.
 */
/** How many stubs this file has started: each URL is its own. */
let stubs = 0;

async function rpcStub(
  index: StubAccount[],
  options: { accounts?: StubAccount[]; fail?: StubMethod } = {}
) {
  const calls: StubCall[] = [];
  const accounts = new Map(
    (options.accounts ?? index).map((account) => [account.address, account])
  );
  const matches = (filter: StubFilter, data: Uint8Array) => {
    if ("dataSize" in filter) return data.length === filter.dataSize;
    const { offset, bytes } = filter.memcmp;
    return getBase58Encoder()
      .encode(bytes)
      .every((byte, i) => data[offset + i] === byte);
  };
  const json = (account: StubAccount, data: Uint8Array = account.data) => ({
    data: [Buffer.from(data).toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: account.owner,
    rentEpoch: 0,
    space: account.data.length,
  });
  const answer = (call: StubCall) => {
    if (call.method === "getProgramAccounts") {
      const [program, config] = call.params;
      const slice = config.dataSlice;
      return index
        .filter(
          (account) =>
            account.owner === program &&
            config.filters.every((filter) => matches(filter, account.data))
        )
        .map((account) => ({
          pubkey: account.address,
          account: json(
            account,
            slice
              ? account.data.subarray(slice.offset, slice.offset + slice.length)
              : account.data
          ),
        }));
    }
    const [addresses] = call.params;
    return {
      context: { slot: 1 },
      value: addresses.map((wanted) => {
        const account = accounts.get(wanted);
        return account ? json(account) : null;
      }),
    };
  };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      const call = JSON.parse(body) as StubCall;
      calls.push(call);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          call.method === options.fail
            ? {
                jsonrpc: "2.0",
                id: call.id,
                error: { code: -32010, message: "the node refuses this call" },
              }
            : { jsonrpc: "2.0", id: call.id, result: answer(call) }
        )
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  stubs += 1;
  return {
    // A path of its own: what is kept for an RPC URL (the retired tokens'
    // mints) is never another stub's that had the same port before.
    url: `http://127.0.0.1:${port}/stub-${stubs}`,
    calls,
    /** The calls of one method, in order. */
    callsOf: <M extends StubMethod>(method: M) =>
      calls.filter(
        (call): call is Extract<StubCall, { method: M }> =>
          call.method === method
      ),
    close: () => server.close(),
  };
}

const benchAccount = (seed: number, data: Uint8Array): StubAccount => ({
  address: addressOf(seed),
  owner: BENCH_PROGRAM_ADDRESS,
  data,
});
const base58Of = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);

describe("what the catch-up job lists", () => {
  test("the phase byte sits where the listing looks for it", () => {
    for (const phase of [SalePhase.Open, SalePhase.Closed, SalePhase.Live])
      expect(
        tokenStateData({ owner: OWNER, mint: MINT, phase })[
          TOKEN_STATE_PHASE_OFFSET
        ]
      ).toBe(phase);
  });

  test("the sales in a phase, the oldest close first: found by size and discriminator alone, then each read again at confirmed", async () => {
    // Each with its own token number (a u32: one of them is past 2^31),
    // which the listing reads with the rest.
    const closedLate = {
      owner: addressOf(11),
      mint: addressOf(12),
      number: 12,
      phase: SalePhase.Closed,
      closedAt: 1_800_000_500n,
      presaleTotal: 2_000_000_000n,
      depositors: 3,
    };
    const closedEarly = {
      owner: addressOf(13),
      mint: addressOf(14),
      number: 4_000_000_014,
      phase: SalePhase.Closed,
      closedAt: 1_800_000_100n,
      presaleTotal: 1_000_000n,
      depositors: 1,
    };
    const live = {
      owner: addressOf(15),
      mint: addressOf(16),
      number: 16,
      phase: SalePhase.Live,
      closedAt: 1_700_000_000n,
      presaleTotal: 5_000_000n,
      depositors: 2,
    };
    const open = {
      owner: addressOf(17),
      mint: addressOf(18),
      number: 0,
      phase: SalePhase.Open,
    };
    const stub = await rpcStub([
      benchAccount(1, tokenStateData(open)),
      benchAccount(2, tokenStateData(closedLate)),
      benchAccount(3, tokenStateData(closedEarly)),
      benchAccount(4, tokenStateData(live)),
      // Not a token state, and a closed one that another program owns.
      benchAccount(5, ticketData({ depositor: OWNER, mint: MINT, amount: 1n })),
      {
        address: addressOf(6),
        owner: OTHER_PROGRAM,
        data: tokenStateData({ ...closedEarly, owner: addressOf(19) }),
      },
    ]);
    try {
      expect(await listSalesInPhase(stub.url, SalePhase.Closed)).toEqual([
        closedEarly,
        closedLate,
      ]);
      expect(await listSalesInPhase(stub.url, SalePhase.Live)).toEqual([live]);
      expect(await listSalesInPhase(stub.url, SalePhase.Open)).toEqual([
        { ...open, closedAt: 0n, presaleTotal: 0n, depositors: 0 },
      ]);
      // Another program's accounts only when asked for that program.
      expect(
        await listSalesInPhase(stub.url, SalePhase.Closed, OTHER_PROGRAM)
      ).toEqual([{ ...closedEarly, owner: addressOf(19) }]);

      // Each listing: one search for addresses, one direct read of them.
      // The first, which finds a live token, also searches the launch
      // records once for the retired tokens' mints: there are none.
      const searchThenRead: StubMethod[] = [
        "getProgramAccounts",
        "getMultipleAccounts",
      ];
      expect(stub.calls.map((call) => call.method)).toEqual([
        ...searchThenRead,
        "getProgramAccounts",
        ...Array.from({ length: 3 }, () => searchThenRead).flat(),
      ]);
      const [search] = stub.callsOf("getProgramAccounts");
      expect(search.params[0]).toBe(BENCH_PROGRAM_ADDRESS);
      expect(search.params[1]).toMatchObject({
        encoding: "base64",
        commitment: "confirmed",
        // Addresses only: no data comes from the index.
        dataSlice: { offset: 0, length: 0 },
      });
      // Size and discriminator, and nothing that changes: no phase.
      expect(search.params[1].filters).toEqual([
        { dataSize: 152 },
        {
          memcmp: {
            offset: 0,
            bytes: base58Of(tokenStateData(open).subarray(0, 8)),
            encoding: "base58",
          },
        },
      ]);
      const [read] = stub.callsOf("getMultipleAccounts");
      expect([...read.params[0]].sort()).toEqual(
        [1, 2, 3, 4].map(addressOf).sort()
      );
      expect(read.params[1]).toMatchObject({
        encoding: "base64",
        commitment: "confirmed",
      });
    } finally {
      stub.close();
    }
  });

  test("every token's sale, whatever its phase: the open ones first, then by the time of the close; a sale in a phase this client doesn't know is left out", async () => {
    const sale = (
      seed: number,
      phase: SalePhase,
      closedAt: bigint,
      mintSeed = seed + 100
    ) => ({
      owner: addressOf(seed),
      mint: addressOf(mintSeed),
      number: seed,
      phase,
      closedAt,
      presaleTotal: BigInt(seed) * 1_000_000n,
      depositors: seed,
    });
    const openLate = sale(1, SalePhase.Open, 0n, 150);
    const liveOld = sale(2, SalePhase.Live, 1_700_000_000n);
    const closed = sale(3, SalePhase.Closed, 1_800_000_500n);
    const openEarly = sale(4, SalePhase.Open, 0n, 110);
    const liveNew = sale(5, SalePhase.Live, 1_800_000_900n);
    // Closed in the same second as `closed`: in mint order.
    const closedToo = sale(6, SalePhase.Closed, 1_800_000_500n, 101);
    // A state whose phase byte is none this client has a name for.
    const future = tokenStateData(sale(7, SalePhase.Open, 0n));
    future[TOKEN_STATE_PHASE_OFFSET] = 3;
    const stub = await rpcStub([
      ...[openLate, liveOld, closed, openEarly, liveNew, closedToo].map(
        (one, at) => benchAccount(at + 1, tokenStateData(one))
      ),
      benchAccount(7, future),
      // Not a token state, and one that another program owns.
      benchAccount(8, ticketData({ depositor: OWNER, mint: MINT, amount: 1n })),
      {
        address: addressOf(9),
        owner: OTHER_PROGRAM,
        data: tokenStateData(sale(9, SalePhase.Open, 0n)),
      },
    ]);
    try {
      const all = await listSales(stub.url);
      expect(all).toEqual([
        openEarly,
        openLate,
        liveOld,
        closedToo,
        closed,
        liveNew,
      ]);
      // One search for addresses and one direct read of them, as for a
      // phase; and, as live tokens are among them, one search of the
      // launch records for the retired tokens' mints: there are none.
      expect(stub.calls.map((call) => call.method)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
        "getProgramAccounts",
      ]);
      const [search] = stub.callsOf("getProgramAccounts");
      expect(search.params[1].filters).toEqual([
        { dataSize: 152 },
        {
          memcmp: {
            offset: 0,
            bytes: base58Of(future.subarray(0, 8)),
            encoding: "base58",
          },
        },
      ]);
      // The sales in a phase are those of them, in the same order.
      for (const phase of [SalePhase.Open, SalePhase.Closed, SalePhase.Live])
        expect(await listSalesInPhase(stub.url, phase)).toEqual(
          all.filter((one) => one.phase === phase)
        );
      expect(await listSalesInPhase(stub.url, SalePhase.Closed)).toEqual([
        closedToo,
        closed,
      ]);
      // Another program's accounts only when asked for that program.
      expect(await listSales(stub.url, OTHER_PROGRAM)).toEqual([
        sale(9, SalePhase.Open, 0n),
      ]);
    } finally {
      stub.close();
    }
  });

  test("an index that trails its accounts: only what the account itself says now counts", async () => {
    const sale = (seed: number, phase: SalePhase) => ({
      owner: addressOf(seed),
      mint: addressOf(seed + 100),
      number: seed,
      phase,
      closedAt: phase === SalePhase.Open ? 0n : 1_800_000_000n + BigInt(seed),
      presaleTotal: 1_000_000n,
      depositors: 1,
    });
    const wasClosed = (seed: number) =>
      benchAccount(seed, tokenStateData(sale(seed, SalePhase.Closed)));
    const stub = await rpcStub(
      // What the index still lists: five closed sales.
      [1, 2, 3, 4, 5].map(wasClosed),
      {
        accounts: [
          // 1 launched since: live now.
          benchAccount(1, tokenStateData(sale(1, SalePhase.Live))),
          // 2 is still closed.
          wasClosed(2),
          // 3 is gone (closed on a fork); 4 belongs to another program now.
          { ...wasClosed(4), owner: OTHER_PROGRAM },
          // 5 holds something else.
          benchAccount(
            5,
            ticketData({ depositor: OWNER, mint: MINT, amount: 1n })
          ),
          // 6 exists, but the index doesn't list it yet: the next run finds it.
          wasClosed(6),
        ],
      }
    );
    try {
      expect(await listSalesInPhase(stub.url, SalePhase.Closed)).toEqual([
        sale(2, SalePhase.Closed),
      ]);
      expect(await listSalesInPhase(stub.url, SalePhase.Live)).toEqual([
        sale(1, SalePhase.Live),
      ]);
    } finally {
      stub.close();
    }

    // Tickets: the amount as the ticket has it now, not as the index saw it.
    const ticket = (seed: number, amount: bigint) =>
      benchAccount(
        seed,
        ticketData({ depositor: addressOf(seed + 40), mint: MINT, amount })
      );
    const tickets = await rpcStub(
      [ticket(1, 5_000_000n), ticket(2, 0n), ticket(3, 0n)],
      { accounts: [ticket(1, 0n), ticket(3, 3_000_000n)] }
    );
    try {
      // 1 was withdrawn since; 2 was closed since; 3 was deposited into again.
      expect(
        (await listEmptyTickets(tickets.url)).map((empty) => empty.address)
      ).toEqual([addressOf(1)]);
    } finally {
      tickets.close();
    }

    // Deposits, for the leaderboard: every ticket above 0, at what it holds
    // now, with its depositor and mint.
    const deposits = await rpcStub(
      [ticket(1, 5_000_000n), ticket(2, 0n), ticket(3, 0n), ticket(4, 7n)],
      {
        accounts: [ticket(1, 0n), ticket(3, 3_000_000n), ticket(4, 7n)],
      }
    );
    try {
      // 1 was withdrawn since; 2 was closed since; 3 was deposited into
      // again; 4 is as it was.
      expect(await listDeposits(deposits.url)).toEqual([
        { mint: MINT, depositor: addressOf(43), amount: 3_000_000n },
        { mint: MINT, depositor: addressOf(44), amount: 7n },
      ]);
    } finally {
      deposits.close();
    }

    // What waits in a ticket after its payout is no deposit, as on My
    // Portfolio: a refund (all 0xFF), or a refund beside tokens that wait.
    const waiting = (seed: number, seal: Uint8Array) =>
      benchAccount(
        seed,
        ticketData({
          depositor: addressOf(seed + 40),
          mint: MINT,
          amount: 4_000n,
          seal,
        })
      );
    const after = await rpcStub([
      waiting(5, new Uint8Array(32).fill(0xff)),
      waiting(6, tokensWaitingSeal(9n)),
      ticket(7, 8_000n),
    ]);
    try {
      expect(await listDeposits(after.url)).toEqual([
        { mint: MINT, depositor: addressOf(47), amount: 8_000n },
      ]);
    } finally {
      after.close();
    }

    // Launch records: the count as the record has it now.
    const record = (seed: number, unpaidTickets: number) =>
      benchAccount(
        seed,
        launchRecordData({ mint: addressOf(seed + 30), unpaidTickets })
      );
    const records = await rpcStub([record(1, 2), record(2, 0)], {
      accounts: [record(1, 0), record(2, 2)],
    });
    try {
      expect(await listUnpaidLaunches(records.url)).toEqual([
        { mint: addressOf(32), unpaidTickets: 2 },
      ]);
    } finally {
      records.close();
    }
  });

  test("more than 100 accounts are read again 100 at a time", async () => {
    /** 230 distinct addresses, in address order. */
    const many = Array.from({ length: 230 }, (_, i) => {
      const bytes = new Uint8Array(32).fill(7);
      bytes[0] = i >> 8;
      bytes[1] = i & 0xff;
      return getAddressDecoder().decode(bytes);
    });
    const stub = await rpcStub(
      many.map((ticket, i) => ({
        address: ticket,
        owner: BENCH_PROGRAM_ADDRESS,
        // Every third one holds a deposit.
        data: ticketData({
          depositor: addressOf(41),
          mint: MINT,
          amount: i % 3 === 0 ? 1_000_000n : 0n,
        }),
      }))
    );
    try {
      const empty = await listEmptyTickets(stub.url);
      expect(empty.map((ticket) => ticket.address).sort()).toEqual(
        many.filter((_, i) => i % 3 !== 0).sort()
      );
      expect(stub.callsOf("getProgramAccounts")).toHaveLength(1);
      const reads = stub.callsOf("getMultipleAccounts");
      expect(reads.map((read) => read.params[0].length)).toEqual([
        100, 100, 30,
      ]);
      // Every candidate is read, exactly once.
      expect(reads.flatMap((read) => read.params[0]).sort()).toEqual(
        [...many].sort()
      );
    } finally {
      stub.close();
    }
  });

  test("the live tokens whose launch record still counts unpaid tickets, in mint order", async () => {
    const stub = await rpcStub([
      benchAccount(
        1,
        launchRecordData({ mint: addressOf(33), unpaidTickets: 4 })
      ),
      benchAccount(
        2,
        launchRecordData({ mint: addressOf(31), unpaidTickets: 0 })
      ),
      benchAccount(
        3,
        launchRecordData({ mint: addressOf(32), unpaidTickets: 1 })
      ),
      benchAccount(
        4,
        tokenStateData({ owner: OWNER, mint: MINT, phase: SalePhase.Live })
      ),
    ]);
    try {
      expect(await listUnpaidLaunches(stub.url)).toEqual([
        { mint: addressOf(32), unpaidTickets: 1 },
        { mint: addressOf(33), unpaidTickets: 4 },
      ]);
      const [search] = stub.callsOf("getProgramAccounts");
      expect(search.params[1].commitment).toBe("confirmed");
      // The launch records, by size and discriminator.
      expect(search.params[1].filters).toEqual([
        { dataSize: 191 },
        {
          memcmp: {
            offset: 0,
            bytes: base58Of(
              launchRecordData({ mint: MINT, unpaidTickets: 0 }).subarray(0, 8)
            ),
            encoding: "base58",
          },
        },
      ]);
      const [read] = stub.callsOf("getMultipleAccounts");
      expect([...read.params[0]].sort()).toEqual(
        [1, 2, 3].map(addressOf).sort()
      );
      expect(read.params[1].commitment).toBe("confirmed");
    } finally {
      stub.close();
    }
  });

  test("the empty tickets of every token, in address order", async () => {
    const stub = await rpcStub([
      benchAccount(
        3,
        ticketData({
          depositor: addressOf(41),
          mint: addressOf(51),
          amount: 0n,
          lastApprovalExpiresAt: 1_800_000_777n,
        })
      ),
      benchAccount(
        1,
        ticketData({
          depositor: addressOf(42),
          mint: addressOf(52),
          amount: 0n,
        })
      ),
      benchAccount(
        2,
        ticketData({
          depositor: addressOf(43),
          mint: addressOf(51),
          amount: 1_000_000n,
        })
      ),
      // A deposit whose low bytes are zero isn't empty.
      benchAccount(
        4,
        ticketData({
          depositor: addressOf(44),
          mint: addressOf(51),
          amount: 1n << 56n,
        })
      ),
    ]);
    try {
      expect(await listEmptyTickets(stub.url)).toEqual([
        {
          address: addressOf(1),
          mint: addressOf(52),
          depositor: addressOf(42),
          lastApprovalExpiresAt: 1_800_000_000n,
        },
        {
          address: addressOf(3),
          mint: addressOf(51),
          depositor: addressOf(41),
          lastApprovalExpiresAt: 1_800_000_777n,
        },
      ]);
      const [search] = stub.callsOf("getProgramAccounts");
      expect(search.params[1].commitment).toBe("confirmed");
      // Every ticket, by size and discriminator: the amount isn't filtered for.
      expect(search.params[1].filters).toEqual([
        { dataSize: 121 },
        {
          memcmp: {
            offset: 0,
            bytes: base58Of(
              ticketData({ depositor: OWNER, mint: MINT, amount: 0n }).subarray(
                0,
                8
              )
            ),
            encoding: "base58",
          },
        },
      ]);
      expect(stub.callsOf("getMultipleAccounts")).toHaveLength(1);
    } finally {
      stub.close();
    }
  });

  test("a mint's unpaid tickets: those of its sale that hold a deposit, in address order", async () => {
    const stub = await rpcStub([
      benchAccount(
        9,
        ticketData({ depositor: addressOf(61), mint: MINT, amount: 7_000_000n })
      ),
      benchAccount(
        8,
        ticketData({ depositor: addressOf(62), mint: MINT, amount: 0n })
      ),
      benchAccount(
        7,
        ticketData({ depositor: addressOf(63), mint: MINT, amount: 5_000_000n })
      ),
      benchAccount(
        6,
        ticketData({
          depositor: addressOf(61),
          mint: addressOf(53),
          amount: 9_000_000n,
        })
      ),
    ]);
    try {
      expect(await listUnpaidTickets(stub.url, MINT)).toEqual([
        {
          address: addressOf(7),
          depositor: addressOf(63),
          amount: 5_000_000n,
          seal: new Uint8Array(32),
        },
        {
          address: addressOf(9),
          depositor: addressOf(61),
          amount: 7_000_000n,
          seal: new Uint8Array(32),
        },
      ]);
    } finally {
      stub.close();
    }
  });

  test("the payouts' order: an address's 32 bytes, not its base58 text", () => {
    // 43 "z"s are 58^43 - 1, the largest address of 43 characters; "2" and
    // 43 "1"s are 58^43, the smallest of 44. As text they sort the other way.
    const below = address("z".repeat(43));
    const above = address(`2${"1".repeat(43)}`);
    expect(below < above).toBe(false);
    expect(compareAddresses(below, above)).toBeLessThan(0);
    expect(compareAddresses(above, below)).toBeGreaterThan(0);
    expect(compareAddresses(below, below)).toBe(0);
    // A leading zero byte is a "1" of its own: still the smallest bytes.
    const zero = getAddressDecoder().decode(
      Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 0 : 255))
    );
    const items = [above, zero, below].map((at) => ({ at }));
    expect(
      inAddressOrder(items, (item) => item.at).map((item) => item.at)
    ).toEqual([zero, below, above]);
    // A copy: what was given stays as it was.
    expect(items.map((item) => item.at)).toEqual([above, zero, below]);
  });

  test("a mint's unpaid tickets come in the byte order of their addresses", async () => {
    const below = address("z".repeat(43));
    const above = address(`2${"1".repeat(43)}`);
    const stub = await rpcStub(
      [above, below].map((at, i) => ({
        address: at,
        owner: BENCH_PROGRAM_ADDRESS,
        data: ticketData({
          depositor: addressOf(70 + i),
          mint: MINT,
          amount: 1_000_000n,
        }),
      }))
    );
    try {
      expect(
        (await listUnpaidTickets(stub.url, MINT)).map(
          (ticket) => ticket.address
        )
      ).toEqual([below, above]);
    } finally {
      stub.close();
    }
  });

  test("a ticket whose tokens wait (H-04) is no empty ticket, whatever its amount: it is kept for their claim", async () => {
    const stub = await rpcStub([
      benchAccount(
        1,
        ticketData({ depositor: addressOf(41), mint: MINT, amount: 0n })
      ),
      // Tokens wait, nothing beside them.
      benchAccount(
        2,
        ticketData({
          depositor: addressOf(42),
          mint: MINT,
          amount: 0n,
          seal: tokensWaitingSeal(2_687_000_000n),
        })
      ),
      // A refund waits beside them: not empty either.
      benchAccount(
        3,
        ticketData({
          depositor: addressOf(43),
          mint: MINT,
          amount: 5_000n,
          seal: tokensWaitingSeal(1n),
        })
      ),
    ]);
    try {
      expect(
        (await listEmptyTickets(stub.url)).map((ticket) => ticket.address)
      ).toEqual([addressOf(1)]);
    } finally {
      stub.close();
    }
  });

  test("the waiting tokens (H-04): found by the seal's prefix of 24 bytes of 0xFE at offset 89, each read again, in the byte order of their addresses, with the refund beside them", async () => {
    const below = address("z".repeat(43));
    const above = address(`2${"1".repeat(43)}`);
    const index = [
      { address: above, seal: tokensWaitingSeal(2_687n), amount: 0n },
      { address: below, seal: tokensWaitingSeal(9n), amount: 3_000n },
      // The index still has their tokens waiting; claimed since, the
      // ticket keeps the refund beside them alone.
      { address: addressOf(7), seal: tokensWaitingSeal(4n), amount: 5_000n },
      // The index has them waiting, the account holds an order now.
      { address: addressOf(8), seal: tokensWaitingSeal(1n), amount: 2_000n },
    ].map((ticket, i) => ({
      address: ticket.address,
      owner: BENCH_PROGRAM_ADDRESS,
      data: ticketData({
        depositor: addressOf(90 + i),
        mint: MINT,
        amount: ticket.amount,
        seal: ticket.seal,
      }),
    }));
    const now = index.map((account) =>
      account.address === addressOf(7) || account.address === addressOf(8)
        ? {
            ...account,
            data: ticketData({
              depositor: addressOf(92),
              mint: MINT,
              amount: 5_000n,
              seal:
                account.address === addressOf(7)
                  ? new Uint8Array(32).fill(0xff)
                  : new Uint8Array(32).fill(3),
            }),
          }
        : account
    );
    const stub = await rpcStub(index, { accounts: now });
    try {
      expect(await listWaitingTokens(stub.url)).toEqual([
        {
          address: below,
          mint: MINT,
          depositor: addressOf(91),
          tokens: 9n,
          refund: 3_000n,
        },
        {
          address: above,
          mint: MINT,
          depositor: addressOf(90),
          tokens: 2_687n,
          refund: 0n,
        },
      ]);
      const searches = stub.callsOf("getProgramAccounts");
      expect(searches.map((call) => call.params[1].filters.at(-1))).toEqual([
        {
          memcmp: {
            offset: 89,
            bytes: base58Of(new Uint8Array(24).fill(0xfe)),
            encoding: "base58",
          },
        },
      ]);
    } finally {
      stub.close();
    }
  });

  test("the waiting refunds: beside tokens that were paid (all 0xFF) or beside tokens that wait (the 0xFE prefix), found by the seal at offset 89, each read again, a refund above 0 only", async () => {
    const refundWaiting = new Uint8Array(32).fill(0xff);
    const below = address("z".repeat(43));
    const above = address(`2${"1".repeat(43)}`);
    const index = [
      { address: above, seal: refundWaiting, amount: 7_000n },
      { address: below, seal: tokensWaitingSeal(9n), amount: 3_000n },
      // Tokens wait, no refund beside them: no refund to pay.
      { address: addressOf(5), seal: tokensWaitingSeal(9n), amount: 0n },
      // An order's seal: no refund waits.
      { address: addressOf(6), seal: new Uint8Array(32).fill(3), amount: 1n },
      // The index still has it waiting, the account was paid since.
      { address: addressOf(7), seal: refundWaiting, amount: 4_000n },
      // The index has it waiting, the account holds an order now.
      { address: addressOf(8), seal: tokensWaitingSeal(1n), amount: 2_000n },
    ].map((ticket, i) => ({
      address: ticket.address,
      owner: BENCH_PROGRAM_ADDRESS,
      data: ticketData({
        depositor: addressOf(80 + i),
        mint: MINT,
        amount: ticket.amount,
        seal: ticket.seal,
      }),
    }));
    const now = index.map((account) =>
      account.address === addressOf(7) || account.address === addressOf(8)
        ? {
            ...account,
            data: ticketData({
              depositor: addressOf(84),
              mint: MINT,
              amount: account.address === addressOf(7) ? 0n : 6_000n,
              seal: new Uint8Array(32).fill(3),
            }),
          }
        : account
    );
    const stub = await rpcStub(index, { accounts: now });
    try {
      expect(await listWaitingRefunds(stub.url)).toEqual([
        {
          address: below,
          mint: MINT,
          depositor: addressOf(81),
          amount: 3_000n,
        },
        {
          address: above,
          mint: MINT,
          depositor: addressOf(80),
          amount: 7_000n,
        },
      ]);
      // Two searches, by the seal's two states at offset 89.
      const searches = stub.callsOf("getProgramAccounts");
      expect(searches.map((call) => call.params[1].filters.at(-1))).toEqual([
        {
          memcmp: {
            offset: 89,
            bytes: base58Of(refundWaiting),
            encoding: "base58",
          },
        },
        {
          memcmp: {
            offset: 89,
            bytes: base58Of(new Uint8Array(24).fill(0xfe)),
            encoding: "base58",
          },
        },
      ]);
    } finally {
      stub.close();
    }
  });

  test("a mint's unpaid tickets through a sender: the search and every read of what it found go out through it, one after the other", async () => {
    /** 130 tickets of the mint, every second one holding a deposit. */
    const many = Array.from({ length: 130 }, (_, i) => {
      const bytes = new Uint8Array(32).fill(9);
      bytes[0] = i >> 8;
      bytes[1] = i & 0xff;
      return getAddressDecoder().decode(bytes);
    });
    const stub = await rpcStub(
      many.map((ticket, i) => ({
        address: ticket,
        owner: BENCH_PROGRAM_ADDRESS,
        data: ticketData({
          depositor: addressOf(41),
          mint: MINT,
          amount: i % 2 === 0 ? 1_000_000n : 0n,
        }),
      }))
    );
    try {
      /** What the node had been asked when each request was handed over. */
      const handedOver: number[] = [];
      const signals: AbortSignal[] = [];
      let underWay = 0;
      const send: PacedSender = async (request) => {
        // One at a time: the next is handed over once the last was answered.
        expect(underWay).toBe(0);
        underWay += 1;
        handedOver.push(stub.calls.length);
        const controller = new AbortController();
        signals.push(controller.signal);
        try {
          return await request(controller.signal);
        } finally {
          underWay -= 1;
        }
      };
      const tickets = await listUnpaidTickets(
        stub.url,
        MINT,
        BENCH_PROGRAM_ADDRESS,
        send
      );
      expect(tickets).toHaveLength(65);
      // The search, then 100 and 30 of what it found: three requests, each
      // through the sender, and none past it.
      expect(stub.calls.map((call) => call.method)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
        "getMultipleAccounts",
      ]);
      expect(handedOver).toEqual([0, 1, 2]);
      expect(signals).toHaveLength(3);
      // The same list as without one.
      expect(await listUnpaidTickets(stub.url, MINT)).toEqual(tickets);
      expect(handedOver).toHaveLength(3);

      // A sender that sends nothing: nothing is asked, and no list comes back.
      const before = stub.calls.length;
      await expect(
        listUnpaidTickets(stub.url, MINT, BENCH_PROGRAM_ADDRESS, () =>
          Promise.reject(new Error("The line is closed"))
        )
      ).rejects.toThrow("The line is closed");
      expect(stub.calls).toHaveLength(before);
      // One that gives up after the search: the reads aren't sent.
      let sent = 0;
      await expect(
        listUnpaidTickets(stub.url, MINT, BENCH_PROGRAM_ADDRESS, (request) =>
          sent++ === 0
            ? request(new AbortController().signal)
            : Promise.reject(new Error("The read's time is up"))
        )
      ).rejects.toThrow("The read's time is up");
      expect(stub.calls.slice(before).map((call) => call.method)).toEqual([
        "getProgramAccounts",
      ]);
    } finally {
      stub.close();
    }
  });

  test("a request the sender gives up is ended: its signal reaches the node's connection", async () => {
    // A node that never answers.
    const server = createServer(() => {});
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const controller = new AbortController();
      const read = listUnpaidTickets(
        `http://127.0.0.1:${port}`,
        MINT,
        BENCH_PROGRAM_ADDRESS,
        (request) => request(controller.signal)
      );
      const outcome = read.then(
        () => "answered",
        () => "given up"
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort();
      expect(await outcome).toBe("given up");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a node that refuses the search or the read: the lists reject rather than come back short", async () => {
    const some = [
      benchAccount(
        1,
        tokenStateData({ owner: OWNER, mint: MINT, phase: SalePhase.Closed })
      ),
      benchAccount(2, launchRecordData({ mint: MINT, unpaidTickets: 1 })),
      benchAccount(3, ticketData({ depositor: OWNER, mint: MINT, amount: 0n })),
    ];
    for (const fail of ["getProgramAccounts", "getMultipleAccounts"] as const) {
      const stub = await rpcStub(some, { fail });
      try {
        await expect(listUnpaidLaunches(stub.url)).rejects.toThrow();
        await expect(listEmptyTickets(stub.url)).rejects.toThrow();
        await expect(
          listSalesInPhase(stub.url, SalePhase.Closed)
        ).rejects.toThrow();
        await expect(listSales(stub.url)).rejects.toThrow();
        await expect(listUnpaidTickets(stub.url, MINT)).rejects.toThrow();
      } finally {
        stub.close();
      }
    }
  });
});

describe("the retired tokens: left out of every list, at one root", () => {
  /** Token `seed`'s state, in `phase`; its mint is `addressOf(seed + 50)`. */
  const stateOf = (seed: number, phase: SalePhase) =>
    benchAccount(
      seed,
      tokenStateData({
        owner: addressOf(seed + 100),
        mint: addressOf(seed + 50),
        number: seed,
        phase,
      })
    );
  /** Token `seed`'s launch record, naming `amm`. */
  const recordOf = (seed: number, amm: number) =>
    benchAccount(
      seed + 10,
      launchRecordData({ mint: addressOf(seed + 50), unpaidTickets: 0, amm })
    );
  /** 0, the AMM Bench left: what devnet's retired tokens' launch records name. */
  const RETIRED_AMM = 0;

  test("a live token whose launch record doesn't name DLMM Pro is left out of the sales and the live tokens; an open or a closed sale never is", async () => {
    const stub = await rpcStub([
      stateOf(1, SalePhase.Live),
      recordOf(1, AMM_DLMM_PRO),
      stateOf(2, SalePhase.Live),
      recordOf(2, RETIRED_AMM),
      // A byte the program never writes: no venue either.
      stateOf(3, SalePhase.Live),
      recordOf(3, 2),
      // An open and a closed sale whose mints a record of another AMM
      // names (the chain holds no such thing): listed all the same.
      stateOf(4, SalePhase.Closed),
      recordOf(4, RETIRED_AMM),
      stateOf(5, SalePhase.Open),
      recordOf(5, RETIRED_AMM),
    ]);
    try {
      const mints = (sales: { mint: Address }[]) =>
        sales.map(({ mint }) => mint).sort();
      expect(mints(await listSales(stub.url))).toEqual(
        [addressOf(51), addressOf(54), addressOf(55)].sort()
      );
      expect(mints(await listSalesInPhase(stub.url, SalePhase.Live))).toEqual([
        addressOf(51),
      ]);
      expect(await listRetiredMints(stub.url)).toEqual(
        new Set([addressOf(52), addressOf(53), addressOf(54), addressOf(55)])
      );
    } finally {
      stub.close();
    }
  });

  test("one scan of the launch records, kept for the process: later lists don't scan again; a scan that fails isn't kept", async () => {
    const options: { fail?: StubMethod } = { fail: "getProgramAccounts" };
    const stub = await rpcStub(
      [
        stateOf(1, SalePhase.Live),
        recordOf(1, AMM_DLMM_PRO),
        stateOf(2, SalePhase.Live),
        recordOf(2, RETIRED_AMM),
      ],
      options
    );
    try {
      await expect(listRetiredMints(stub.url)).rejects.toThrow();
      // The node answers again: the scan is made again.
      options.fail = undefined;
      expect(await listRetiredMints(stub.url)).toEqual(
        new Set([addressOf(52)])
      );
      const scanned = stub.calls.length;
      expect(await listRetiredMints(stub.url)).toEqual(
        new Set([addressOf(52)])
      );
      expect(stub.calls).toHaveLength(scanned);
      // A list of the sales takes the scan that is kept: its own search
      // and read, nothing of the launch records.
      expect((await listSales(stub.url)).map(({ mint }) => mint)).toEqual([
        addressOf(51),
      ]);
      expect(stub.calls.slice(scanned).map((call) => call.method)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
      ]);
      // Kept per program: another program's are scanned on their own.
      expect(await listRetiredMints(stub.url, OTHER_PROGRAM)).toEqual(
        new Set()
      );
      expect(stub.calls.length).toBeGreaterThan(scanned + 2);
    } finally {
      stub.close();
    }
  });

  test("a list without a live token doesn't scan the launch records at all", async () => {
    const stub = await rpcStub([
      stateOf(1, SalePhase.Open),
      stateOf(2, SalePhase.Closed),
      recordOf(2, RETIRED_AMM),
    ]);
    try {
      expect(await listSales(stub.url)).toHaveLength(2);
      expect(stub.calls.map((call) => call.method)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
      ]);
    } finally {
      stub.close();
    }
  });
});

describe("the retired tokens: the jobs take their live tokens from the same root", () => {
  test("the index jobs and the settle job list no retired token, and the index job learns which tokens are retired", async () => {
    const stateOf = (seed: number, phase: SalePhase) =>
      benchAccount(
        seed,
        tokenStateData({
          owner: addressOf(seed + 100),
          mint: addressOf(seed + 50),
          number: seed,
          phase,
          closedAt: 1_800_000_000n + BigInt(seed),
        })
      );
    const recordOf = (seed: number, amm: number) =>
      benchAccount(
        seed + 10,
        launchRecordData({ mint: addressOf(seed + 50), unpaidTickets: 0, amm })
      );
    const stub = await rpcStub([
      stateOf(1, SalePhase.Live),
      recordOf(1, AMM_DLMM_PRO),
      // Retired: its launch record names the AMM Bench left (0).
      stateOf(2, SalePhase.Live),
      recordOf(2, 0),
      stateOf(3, SalePhase.Closed),
    ]);
    try {
      const print = () => {};
      const tokens = createIndexDependencies({
        rpcUrl: stub.url,
        store: createMemoryTokenEventStore(),
        print,
      });
      expect((await tokens.listLiveTokens()).map(({ mint }) => mint)).toEqual([
        addressOf(51),
      ]);
      expect(await tokens.retiredMints()).toEqual(new Set([addressOf(52)]));
      const holders = createIndexHoldersDependencies({
        rpcUrl: stub.url,
        print,
      });
      expect((await holders.listLiveTokens()).map(({ mint }) => mint)).toEqual([
        addressOf(51),
      ]);
      const settle = await createSettleDependencies({
        rpcUrl: stub.url,
        benchPayer: await testPayer(),
        print,
      });
      expect((await settle.listLiveTokens()).map(({ mint }) => mint)).toEqual([
        addressOf(51),
      ]);
      // A closed sale is never left out.
      expect((await settle.listClosedSales()).map(({ mint }) => mint)).toEqual([
        addressOf(53),
      ]);
    } finally {
      stub.close();
    }
  });
});
