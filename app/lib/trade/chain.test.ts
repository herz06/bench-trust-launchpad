import { describe, expect, spyOn, test } from "bun:test";
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findTokenNumberPda,
  findTokenStatePda,
  getGlobalEncoder,
  getLaunchRecordEncoder,
  getTokenNumberEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import { CLEAR_STANDING } from "../chain/token-account";
import {
  CIRCUIT_BREAKER_DISCRIMINATOR,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  createTradeChainReader,
  loadTradeState,
  loadTreasury,
  TRADE_READ_TIMEOUT_MS,
  type TradeChainAccount,
  type TradeChainReader,
} from "./chain";
import { findReferralAccount } from "./referral";
import { RECORDED_TRADES, recordedPoolAs } from "./test-dlmm-pools";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
/** The member's two token accounts: any two addresses do, the reader is asked for exactly these. */
const TOKENS = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const WSOL = "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck" as Address;
const POOL = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;

/**
 * A Bench pool of DLMM Pro as the program's own test recorded it, after
 * buys and sales and before a buy for 300 SOL (dlmm.vectors.json), under
 * an address of this file's own (test-dlmm-pools.ts: recordedPoolAs): the
 * pool account and the two tick arrays of its range.
 */
const recorded = await recordedPoolAs(RECORDED_TRADES[10], POOL);
const MINT = recorded.mint;
const FLOOR = recorded.floorTickArray;
const TOP = recorded.topTickArray;

function tokenAccount(fields: {
  mint: Address;
  owner: Address;
  amount?: bigint;
  state?: number;
  size?: number;
  program?: Address;
  /** A delegate (the Token program's Approve), at its COption. */
  delegate?: Address;
  /** A close authority, at its COption. */
  closeAuthority?: Address;
}): TradeChainAccount {
  const data = new Uint8Array(fields.size ?? 165);
  const key = getAddressEncoder();
  data.set(key.encode(fields.mint), 0);
  data.set(key.encode(fields.owner), 32);
  new DataView(data.buffer).setBigUint64(64, fields.amount ?? 0n, true);
  if (data.length > 108) data[108] = fields.state ?? 1;
  if (fields.delegate) {
    data[72] = 1;
    data.set(key.encode(fields.delegate), 76);
  }
  if (fields.closeAuthority) {
    data[129] = 1;
    data.set(key.encode(fields.closeAuthority), 133);
  }
  return {
    owner: fields.program ?? TOKEN_PROGRAM_ADDRESS,
    lamports: 2_039_280n,
    data,
  };
}

/** A reader over a map of accounts, which writes down what it was asked. */
function chain(accounts: Record<string, TradeChainAccount | null>) {
  const asked: Address[][] = [];
  const reader: TradeChainReader = {
    async accounts(addresses) {
      asked.push([...addresses]);
      return addresses.map((address) => accounts[address] ?? null);
    },
    async latestBlockhash() {
      throw new Error("not asked for here");
    },
    async minimumBalance() {
      throw new Error("not asked for here");
    },
  };
  return { reader, asked };
}

const dlmm = (data: Uint8Array): TradeChainAccount => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  lamports: 7_000_000n,
  data,
});
const poolAccount = dlmm(recorded.data.pool);
const floorAccount = dlmm(recorded.data.floorTickArray);
const topAccount = dlmm(recorded.data.topTickArray);
const walletAccount: TradeChainAccount = {
  owner: SYSTEM_PROGRAM,
  lamports: 1_500_000_000n,
  data: new Uint8Array(0),
};
const member = { wallet: WALLET, tokens: TOKENS, wsol: WSOL };

/** The token's number, and the account the program keeps under it: where it lives, and the account. */
const NUMBER = 12;
const [NUMBER_RECORD] = await findTokenNumberPda(
  { number: NUMBER },
  { programAddress: BENCH_PROGRAM_ADDRESS }
);
function numberRecord(mint: Address = MINT): TradeChainAccount {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 1_180_000n,
    data: Uint8Array.from(getTokenNumberEncoder().encode({ mint, bump: 255 })),
  };
}
const numberAccount = numberRecord();

/** The launch record Bench's program wrote for `mint`: where it lives, and the account. */
const [RECORD] = await getProgramDerivedAddress({
  programAddress: BENCH_PROGRAM_ADDRESS,
  seeds: [LAUNCH_SEED, getAddressEncoder().encode(MINT)],
});
function launchRecord(
  fields: { mint?: Address; pool?: Address; amm?: number } = {}
): TradeChainAccount {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 2_018_400n,
    data: Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint: fields.mint ?? MINT,
        pool: fields.pool ?? POOL,
        position: OTHER,
        launchedAt: 1_762_800_000n,
        tokensBought: 795_000_000_000n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 254,
        positionNftMintBump: 253,
        restartPending: false,
        pulls: 0,
        lastPullAt: 0n,
        amm: fields.amm ?? AMM_DLMM_PRO,
        filledTotal: 0n,
        parkedTokens: 0n,
        reserved: new Uint8Array(34),
      })
    ),
  };
}
const recordAccount = launchRecord();

/** The token state of the member's wallet: where it lives, and the account. */
const [OWN_STATE] = await findTokenStatePda(
  { owner: WALLET },
  { programAddress: BENCH_PROGRAM_ADDRESS }
);
function tokenState(fields: { owner: Address; mint: Address }) {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 1_600_000n,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        owner: fields.owner,
        mint: fields.mint,
        number: 9,
        phase: SalePhase.Live,
        createdAt: 1_762_700_000n,
        bump: 255,
        tokenVaultBump: 254,
        saleVaultBump: 253,
        presaleTotal: 0n,
        depositors: 0,
        closedAt: 0n,
        reopenedAt: 0n,
        reserved: new Uint8Array(36),
      })
    ),
  } satisfies TradeChainAccount;
}

/**
 * The state for a chain that holds the pool, the two tick arrays of its
 * range, its launch record and the number's record besides `accounts`.
 */
function load(
  accounts: Record<string, TradeChainAccount | null>,
  input: Partial<Parameters<typeof loadTradeState>[1]> = {}
) {
  const { reader, asked } = chain({
    [POOL]: poolAccount,
    [FLOOR]: floorAccount,
    [TOP]: topAccount,
    [NUMBER_RECORD]: numberAccount,
    [RECORD]: recordAccount,
    ...accounts,
  });
  const state = loadTradeState(reader, {
    programId: BENCH_PROGRAM_ADDRESS,
    number: NUMBER,
    mint: MINT,
    pool: POOL,
    member,
    treasury: null,
    ...input,
  });
  return { state, asked };
}

// The trade box learns which two tick arrays to read beside a DLMM Pro pool
// from the pool account itself, on its first read of the pool, and keeps
// them (chain.ts). Read once here, so that every test below sees a later
// read: one request. The first read, in two: chain.dlmm.test.ts.
if (!(await load({}, { member: null }).state))
  throw new Error("The recorded pool doesn't read as the token's");

describe("the treasury in Bench's settings", () => {
  const settings = async (treasury: Address) => {
    const [address] = await findGlobalPda({
      programAddress: BENCH_PROGRAM_ADDRESS,
    });
    const data = Uint8Array.from(
      getGlobalEncoder().encode({
        admin: OTHER,
        passkeyOriginLen: 0,
        passkeyOrigin: new Uint8Array(64),
        bump: 255,
        benchPayer: OTHER,
        approvalSigner: OTHER,
        launchesOpen: true,
        templateFrozen: false,
        retired: new Uint8Array(76),
        treasury,
        benchFeesBump: 254,
        // No payer waits to confirm: unset reads as the zero address.
        pendingBenchPayer: SYSTEM_PROGRAM,
        // No admin waits to confirm either.
        pendingAdmin: SYSTEM_PROGRAM,
        retiredSwitch: 0,
        reserved: new Uint8Array(16),
      })
    );
    return { address, data };
  };

  test("the one the admin set; none while it is unset", async () => {
    const set = await settings(TREASURY);
    const { reader, asked } = chain({
      [set.address]: {
        owner: BENCH_PROGRAM_ADDRESS,
        lamports: 1n,
        data: set.data,
      },
    });
    expect(await loadTreasury(reader, BENCH_PROGRAM_ADDRESS)).toBe(TREASURY);
    // One request, for the settings account alone.
    expect(asked).toEqual([[set.address]]);

    const unset = await settings(SYSTEM_PROGRAM);
    expect(
      await loadTreasury(
        chain({
          [unset.address]: {
            owner: BENCH_PROGRAM_ADDRESS,
            lamports: 1n,
            data: unset.data,
          },
        }).reader,
        BENCH_PROGRAM_ADDRESS
      )
    ).toBeNull();
  });

  test("none if the settings aren't there or aren't the program's own", async () => {
    const { address, data } = await settings(TREASURY);
    const broken: Array<TradeChainAccount | null> = [
      null,
      { owner: OTHER, lamports: 1n, data },
      { owner: BENCH_PROGRAM_ADDRESS, lamports: 1n, data: data.slice(1) },
      {
        owner: BENCH_PROGRAM_ADDRESS,
        lamports: 1n,
        data: Uint8Array.from(data, (byte, i) => (i === 0 ? byte ^ 1 : byte)),
      },
    ];
    for (const account of broken)
      expect(
        await loadTreasury(
          chain({ [address]: account }).reader,
          BENCH_PROGRAM_ADDRESS
        )
      ).toBeNull();
  });
});

describe("what a trade is worked out from", () => {
  test("the pool with the program's two records of the token, the wallet, the member's accounts and the referral account, in one request", async () => {
    const referral = await findReferralAccount(TREASURY);
    const { state, asked } = load(
      {
        [WALLET]: walletAccount,
        [TOKENS]: tokenAccount({ mint: MINT, owner: WALLET, amount: 123_456n }),
        [referral]: tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }),
      },
      { treasury: TREASURY }
    );
    const loaded = await state;
    expect(asked).toEqual([
      [
        POOL,
        NUMBER_RECORD,
        RECORD,
        FLOOR,
        TOP,
        WALLET,
        TOKENS,
        WSOL,
        OWN_STATE,
        referral,
        // Meteora's switch over the whole of DLMM Pro.
        DLMM_POOL_AUTHORITY_ADDRESS,
      ],
    ]);
    expect(loaded?.pool).toEqual(recorded.read);
    expect(loaded?.member).toEqual({
      walletLamports: 1_500_000_000n,
      walletPlain: true,
      holding: 123_456n,
      hasTokenAccount: true,
      sellFrom: TOKENS,
      sellFromClosable: true,
      buyInto: null,
      tokenAccount: CLEAR_STANDING,
      wsolAccount: CLEAR_STANDING,
      delegated: [],
      ownsToken: false,
    });
    expect(loaded?.referralAccount).toBe(referral);
  });

  test("a visitor: the pool and the program's two records alone", async () => {
    const { state, asked } = load({}, { member: null });
    expect(await state).toEqual({
      // Where the token trades, as its launch record says: on DLMM Pro.
      venue: { amm: "dlmm", mint: MINT, pool: POOL },
      pool: recorded.read,
      member: null,
      referralAccount: null,
    });
    expect(asked).toEqual([
      [POOL, NUMBER_RECORD, RECORD, FLOOR, TOP, DLMM_POOL_AUTHORITY_ADDRESS],
    ]);
  });

  test("a member who has never traded: no accounts, nothing held, an empty wallet", async () => {
    expect((await load({}).state)?.member).toEqual({
      walletLamports: 0n,
      // Nothing at the address: a payment would make a plain wallet there.
      walletPlain: true,
      holding: 0n,
      hasTokenAccount: false,
      sellFrom: TOKENS,
      sellFromClosable: true,
      buyInto: null,
      tokenAccount: CLEAR_STANDING,
      wsolAccount: CLEAR_STANDING,
      delegated: [],
      ownsToken: false,
    });
  });

  test("an account at the member's address counts only if it is their token account for this mint", async () => {
    const not: TradeChainAccount[] = [
      tokenAccount({ mint: OTHER, owner: WALLET, amount: 5n }),
      tokenAccount({ mint: MINT, owner: OTHER, amount: 5n }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 5n, state: 0 }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 5n, state: 2 }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 5n, size: 170 }),
      tokenAccount({
        mint: MINT,
        owner: WALLET,
        amount: 5n,
        program: TOKEN_2022_PROGRAM_ADDRESS,
      }),
      walletAccount,
    ];
    for (const account of not) {
      const loaded = await load({ [TOKENS]: account }).state;
      expect(loaded?.member?.holding).toBe(0n);
      expect(loaded?.member?.hasTokenAccount).toBe(false);
    }
  });

  test("a wallet that isn't plain any more: given to another program, given data, or made a nonce account (the second review's H-23)", async () => {
    const plain = async (account: TradeChainAccount | null) =>
      (await load({ [WALLET]: account }).state)?.member?.walletPlain;
    expect(await plain(walletAccount)).toBe(true);
    expect(await plain(null)).toBe(true);
    expect(await plain({ ...walletAccount, owner: OTHER })).toBe(false);
    // A nonce account: the System Program's, with its 80 bytes of data.
    expect(await plain({ ...walletAccount, data: new Uint8Array(80) })).toBe(
      false
    );
    expect(await plain({ ...walletAccount, data: new Uint8Array(1) })).toBe(
      false
    );
  });

  test("what stands on the member's two accounts: a delegate, a close authority, an account another wallet holds (the second review's H-04)", async () => {
    const standing = async (accounts: Record<string, TradeChainAccount>) =>
      (await load(accounts).state)?.member;
    // A delegate on the token's account: it still holds the tokens, and
    // Revoke takes the delegate back.
    const delegated = await standing({
      [TOKENS]: tokenAccount({
        mint: MINT,
        owner: WALLET,
        amount: 7n,
        delegate: OTHER,
      }),
    });
    expect(delegated?.holding).toBe(7n);
    expect(delegated?.tokenAccount).toEqual({
      ...CLEAR_STANDING,
      delegate: OTHER,
    });
    expect(delegated?.delegated).toEqual([TOKENS]);
    // A close authority on it: only its holder can take it back, so it
    // isn't Revoke's.
    const closable = await standing({
      [TOKENS]: tokenAccount({
        mint: MINT,
        owner: WALLET,
        closeAuthority: OTHER,
      }),
    });
    expect(closable?.tokenAccount).toEqual({
      ...CLEAR_STANDING,
      closeAuthority: OTHER,
    });
    expect(closable?.delegated).toEqual([]);
    // Handed to another wallet: nothing of it is the member's.
    const away = await standing({
      [TOKENS]: tokenAccount({ mint: MINT, owner: OTHER, amount: 9n }),
    });
    expect(away?.holding).toBe(0n);
    expect(away?.hasTokenAccount).toBe(false);
    expect(away?.tokenAccount).toEqual({ ...CLEAR_STANDING, handedAway: true });
    // The wrapped-SOL account: a delegate is revoked with the token's; a
    // close authority on it is only said.
    const wrapped = await standing({
      [TOKENS]: tokenAccount({ mint: MINT, owner: WALLET, delegate: OTHER }),
      [WSOL]: tokenAccount({
        mint: WSOL_MINT_ADDRESS,
        owner: WALLET,
        delegate: OTHER,
        closeAuthority: OTHER,
      }),
    });
    expect(wrapped?.wsolAccount).toEqual({
      delegate: OTHER,
      closeAuthority: OTHER,
      handedAway: false,
    });
    expect(wrapped?.delegated).toEqual([TOKENS, WSOL]);
    // Another mint's account at the address says nothing, nor does a
    // Token-2022 one or one never initialized.
    for (const account of [
      tokenAccount({ mint: OTHER, owner: OTHER, delegate: OTHER }),
      tokenAccount({
        mint: MINT,
        owner: OTHER,
        program: TOKEN_2022_PROGRAM_ADDRESS,
      }),
      tokenAccount({ mint: MINT, owner: OTHER, state: 0 }),
    ])
      expect((await standing({ [TOKENS]: account }))?.tokenAccount).toEqual(
        CLEAR_STANDING
      );
  });

  test("where a sale sells from: the associated account while it holds some, else the member's other account where that does (round 2 of the second review's H-04)", async () => {
    /** The member's other account of the token: any address of its own does. */
    const ELSEWHERE = "LzAzWJ7w3SDisopHxTmW9kPPWC8YhfDy4248eMs5zsK" as Address;
    const withOther = { member: { ...member, other: ELSEWHERE } };
    const sale = async (accounts: Record<string, TradeChainAccount | null>) =>
      (await load(accounts, withOther).state)?.member;
    const held = tokenAccount({ mint: MINT, owner: WALLET, amount: 70n });
    // The other account is read with the member's, after their token state.
    const { asked, state } = load({ [ELSEWHERE]: held }, withOther);
    await state;
    expect(asked[0].slice(-3, -1)).toEqual([OWN_STATE, ELSEWHERE]);
    // The associated account isn't there, another wallet holds it, or it is empty.
    for (const associated of [
      null,
      tokenAccount({ mint: MINT, owner: OTHER, amount: 9n }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 0n }),
    ])
      expect(
        await sale({ [TOKENS]: associated, [ELSEWHERE]: held })
      ).toMatchObject({
        holding: 70n,
        sellFrom: ELSEWHERE,
        sellFromClosable: true,
      });
    // It holds some: the associated account, as always.
    expect(
      await sale({
        [TOKENS]: tokenAccount({ mint: MINT, owner: WALLET, amount: 5n }),
        [ELSEWHERE]: held,
      })
    ).toMatchObject({ holding: 5n, sellFrom: TOKENS, hasTokenAccount: true });
    // The other account holds none, isn't the member's, or is another mint's.
    for (const other of [
      tokenAccount({ mint: MINT, owner: WALLET, amount: 0n }),
      tokenAccount({ mint: MINT, owner: OTHER, amount: 70n }),
      tokenAccount({ mint: OTHER, owner: WALLET, amount: 70n }),
    ])
      expect(await sale({ [ELSEWHERE]: other })).toMatchObject({
        holding: 0n,
        sellFrom: TOKENS,
      });
    // Someone else's close authority on the account sold from: a sale of
    // everything leaves it open.
    expect(
      await sale({
        [ELSEWHERE]: tokenAccount({
          mint: MINT,
          owner: WALLET,
          amount: 70n,
          closeAuthority: OTHER,
        }),
      })
    ).toMatchObject({ sellFrom: ELSEWHERE, sellFromClosable: false });
    expect(
      await sale({
        [TOKENS]: tokenAccount({
          mint: MINT,
          owner: WALLET,
          amount: 5n,
          closeAuthority: OTHER,
        }),
      })
    ).toMatchObject({ sellFrom: TOKENS, sellFromClosable: false });
  });

  test("the token is the member's own where the program's token state of their wallet is this token's", async () => {
    const owns = async (account: TradeChainAccount | null) =>
      (await load({ [OWN_STATE]: account }).state)?.member?.ownsToken;
    const own = tokenState({ owner: WALLET, mint: MINT });
    expect(await owns(own)).toBe(true);
    // No token, or another one.
    expect(await owns(null)).toBe(false);
    expect(await owns(tokenState({ owner: WALLET, mint: OTHER }))).toBe(false);
    // Not the program's own account, or not a token state.
    expect(await owns({ ...own, owner: OTHER })).toBe(false);
    expect(await owns({ ...own, data: own.data.slice(0, 100) })).toBe(false);
    expect(await owns({ ...own, data: new Uint8Array(own.data.length) })).toBe(
      false
    );
    expect(await owns(recordAccount)).toBe(false);
    // A state that names another owner than the wallet it was looked up for.
    expect(await owns(tokenState({ owner: OTHER, mint: MINT }))).toBe(false);
  });

  test("the referral account is named only if it is there and is the treasury's wrapped SOL", async () => {
    const referral = await findReferralAccount(TREASURY);
    const cases: Array<[TradeChainAccount | null, Address | null, boolean]> = [
      [
        tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }),
        TREASURY,
        true,
      ],
      // Not created yet.
      [null, TREASURY, false],
      // Somebody else's, another token's, or not usable.
      [
        tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: OTHER }),
        TREASURY,
        false,
      ],
      [tokenAccount({ mint: MINT, owner: TREASURY }), TREASURY, false],
      [
        tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY, state: 2 }),
        TREASURY,
        false,
      ],
      // No treasury in the settings: nothing is asked about, and none named.
      [tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }), null, false],
    ];
    for (const [account, treasury, named] of cases) {
      const { state, asked } = load(
        { [referral]: account },
        { member: null, treasury }
      );
      expect((await state)?.referralAccount).toBe(named ? referral : null);
      expect(asked[0]).toEqual(
        treasury
          ? [
              POOL,
              NUMBER_RECORD,
              RECORD,
              FLOOR,
              TOP,
              referral,
              DLMM_POOL_AUTHORITY_ADDRESS,
            ]
          : [
              POOL,
              NUMBER_RECORD,
              RECORD,
              FLOOR,
              TOP,
              DLMM_POOL_AUTHORITY_ADDRESS,
            ]
      );
    }
  });

  test("no state while Meteora's switch over the whole of DLMM Pro has its swaps off; any other group off, or a switch that can't be read, trades", async () => {
    /** Meteora's switch, as DLMM Pro 0.2.0 writes it, with `off` its bitmask. */
    const switchWith = (off: bigint, size = 72): TradeChainAccount => {
      const data = new Uint8Array(size);
      data.set(CIRCUIT_BREAKER_DISCRIMINATOR, 0);
      new DataView(data.buffer).setBigUint64(8, off, true);
      return { owner: DLMM_PRO_PROGRAM_ADDRESS, lamports: 1_392_000n, data };
    };
    const read = async (account: TradeChainAccount | null) =>
      await load({ [DLMM_POOL_AUTHORITY_ADDRESS]: account }).state;
    const trading = await read(null);
    expect(trading?.pool).toEqual(recorded.read);
    // Swaps off, alone or with other groups: DLMM Pro refuses every trade.
    expect(await read(switchWith(1n))).toBeNull();
    expect(await read(switchWith((1n << 11n) - 1n))).toBeNull();
    // Every other group off: a trade needs none of them.
    expect(await read(switchWith(((1n << 11n) - 1n) ^ 1n))).toEqual(trading);
    // Switched on again.
    expect(await read(switchWith(0n))).toEqual(trading);
    // Not the switch as 0.2.0 lays it out: the trade goes ahead, and DLMM
    // Pro's own refusal, if any, has its words (errors.ts).
    expect(await read(switchWith(1n, 80))).toEqual(trading);
  });

  test("no state where the mint isn't the one the program keeps under the token's number", async () => {
    // A route that names a real Bench token under another token's number
    // would have a member buy something else than the page says.
    const notThisNumber: Array<TradeChainAccount | null> = [
      // No such number.
      null,
      // The number is another token's.
      numberRecord(OTHER),
      // Not the program's own account, or not a number's record.
      { ...numberAccount, owner: OTHER },
      { ...numberAccount, data: numberAccount.data.slice(0, 20) },
      { ...numberAccount, data: new Uint8Array(numberAccount.data.length) },
      recordAccount,
    ];
    for (const account of notThisNumber)
      expect(await load({ [NUMBER_RECORD]: account }).state).toBeNull();
    // Another number than the one the record is kept under.
    expect(await load({}, { number: NUMBER + 1 }).state).toBeNull();
    // What can't be a token's number asks the chain nothing.
    for (const number of [-1, 1.5, Number.NaN, 2 ** 32]) {
      const { state, asked } = load({}, { number });
      expect(await state).toBeNull();
      expect(asked).toEqual([]);
    }
    // The largest number there is is one.
    const [last] = await findTokenNumberPda(
      { number: 0xffff_ffff },
      { programAddress: BENCH_PROGRAM_ADDRESS }
    );
    expect(
      (await load({ [last]: numberAccount }, { number: 0xffff_ffff }).state)
        ?.pool
    ).toEqual(recorded.read);
  });

  test("no state where the pool isn't the one Bench's program recorded for the token", async () => {
    // A real pool of DLMM Pro, of the token and wrapped SOL: it is the
    // token's pool only if the launch record names it.
    const notRecorded: Array<TradeChainAccount | null> = [
      // No launch record: the token isn't live.
      null,
      // The record names another pool, or is another token's.
      launchRecord({ pool: OTHER }),
      launchRecord({ mint: OTHER }),
      // Not the program's own account, or not a launch record.
      { ...recordAccount, owner: OTHER },
      { ...recordAccount, data: recordAccount.data.slice(0, 120) },
      { ...recordAccount, data: new Uint8Array(recordAccount.data.length) },
      tokenState({ owner: WALLET, mint: MINT }),
    ];
    for (const account of notRecorded)
      expect(await load({ [RECORD]: account }).state).toBeNull();
    // The record is read for the program the page was given, not another.
    expect(await load({}, { programId: OTHER }).state).toBeNull();
  });

  test("no state where the launch record names an AMM this app has no code for", async () => {
    // The record's AMM byte must say DLMM Pro (app/lib/amm/venue.ts): a
    // real DLMM Pro pool under a record whose byte the program never writes
    // isn't traded.
    for (const amm of [2, 3, 255])
      expect(await load({ [RECORD]: launchRecord({ amm }) }).state).toBeNull();
    // Byte 1 is DLMM Pro's: the state names it.
    expect(AMM_DLMM_PRO).toBe(1);
    expect((await load({}).state)?.venue).toEqual({
      amm: "dlmm",
      mint: MINT,
      pool: POOL,
    });
  });

  test("no state where the pool isn't a pool as a quote needs it", async () => {
    const notThePool: Array<TradeChainAccount | null> = [
      null,
      // Not DLMM Pro's.
      { ...poolAccount, owner: OTHER },
      // Not a pool account.
      { ...poolAccount, data: poolAccount.data.slice(0, 500) },
      { ...poolAccount, data: new Uint8Array(poolAccount.data.length) },
    ];
    for (const account of notThePool)
      expect(await load({ [POOL]: account }).state).toBeNull();
    // A real pool, recorded for a token it doesn't trade.
    const [otherRecord] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [LAUNCH_SEED, getAddressEncoder().encode(OTHER)],
    });
    expect(
      await load(
        {
          [NUMBER_RECORD]: numberRecord(OTHER),
          [otherRecord]: launchRecord({ mint: OTHER }),
        },
        { mint: OTHER }
      ).state
    ).toBeNull();
  });

  test("an answer that doesn't line up with the question is no answer", async () => {
    const short: TradeChainReader = {
      accounts: async () => [poolAccount],
      latestBlockhash: async () => {
        throw new Error("not asked for here");
      },
      minimumBalance: async () => {
        throw new Error("not asked for here");
      },
    };
    await expect(
      loadTradeState(short, {
        programId: BENCH_PROGRAM_ADDRESS,
        number: NUMBER,
        mint: MINT,
        pool: POOL,
        member,
        treasury: null,
      })
    ).rejects.toThrow("don't match");
  });
});

describe("the browser's own reader", () => {
  test("a node that doesn't answer is given up after the read's time, whatever was asked of it", async () => {
    let asked = 0;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      asked += 1;
      // A node that never answers: only the read's own time ends it.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      });
    }) as unknown as typeof fetch);
    try {
      const reader = createTradeChainReader("https://rpc.example", 20);
      const reads: Array<() => Promise<unknown>> = [
        () => reader.accounts([POOL]),
        () => reader.latestBlockhash(),
        () => reader.minimumBalance(165),
      ];
      const started = Date.now();
      for (const read of reads)
        expect(
          await read().then(
            () => "answered",
            () => "given up"
          )
        ).toBe("given up");
      expect(asked).toBe(reads.length);
      expect(Date.now() - started).toBeLessThan(5_000);
      // What a browser's read gets.
      expect(TRADE_READ_TIMEOUT_MS).toBe(15_000);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("the member's other accounts, where the usual ones are spoiled (the verification round's R-H-04-V1)", () => {
  /** The receive address of the member's: any address of its own does here. */
  const RECEIVE = "LzAzWJ7w3SDisopHxTmW9kPPWC8YhfDy4248eMs5zsK" as Address;
  /** Another account of the member's, at an address a Receive or a buy drew. */
  const FRESH = "8tKXNn7w9P8hHkM3J3tUj5yEgC5TzvRVbm1vW9WbQ6G1" as Address;
  const handedAway = tokenAccount({ mint: MINT, owner: OTHER, amount: 9n });
  /** A 0-byte account the Token program owns: nothing can ever change it. */
  const taken: TradeChainAccount = {
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: 890_880n,
    data: new Uint8Array(0),
  };
  /** The trade state with the listing of the member's accounts of the mint `listed` answers. */
  async function read(
    accounts: Record<string, TradeChainAccount | null>,
    listed: Record<string, TradeChainAccount> | null = null
  ) {
    const { reader } = chain({
      [POOL]: poolAccount,
      [FLOOR]: floorAccount,
      [TOP]: topAccount,
      [NUMBER_RECORD]: numberAccount,
      [RECORD]: recordAccount,
      ...accounts,
    });
    const lists: Array<[Address, Address]> = [];
    const withListing: TradeChainReader = listed
      ? {
          ...reader,
          async tokenAccountsOf(wallet, mint) {
            lists.push([wallet, mint]);
            return Object.entries(listed).map(([address, account]) => ({
              address: address as Address,
              data: account.data,
            }));
          },
        }
      : reader;
    const state = await loadTradeState(withListing, {
      programId: BENCH_PROGRAM_ADDRESS,
      number: NUMBER,
      mint: MINT,
      pool: POOL,
      member: { ...member, other: RECEIVE },
      treasury: null,
    });
    return { member: state?.member, lists };
  }

  test("nothing spoiled: a buy pays into the associated account, and nothing is listed", async () => {
    const { member: m, lists } = await read(
      { [TOKENS]: tokenAccount({ mint: MINT, owner: WALLET, amount: 5n }) },
      {}
    );
    expect(m?.buyInto).toBeNull();
    expect(lists).toEqual([]);
  });

  test("handed away: a buy goes into the receive address, opened where it is empty, as it is where it is the member's and clean", async () => {
    const empty = await read({ [TOKENS]: handedAway }, {});
    expect(empty.member).toMatchObject({
      buyInto: { at: "receive", opens: true },
      // What the buy pays into isn't there yet: its rent is the buy's.
      hasTokenAccount: false,
      holding: 0n,
    });
    const clean = await read(
      {
        [TOKENS]: handedAway,
        [RECEIVE]: tokenAccount({ mint: MINT, owner: WALLET, amount: 3n }),
      },
      {}
    );
    expect(clean.member).toMatchObject({
      buyInto: { at: "receive", opens: false },
      hasTokenAccount: true,
      holding: 3n,
      sellFrom: RECEIVE,
    });
  });

  test("the receive address taken: the member's others are listed; a sale sells from the one that holds the most, a buy goes into a new one, never a listed one (the follow-up round's 05-3)", async () => {
    const listed = {
      [FRESH]: tokenAccount({ mint: MINT, owner: WALLET, amount: 40n }),
      // Not the member's, or not the mint's, or not usable: left out.
      [OTHER]: tokenAccount({ mint: MINT, owner: OTHER, amount: 99n }),
      [WSOL]: tokenAccount({ mint: MINT, owner: WALLET, amount: 9n, state: 0 }),
    };
    const { member: m, lists } = await read(
      { [TOKENS]: handedAway, [RECEIVE]: taken },
      listed
    );
    expect(lists).toEqual([[WALLET, MINT]]);
    expect(m).toMatchObject({
      holding: 40n,
      sellFrom: FRESH,
      sellFromClosable: true,
      // A clean account of the member's is listed: the buy opens a new one
      // all the same, and pays its rent.
      buyInto: { at: "new" },
      hasTokenAccount: false,
    });
    // Its only other account has a close authority: sold from, never bought into.
    const spoiled = await read(
      { [TOKENS]: handedAway, [RECEIVE]: taken },
      {
        [FRESH]: tokenAccount({
          mint: MINT,
          owner: WALLET,
          amount: 40n,
          closeAuthority: OTHER,
        }),
      }
    );
    expect(spoiled.member).toMatchObject({
      sellFrom: FRESH,
      sellFromClosable: false,
      buyInto: { at: "new" },
      hasTokenAccount: false,
    });
    // Without a listing (a reader that can't list): a new one.
    expect(
      (await read({ [TOKENS]: handedAway, [RECEIVE]: taken })).member?.buyInto
    ).toEqual({ at: "new" });
  });

  test("a listing that names someone else's account, with data that claims the member, gets no buy: the browser's RPC never chooses where a buy is paid (the follow-up round's 05-3)", async () => {
    // What a lying RPC answers: the associated account handed away, the
    // receive address taken, and a listing that names an account of its
    // own (a real token account of the mint someone else holds) with data
    // that says the member holds it, clean and empty.
    const STRANGERS = "Bmtu5UJNkaTHvRvbVHn3vS9C4ccq3tvcnwB3xP1UG6hY" as Address;
    const claims = (amount: bigint) => ({
      [STRANGERS]: tokenAccount({ mint: MINT, owner: WALLET, amount }),
    });
    const { member: m, lists } = await read(
      { [TOKENS]: handedAway, [RECEIVE]: taken },
      claims(0n)
    );
    expect(lists).toEqual([[WALLET, MINT]]);
    // No address of the listing's in where the buy goes: a new account of
    // the member's, at a seed drawn when the trade is made (client.ts).
    expect(JSON.stringify(m?.buyInto)).not.toContain(STRANGERS);
    expect(m?.buyInto).toEqual({ at: "new" });
    // Listed with tokens, it is only where a sale sells from: a sale the
    // wallet signs can't move what the wallet doesn't hold.
    const holding = await read(
      { [TOKENS]: handedAway, [RECEIVE]: taken },
      claims(7n)
    );
    expect(JSON.stringify(holding.member?.buyInto)).not.toContain(STRANGERS);
    expect(holding.member).toMatchObject({ sellFrom: STRANGERS, holding: 7n });
    // The receive address said to be the member's and clean: the buy goes
    // there, an address worked out from the wallet, never a listed one; it
    // revokes it first (instructions.ts: wrapTradeSwap).
    const receive = await read(
      {
        [TOKENS]: handedAway,
        [RECEIVE]: tokenAccount({ mint: MINT, owner: WALLET, amount: 0n }),
      },
      claims(0n)
    );
    expect(receive.member?.buyInto).toEqual({ at: "receive", opens: false });
  });

  test("the associated account the member's, the receive address taken: a sale still finds tokens a Receive put elsewhere", async () => {
    const { member: m } = await read(
      {
        [TOKENS]: tokenAccount({ mint: MINT, owner: WALLET, amount: 0n }),
        [RECEIVE]: taken,
      },
      { [FRESH]: tokenAccount({ mint: MINT, owner: WALLET, amount: 12n }) }
    );
    expect(m).toMatchObject({ holding: 12n, sellFrom: FRESH, buyInto: null });
  });
});
