import { describe, expect, test } from "bun:test";
import {
  decompileTransactionMessage,
  getAddressEncoder,
  getBase58Encoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
} from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  findTokenStatePda,
  getLaunchRecordEncoder,
  getTokenNumberEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import { decodeDammPool } from "../damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import type { TradeChainAccount, TradeChainReader } from "./chain";
import { makeTrade, type TradeRequest } from "./client";
import { findTraderAccounts } from "./instructions";
import type { TradeOrder } from "./plan";
import { minimumOut, quoteBuy, quoteSell } from "./quote";
import { findReferralAccount } from "./referral";
import { TradeRefusedError } from "./refusal";
import { TradeSendError, type TradeNetwork } from "./send";

const SOL = 1_000_000_000n;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const POOL = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as Blockhash;
const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;
const RENTS = { tokenAccount: 2_039_280n, wallet: 890_880n };

/** A real pool account after a buy for 1 SOL, as the Rust test recorded it. */
const poolBytes = new Uint8Array(
  getBase64Encoder().encode(
    golden.vectors.find((one) => one.note === "1 SOL: sell half back")!.pool
  )
);
const pool = decodeDammPool(poolBytes);
const MINT = pool.tokenAMint;

const NUMBER = 12;
const [NUMBER_RECORD] = await findTokenNumberPda(
  { number: NUMBER },
  { programAddress: BENCH_PROGRAM_ADDRESS }
);
const numberRecord = (mint: Address = MINT): TradeChainAccount => ({
  owner: BENCH_PROGRAM_ADDRESS,
  lamports: 1_180_000n,
  data: Uint8Array.from(getTokenNumberEncoder().encode({ mint, bump: 255 })),
});
const [RECORD] = await getProgramDerivedAddress({
  programAddress: BENCH_PROGRAM_ADDRESS,
  seeds: [LAUNCH_SEED, getAddressEncoder().encode(MINT)],
});
const [OWN_STATE] = await findTokenStatePda(
  { owner: WALLET },
  { programAddress: BENCH_PROGRAM_ADDRESS }
);
const TRADER = await findTraderAccounts(WALLET, MINT);
const REFERRAL = await findReferralAccount(TREASURY);

function tokenAccount(mint: Address, owner: Address, amount = 0n) {
  const data = new Uint8Array(165);
  const key = getAddressEncoder();
  data.set(key.encode(mint), 0);
  data.set(key.encode(owner), 32);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  data[108] = 1;
  return {
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: RENTS.tokenAccount,
    data,
  } satisfies TradeChainAccount;
}
const launchRecord = (recorded: Address = POOL): TradeChainAccount => ({
  owner: BENCH_PROGRAM_ADDRESS,
  lamports: 2_018_400n,
  data: Uint8Array.from(
    getLaunchRecordEncoder().encode({
      mint: MINT,
      pool: recorded,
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
      reserved: new Uint8Array(51),
    })
  ),
});
const ownTokenState: TradeChainAccount = {
  owner: BENCH_PROGRAM_ADDRESS,
  lamports: 1_600_000n,
  data: Uint8Array.from(
    getTokenStateEncoder().encode({
      owner: WALLET,
      mint: MINT,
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
};

/** `transaction` with the wallet's signature on it. */
function signedBy(transaction: Uint8Array) {
  const decoded = getTransactionDecoder().decode(transaction);
  return new Uint8Array(
    getTransactionEncoder().encode({
      ...decoded,
      signatures: {
        ...decoded.signatures,
        [WALLET]: getBase58Encoder().encode(SIGNATURE) as SignatureBytes,
      },
    })
  );
}

/**
 * The chain and the network for one trade: a member with 5 SOL and 1,000
 * tokens, the pool with its launch record, and the treasury's referral
 * account. A test changes the accounts and reads what was asked.
 */
function world(more: Record<string, TradeChainAccount | null> = {}) {
  const accounts: Record<string, TradeChainAccount | null> = {
    [POOL]: {
      owner: DAMM_V2_PROGRAM_ADDRESS,
      lamports: 8_630_400n,
      data: poolBytes,
    },
    [NUMBER_RECORD]: numberRecord(),
    [RECORD]: launchRecord(),
    [WALLET]: {
      owner: SYSTEM_PROGRAM,
      lamports: 5n * SOL,
      data: new Uint8Array(0),
    },
    [TRADER.tokens]: tokenAccount(MINT, WALLET, 1_000_000_000n),
    [REFERRAL]: tokenAccount(WSOL_MINT_ADDRESS, TREASURY),
    ...more,
  };
  const asked: string[] = [];
  const reads: Address[][] = [];
  const signed: Uint8Array[] = [];
  let simulation: unknown = null;
  const reader: TradeChainReader = {
    async accounts(addresses) {
      asked.push("read");
      reads.push([...addresses]);
      return addresses.map((address) => accounts[address] ?? null);
    },
    async latestBlockhash() {
      throw new Error("the network gives the blockhash");
    },
    async minimumBalance() {
      throw new Error("not asked for here");
    },
  };
  const network: TradeNetwork = {
    async latestBlockhash() {
      asked.push("blockhash");
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n };
    },
    withLimits: (async (message: unknown) => {
      asked.push("simulate");
      if (simulation) throw simulation;
      return message;
    }) as TradeNetwork["withLimits"],
    async send() {
      asked.push("send");
    },
    async status() {
      return { slot: 5_000n, status: { confirmed: true, err: null } };
    },
    async tip() {
      return { slot: 5_000n, blockHeight: 1_000n };
    },
  };
  const trade = (order: TradeOrder, request: Partial<TradeRequest> = {}) =>
    makeTrade(
      {
        reader,
        network,
        sign: async (_wallet, transaction) => {
          asked.push("sign");
          signed.push(transaction);
          return signedBy(transaction);
        },
      },
      {
        programId: BENCH_PROGRAM_ADDRESS,
        number: NUMBER,
        token: { mint: MINT, pool: POOL },
        wallet: WALLET,
        treasury: TREASURY,
        rents: RENTS,
        ownToken: false,
        order,
        words: {
          atLeast: (lamports) => `${lamports} lamports`,
          atMost: (lamports) => `${lamports} lamports`,
        },
        ...request,
      }
    );
  /** The one transaction the wallet was asked to sign, taken apart. */
  const sent = () => {
    expect(signed).toHaveLength(1);
    const message = decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(
        getTransactionDecoder().decode(signed[0]).messageBytes
      )
    );
    const built: readonly Instruction[] = message.instructions;
    const instructions = built.map((instruction) => ({
      program: instruction.programAddress,
      accounts: (instruction.accounts ?? []).map((account) => account.address),
      data: Uint8Array.from(instruction.data ?? []),
    }));
    const swap = instructions.find(
      (one) => one.program === DAMM_V2_PROGRAM_ADDRESS
    )!;
    const view = new DataView(swap.data.buffer);
    return {
      payer: message.feePayer.address,
      instructions,
      swap: {
        accounts: swap.accounts,
        amountIn: view.getBigUint64(8, true),
        minimumOut: view.getBigUint64(16, true),
        mode: swap.data[24],
      },
    };
  };
  return {
    trade,
    sent,
    asked,
    reads,
    failWith: (error: unknown) => (simulation = error),
  };
}

const BUY: TradeOrder = { side: "buy", amountIn: SOL / 2n, minimumOut: 777n };

describe("a trade from the press of the button to its confirmation", () => {
  test("the chain is read once, then the trade is simulated, signed and sent: the member's own, for the order as it was", async () => {
    const w = world();
    expect(await w.trade(BUY)).toBe(SIGNATURE);
    expect(w.asked).toEqual(["read", "blockhash", "simulate", "sign", "send"]);
    expect(w.reads).toEqual([
      [
        POOL,
        NUMBER_RECORD,
        RECORD,
        WALLET,
        TRADER.tokens,
        TRADER.wsol,
        OWN_STATE,
        REFERRAL,
      ],
    ]);

    const { payer, instructions, swap } = w.sent();
    expect(payer).toBe(WALLET);
    // The accounts if missing, the SOL wrapped, the swap, the wrapped SOL
    // unwrapped again.
    expect(instructions).toHaveLength(6);
    // The order's amount, the whole of it or nothing. Its minimum of 777
    // is far below what the pool gives now, so the pool's own of this
    // moment stands in its place: 2.5% below the newest quote.
    const least = minimumOut(quoteBuy(pool, SOL / 2n)!.amountOut);
    expect(least).toBeGreaterThan(777n);
    expect([swap.amountIn, swap.minimumOut, swap.mode]).toEqual([
      SOL / 2n,
      least,
      0,
    ]);
    // On the token's pool, between the member's own two accounts, signed by
    // their wallet, with the treasury's account for the referral share.
    expect(swap.accounts[1]).toBe(POOL);
    expect(swap.accounts.slice(2, 4)).toEqual([TRADER.wsol, TRADER.tokens]);
    expect(swap.accounts[8]).toBe(WALLET);
    expect(swap.accounts[11]).toBe(REFERRAL);
  });

  test("the minimum is the member's own or the pool's of this moment, whichever is higher: never lower than what they saw", async () => {
    const now = quoteBuy(pool, SOL / 2n)!.amountOut;
    const least = minimumOut(now);
    // The price has moved against the member since their quote: their own
    // minimum stands, above what the pool gives now. (The program then
    // refuses the trade in the simulation; here it is only looked at.)
    const against = world();
    await against.trade({ ...BUY, minimumOut: now + 5n });
    expect(against.sent().swap.minimumOut).toBe(now + 5n);
    // The price is where it was: the two are the same.
    const still = world();
    await still.trade({ ...BUY, minimumOut: least });
    expect(still.sent().swap.minimumOut).toBe(least);
    // It has moved the member's way, a little or a lot: the pool's own.
    for (const seen of [least - 1n, 1n]) {
      const better = world();
      await better.trade({ ...BUY, minimumOut: seen });
      expect(better.sent().swap.minimumOut).toBe(least);
    }
    // A sale, the same.
    const sale = world();
    await sale.trade({ side: "sell", amountIn: 500_000_000n, minimumOut: 5n });
    expect(sale.sent().swap.minimumOut).toBe(
      minimumOut(quoteSell(pool, 500_000_000n)!.amountOut)
    );
  });

  test("a referral account that isn't there is not named: the trade is made all the same", async () => {
    const missing = world({ [REFERRAL]: null });
    expect(await missing.trade(BUY)).toBe(SIGNATURE);
    // An optional account that is left out is the program itself.
    expect(missing.sent().swap.accounts[11]).toBe(DAMM_V2_PROGRAM_ADDRESS);

    const unset = world();
    expect(await unset.trade(BUY, { treasury: null })).toBe(SIGNATURE);
    expect(unset.sent().swap.accounts[11]).toBe(DAMM_V2_PROGRAM_ADDRESS);
    expect(unset.reads[0]).not.toContain(REFERRAL);
  });

  test("a sale of everything the member holds closes their token account; a sale of part doesn't", async () => {
    const all = world();
    await all.trade({
      side: "sell",
      amountIn: 1_000_000_000n,
      minimumOut: 5n,
    });
    const whole = all.sent();
    expect(whole.instructions).toHaveLength(4);
    expect(whole.swap.accounts.slice(2, 4)).toEqual([
      TRADER.tokens,
      TRADER.wsol,
    ]);
    expect([whole.swap.amountIn, whole.swap.minimumOut]).toEqual([
      1_000_000_000n,
      minimumOut(quoteSell(pool, 1_000_000_000n)!.amountOut),
    ]);
    // The last instruction closes the token account, to the wallet.
    const last = whole.instructions[3];
    expect(last.program).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(last.accounts.slice(0, 2)).toEqual([TRADER.tokens, WALLET]);

    const part = world();
    await part.trade({ side: "sell", amountIn: 999_999_999n, minimumOut: 5n });
    expect(part.sent().instructions).toHaveLength(3);
  });

  test("what the chain's newest state refuses is neither simulated nor signed", async () => {
    const refused = async (
      w: ReturnType<typeof world>,
      order: TradeOrder,
      request: Partial<TradeRequest> = {}
    ) => {
      const error = await w.trade(order, request).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(TradeRefusedError);
      expect(w.asked).toEqual(["read"]);
      return (error as TradeRefusedError).refusal.code;
    };
    // The token is the member's own: by the chain, or by what Bench knows.
    expect(await refused(world({ [OWN_STATE]: ownTokenState }), BUY)).toBe(
      "own_token"
    );
    expect(await refused(world(), BUY, { ownToken: true })).toBe("own_token");
    // The SOL or the tokens aren't there any more.
    expect(
      await refused(
        world({
          [WALLET]: {
            owner: SYSTEM_PROGRAM,
            lamports: SOL / 2n,
            data: new Uint8Array(0),
          },
        }),
        BUY
      )
    ).toBe("not_enough_sol");
    expect(
      await refused(world({ [TRADER.tokens]: null }), {
        side: "sell",
        amountIn: 5n,
        minimumOut: 1n,
      })
    ).toBe("nothing_held");
    expect(
      await refused(world(), {
        side: "sell",
        amountIn: 1_000_000_001n,
        minimumOut: 1n,
      })
    ).toBe("more_than_held");
    // The number is another token's, or no token's.
    expect(
      await refused(world({ [NUMBER_RECORD]: numberRecord(OTHER) }), BUY)
    ).toBe("not_traded_here");
    expect(await refused(world(), BUY, { number: NUMBER + 1 })).toBe(
      "not_traded_here"
    );
    // The pool isn't the one Bench's program recorded for the token.
    expect(await refused(world({ [RECORD]: launchRecord(OTHER) }), BUY)).toBe(
      "not_traded_here"
    );
    expect(await refused(world({ [RECORD]: null }), BUY)).toBe(
      "not_traded_here"
    );
    expect(await refused(world(), BUY, { programId: OTHER })).toBe(
      "not_traded_here"
    );
  });

  test("a trade the program refuses in the simulation isn't signed", async () => {
    const w = world();
    w.failWith({ InstructionError: [4, { Custom: 6002 }] });
    const error = await w.trade(BUY).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(TradeSendError);
    expect((error as TradeSendError).failure).toBe("refused");
    expect((error as TradeSendError).programError).toBe(6002);
    expect(w.asked).toEqual(["read", "blockhash", "simulate"]);
  });

  test("a chain that can't be read: nothing is built", async () => {
    const w = world();
    const failing: TradeChainReader = {
      accounts: async () => {
        throw new Error("fetch failed");
      },
      latestBlockhash: async () => {
        throw new Error("not asked for here");
      },
      minimumBalance: async () => {
        throw new Error("not asked for here");
      },
    };
    await expect(
      makeTrade(
        {
          reader: failing,
          network: {} as TradeNetwork,
          sign: async () => {
            throw new Error("never asked");
          },
        },
        {
          programId: BENCH_PROGRAM_ADDRESS,
          number: NUMBER,
          token: { mint: MINT, pool: POOL },
          wallet: WALLET,
          treasury: TREASURY,
          rents: RENTS,
          ownToken: false,
          order: BUY,
          words: { atLeast: () => "", atMost: () => "" },
        }
      )
    ).rejects.toThrow("fetch failed");
    expect(w.asked).toEqual([]);
  });
});
