import { describe, expect, test } from "bun:test";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  decompileTransactionMessage,
  getAddressEncoder,
  getBase58Encoder,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  isSignerRole,
  isWritableRole,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  findTokenStatePda,
  getLaunchRecordEncoder,
  getTokenNumberEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  SWAP_DISCRIMINATOR,
} from "../dlmm/program";
import { quoteBuy, quoteSell } from "../dlmm/quote";
import type {
  BlockEngineAnswer,
  BlockEngineClient,
} from "../jito/block-engine";
import { JITO_TIP_ACCOUNTS, parseTipInstruction } from "../jito/tip";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import { tokensForProceeds } from "./amounts";
import {
  loadTradeState,
  type TradeChainAccount,
  type TradeChainReader,
} from "./chain";
import { makeTrade, type TradeDeps, type TradeRequest } from "./client";
import type { TradeProtectionConfig } from "./config";
import {
  findReceiveAccount,
  findSeededTokenAccount,
  findTradeWsolAccount,
  findTraderAccounts,
} from "./instructions";
import type { TradeOrder } from "./plan";
import { largeTradeFrom } from "./protection";
import { minimumOut } from "./quote";
import { findReferralAccount } from "./referral";
import { TradeRefusedError } from "./refusal";
import { TradeSendError, type TradeNetwork } from "./send";
import { DLMM_RECORD, recordedPoolAs } from "./test-dlmm-pools";

const SOL = 1_000_000_000n;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
/** A pool address of this file's own (test-dlmm-pools.ts: recordedPoolAs). */
const POOL = "8JEvTXJ6sD5U4n1p7GEERYMPN9ijjs9ZM4ysJ3qhgyqM" as Address;
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as Blockhash;
const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;
const RENTS = { tokenAccount: 2_039_280n, wallet: 890_880n };

/**
 * A Bench pool of DLMM Pro right after a launch whose trusted sale bought
 * for 7 SOL, as the program's own test recorded it (dlmm.vectors.json:
 * launch-4), under POOL: the pool account and the two tick arrays of its
 * range, and the pool as the trade box reads it from them.
 */
const recorded = await recordedPoolAs(
  DLMM_RECORD.launches.find((launch) => launch.token === "launch-4")!,
  POOL
);
const pool = recorded.read;
const MINT = recorded.mint;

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
/**
 * The seed every trade below draws for its own wrapped-SOL account, so
 * that the same trade is the same transaction; and that account.
 */
const SEED = "0123456789abcdef";
const OWN_WSOL = await findTradeWsolAccount(WALLET, SEED);
/** The member's other account of the token, where a sale sells from when the associated one holds none. */
const OTHER_ACCOUNT = await findReceiveAccount(WALLET, MINT);

function tokenAccount(
  mint: Address,
  owner: Address,
  amount = 0n,
  permissions: { delegate?: Address; closeAuthority?: Address } = {}
) {
  const data = new Uint8Array(165);
  const key = getAddressEncoder();
  data.set(key.encode(mint), 0);
  data.set(key.encode(owner), 32);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  data[108] = 1;
  if (permissions.delegate) {
    data[72] = 1;
    data.set(key.encode(permissions.delegate), 76);
  }
  if (permissions.closeAuthority) {
    data[129] = 1;
    data.set(key.encode(permissions.closeAuthority), 133);
  }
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
      amm: AMM_DLMM_PRO,
      filledTotal: 0n,
      parkedTokens: 0n,
      reserved: new Uint8Array(34),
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

const dlmm = (data: Uint8Array): TradeChainAccount => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  lamports: 7_000_000n,
  data,
});

/**
 * The chain and the network for one trade: a member with 5 SOL and 1,000
 * tokens, the pool with the two tick arrays of its range and its launch
 * record, and the treasury's referral account; and Jito's block engines,
 * which take every offer (a trade is offered to them only with
 * `blockEngine` given). A test changes the accounts and reads what was
 * asked.
 */
function world(more: Record<string, TradeChainAccount | null> = {}) {
  const accounts: Record<string, TradeChainAccount | null> = {
    [POOL]: dlmm(recorded.data.pool),
    [recorded.floorTickArray]: dlmm(recorded.data.floorTickArray),
    [recorded.topTickArray]: dlmm(recorded.data.topTickArray),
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
    async head() {
      return { slot: 5_000n, blockHeight: 1_000n };
    },
    async simulateSigned() {
      return { err: null };
    },
  };
  /** What Jito's block engines were offered: the endpoint, and the transaction as sent. */
  const offered: { endpoint: string; wire: string }[] = [];
  const engine: BlockEngineClient = {
    endpoints: [
      "https://one.block-engine.example",
      "https://two.block-engine.example",
      "https://three.block-engine.example",
    ],
    async sendTransaction(endpoint, wire): Promise<BlockEngineAnswer> {
      offered.push({ endpoint, wire });
      return "accepted";
    },
    async sendBundle(): Promise<BlockEngineAnswer> {
      throw new Error("a trade is never offered as a bundle");
    },
  };
  const trade = (
    order: TradeOrder,
    request: Partial<TradeRequest> = {},
    deps: Partial<TradeDeps> = {}
  ) =>
    makeTrade(
      {
        reader,
        network,
        sign: async (_wallet, transaction) => {
          asked.push("sign");
          signed.push(transaction);
          return signedBy(transaction);
        },
        wsolSeed: () => SEED,
        ...deps,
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
      (one) => one.program === DLMM_PRO_PROGRAM_ADDRESS
    )!;
    const view = new DataView(swap.data.buffer);
    return {
      payer: message.feePayer.address,
      instructions,
      /** The instructions as the transaction names them, with each account's role. */
      built,
      // DLMM Pro's `swap`: its discriminator, the amount in, the least it
      // may bring, and the count of transfer-hook slices (dlmm/swap.ts).
      swap: {
        accounts: swap.accounts,
        discriminator: swap.data.slice(0, 8),
        amountIn: view.getBigUint64(8, true),
        minimumOut: view.getBigUint64(16, true),
        slices: view.getUint32(24, true),
        size: swap.data.length,
      },
    };
  };
  return {
    reader,
    trade,
    sent,
    asked,
    reads,
    engine,
    offered,
    /** The signed transaction as it went out, as a wire transaction in base64. */
    wire: () => getBase64Decoder().decode(signedBy(signed[signed.length - 1])),
    failWith: (error: unknown) => (simulation = error),
  };
}

// The trade box learns which two tick arrays to read beside a DLMM Pro pool
// from the pool account itself, on its first read of the pool, and keeps
// them (chain.ts). Read once here, so that every trade below reads the
// chain in one request. The first read, in two: chain.dlmm.test.ts.
if (
  !(await loadTradeState(world().reader, {
    programId: BENCH_PROGRAM_ADDRESS,
    number: NUMBER,
    mint: MINT,
    pool: POOL,
    member: null,
    treasury: null,
  }))
)
  throw new Error("The recorded pool doesn't read as the token's");

/** A buy for 1 SOL: large on this pool, where large trades go privately (about 0.8 SOL and up). */
const BUY: TradeOrder = { side: "buy", amountIn: SOL, minimumOut: 777n };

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
        recorded.floorTickArray,
        recorded.topTickArray,
        WALLET,
        TRADER.tokens,
        TRADER.wsol,
        OWN_STATE,
        OTHER_ACCOUNT,
        REFERRAL,
        // Meteora's switch over the whole of DLMM Pro.
        DLMM_POOL_AUTHORITY_ADDRESS,
      ],
    ]);

    const { payer, instructions, swap } = w.sent();
    expect(payer).toBe(WALLET);
    // The token account if missing, the trade's own wrapped-SOL account
    // opened with the SOL in it (three instructions), the swap, and that
    // account closed again.
    expect(instructions).toHaveLength(6);
    expect(instructions[4].program).toBe(DLMM_PRO_PROGRAM_ADDRESS);
    // The order's amount, the whole of it or nothing: DLMM Pro's `swap`
    // fills all of it or fails. Its minimum of 777 is far below what the
    // pool gives now, so the pool's own of this moment stands in its
    // place: 2.5% below the newest quote. A Bench token has no transfer
    // hook: no slices.
    const least = minimumOut(quoteBuy(pool, BUY.amountIn)!.amountOut);
    expect(least).toBeGreaterThan(777n);
    expect(swap.discriminator).toEqual(Uint8Array.from(SWAP_DISCRIMINATOR));
    expect([swap.amountIn, swap.minimumOut, swap.slices, swap.size]).toEqual([
      BUY.amountIn,
      least,
      0,
      28,
    ]);
    // On the token's pool, from the trade's own wrapped SOL (never the
    // member's associated account: the second review's H-04) into their
    // token account, signed by their wallet, with the treasury's account
    // for the referral share.
    expect(swap.accounts[0]).toBe(POOL);
    expect(swap.accounts.slice(3, 5)).toEqual([pool.reserveX, pool.reserveY]);
    expect(swap.accounts.slice(5, 7)).toEqual([OWN_WSOL, TRADER.tokens]);
    for (const one of instructions)
      expect(one.accounts).not.toContain(TRADER.wsol);
    expect(swap.accounts[7]).toBe(REFERRAL);
    expect(swap.accounts.slice(8, 10)).toEqual([MINT, WSOL_MINT_ADDRESS]);
    expect(swap.accounts[11]).toBe(WALLET);
  });

  test("the minimum is the member's own or the pool's of this moment, whichever is higher: never lower than what they saw", async () => {
    const now = quoteBuy(pool, BUY.amountIn)!.amountOut;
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

  test("the pool's own minimum is taken at the member's slippage, carried with the order; 2.5% where none is named", async () => {
    const now = quoteBuy(pool, BUY.amountIn)!.amountOut;
    for (const slippageBps of [10n, 100n, 1_000n, 2_500n]) {
      const w = world();
      await w.trade({ ...BUY, minimumOut: 1n, slippageBps });
      expect(w.sent().swap.minimumOut).toBe(minimumOut(now, slippageBps));
    }
    // Their own minimum still stands where it is higher, whatever the
    // slippage: it is what they saw.
    const higher = world();
    await higher.trade({ ...BUY, minimumOut: now - 1n, slippageBps: 2_500n });
    expect(higher.sent().swap.minimumOut).toBe(now - 1n);
    // No slippage named, as in the scripts' orders: the default.
    const unnamed = world();
    await unnamed.trade({ ...BUY, minimumOut: 1n });
    expect(unnamed.sent().swap.minimumOut).toBe(minimumOut(now, 250n));
  });

  test("a referral account that isn't there is not named: the trade is made all the same", async () => {
    const missing = world({ [REFERRAL]: null });
    expect(await missing.trade(BUY)).toBe(SIGNATURE);
    // An optional account that is left out is the program itself.
    expect(missing.sent().swap.accounts[7]).toBe(DLMM_PRO_PROGRAM_ADDRESS);

    const unset = world();
    expect(await unset.trade(BUY, { treasury: null })).toBe(SIGNATURE);
    expect(unset.sent().swap.accounts[7]).toBe(DLMM_PRO_PROGRAM_ADDRESS);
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
    expect(whole.instructions).toHaveLength(6);
    expect(whole.swap.accounts.slice(5, 7)).toEqual([TRADER.tokens, OWN_WSOL]);
    expect([whole.swap.amountIn, whole.swap.minimumOut]).toEqual([
      1_000_000_000n,
      minimumOut(quoteSell(pool, 1_000_000_000n)!.amountOut),
    ]);
    // The last instruction closes the token account, to the wallet.
    const last = whole.instructions[5];
    expect(last.program).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(last.accounts.slice(0, 2)).toEqual([TRADER.tokens, WALLET]);

    const part = world();
    await part.trade({ side: "sell", amountIn: 999_999_999n, minimumOut: 5n });
    expect(part.sent().instructions).toHaveLength(5);
  });

  test("a sale of everything from an account someone else holds the close authority of leaves it open: only they could close it, and the sale goes", async () => {
    const w = world({
      [TRADER.tokens]: tokenAccount(MINT, WALLET, 1_000_000_000n, {
        closeAuthority: OTHER,
      }),
    });
    expect(
      await w.trade({ side: "sell", amountIn: 1_000_000_000n, minimumOut: 5n })
    ).toBe(SIGNATURE);
    const { instructions } = w.sent();
    expect(instructions).toHaveLength(5);
    expect(
      instructions.filter(
        (one) =>
          one.program === TOKEN_PROGRAM_ADDRESS &&
          one.data[0] === 9 &&
          one.accounts[0] === TRADER.tokens
      )
    ).toEqual([]);
  });

  test("a sale from the member's other account, where their associated one holds none: the swap sells from it, and a sale of everything closes it (round 2 of the second review's H-04)", async () => {
    for (const associated of [
      // Handed to another wallet, missing, or empty.
      tokenAccount(MINT, OTHER, 0n),
      null,
      tokenAccount(MINT, WALLET, 0n),
    ]) {
      const w = world({
        [TRADER.tokens]: associated,
        [OTHER_ACCOUNT]: tokenAccount(MINT, WALLET, 1_000_000_000n),
      });
      expect(
        await w.trade({
          side: "sell",
          amountIn: 1_000_000_000n,
          minimumOut: 5n,
        })
      ).toBe(SIGNATURE);
      const { swap, instructions } = w.sent();
      expect(swap.accounts.slice(5, 7)).toEqual([OTHER_ACCOUNT, OWN_WSOL]);
      // The last instruction closes the account it sold from, to the wallet.
      const last = instructions[instructions.length - 1];
      expect(last.program).toBe(TOKEN_PROGRAM_ADDRESS);
      expect(last.data[0]).toBe(9);
      expect(last.accounts.slice(0, 2)).toEqual([OTHER_ACCOUNT, WALLET]);
    }
    // A buy pays into the associated account all the same.
    const buyer = world({
      [OTHER_ACCOUNT]: tokenAccount(MINT, WALLET, 1_000_000_000n),
    });
    await buyer.trade(BUY);
    expect(buyer.sent().swap.accounts.slice(5, 7)).toEqual([
      OWN_WSOL,
      TRADER.tokens,
    ]);
    // Where the associated account holds some, a sale sells from it.
    const both = world({
      [OTHER_ACCOUNT]: tokenAccount(MINT, WALLET, 5n),
    });
    await both.trade({ side: "sell", amountIn: 500_000_000n, minimumOut: 5n });
    expect(both.sent().swap.accounts[5]).toBe(TRADER.tokens);
  });

  test("each trade draws a seed of its own: its own wrapped-SOL account is another one every time", async () => {
    const accounts = new Set<Address>();
    for (let n = 0; n < 3; n++) {
      const w = world();
      await w.trade(BUY, {}, { wsolSeed: undefined });
      accounts.add(w.sent().swap.accounts[5]);
    }
    expect(accounts.size).toBe(3);
    expect(accounts.has(TRADER.wsol)).toBe(false);
  });

  test("the press refuses what a copied session left behind before anything is signed: a wallet that isn't plain, a buy into an account with a delegate (the second review's H-23, H-04)", async () => {
    const refusal = async (w: ReturnType<typeof world>, order: TradeOrder) => {
      const error = await w.trade(order).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(TradeRefusedError);
      expect(w.asked).toEqual(["read"]);
      return (error as TradeRefusedError).refusal.code;
    };
    // A nonce account, its authority someone else's: neither way.
    const nonce = {
      [WALLET]: {
        owner: SYSTEM_PROGRAM,
        lamports: 5n * SOL,
        data: new Uint8Array(80),
      },
    };
    expect(await refusal(world(nonce), BUY)).toBe("wallet_not_plain");
    expect(
      await refusal(world(nonce), {
        side: "sell",
        amountIn: 500_000_000n,
        minimumOut: 5n,
      })
    ).toBe("wallet_not_plain");
    // A delegate on the token's account: a buy would pay into it; a sale
    // goes.
    const delegated = {
      [TRADER.tokens]: tokenAccount(MINT, WALLET, 1_000_000_000n, {
        delegate: OTHER,
      }),
    };
    expect(await refusal(world(delegated), BUY)).toBe("account_delegated");
    expect(
      await world(delegated).trade({
        side: "sell",
        amountIn: 500_000_000n,
        minimumOut: 5n,
      })
    ).toBe(SIGNATURE);
  });

  test("after a hand-over a buy goes into another account of the member's, never the one another wallet holds (R-H-04-V1)", async () => {
    const handedAway = { [TRADER.tokens]: tokenAccount(MINT, OTHER, 1n) };
    // The receive address, empty: the buy opens it there, then pays into it.
    const opened = world(handedAway);
    expect(await opened.trade(BUY)).toBe(SIGNATURE);
    expect(opened.sent().swap.accounts.slice(5, 7)).toEqual([
      OWN_WSOL,
      OTHER_ACCOUNT,
    ]);
    const programs = opened.sent().instructions.map((one) => one.program);
    // No creation of the associated account: the receive account is opened.
    expect(programs).not.toContain(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    expect(
      opened
        .sent()
        .instructions.filter((one) => one.accounts.includes(OTHER_ACCOUNT))
        .map((one) => one.program)
        .slice(0, 3)
    ).toEqual([SYSTEM_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM_ADDRESS]);
    // The receive account, the member's and clean: paid into as it is.
    const there = world({
      ...handedAway,
      [OTHER_ACCOUNT]: tokenAccount(MINT, WALLET, 0n),
    });
    expect(await there.trade(BUY)).toBe(SIGNATURE);
    expect(there.sent().swap.accounts[6]).toBe(OTHER_ACCOUNT);
    expect(
      there
        .sent()
        .instructions.filter(
          (one) =>
            one.program === SYSTEM_PROGRAM &&
            one.accounts.includes(OTHER_ACCOUNT)
        )
    ).toEqual([]);
    // The receive address taken by something else: a new account, at a seed
    // drawn for this buy.
    const FRESH_SEED = "r0123456789abcdef";
    const fresh = await findSeededTokenAccount(WALLET, FRESH_SEED);
    const taken = world({
      ...handedAway,
      [OTHER_ACCOUNT]: {
        owner: TOKEN_PROGRAM_ADDRESS,
        lamports: 890_880n,
        data: new Uint8Array(0),
      },
    });
    expect(await taken.trade(BUY, {}, { receiveSeed: () => FRESH_SEED })).toBe(
      SIGNATURE
    );
    expect(taken.sent().swap.accounts[6]).toBe(fresh);
  });

  test("after a hand-over, a listing that names someone else's account with data that claims the member gets no buy: the buy pays into a new account the wallet opens in the same transaction (the follow-up round's 05-3)", async () => {
    // The browser's RPC lies three times: the associated account handed
    // away, the receive address taken, and a listing naming an account of
    // its own as the member's, clean.
    const STRANGERS = "Bmtu5UJNkaTHvRvbVHn3vS9C4ccq3tvcnwB3xP1UG6hY" as Address;
    const w = world({
      [TRADER.tokens]: tokenAccount(MINT, OTHER, 1n),
      [OTHER_ACCOUNT]: {
        owner: TOKEN_PROGRAM_ADDRESS,
        lamports: 890_880n,
        data: new Uint8Array(0),
      },
    });
    const lying: TradeChainReader = {
      ...w.reader,
      async tokenAccountsOf() {
        return [
          { address: STRANGERS, data: tokenAccount(MINT, WALLET, 0n).data },
        ];
      },
    };
    const FRESH_SEED = "r00c0ffee15bad5ee";
    const fresh = await findSeededTokenAccount(WALLET, FRESH_SEED);
    expect(
      await w.trade(BUY, {}, { reader: lying, receiveSeed: () => FRESH_SEED })
    ).toBe(SIGNATURE);
    const { swap, instructions } = w.sent();
    // DLMM Pro's `user_token_out`: the new account, never the listed one,
    // which no instruction names.
    expect(swap.accounts[6]).toBe(fresh);
    expect(instructions.flatMap((one) => one.accounts)).not.toContain(
      STRANGERS
    );
    // Opened before the swap by the wallet alone: its rent, AllocateWithSeed
    // at the drawn seed, InitializeAccount3 for the mint, held by the wallet.
    const opening = instructions.filter((one) => one.accounts.includes(fresh));
    expect(opening.slice(0, 3).map((one) => one.program)).toEqual([
      SYSTEM_PROGRAM,
      SYSTEM_PROGRAM,
      TOKEN_PROGRAM_ADDRESS,
    ]);
    expect(opening[2].data[0]).toBe(18);
    expect(opening[2].data.slice(1)).toEqual(
      Uint8Array.from(getAddressEncoder().encode(WALLET))
    );
    expect(
      instructions.findIndex((one) => one.accounts.includes(fresh))
    ).toBeLessThan(
      instructions.findIndex((one) => one.program === DLMM_PRO_PROGRAM_ADDRESS)
    );
  });

  test("a buy into an account of the member's that is there already revokes it first, the wallet signing: the chain refuses the trade unless the wallet holds it (the follow-up round's 05-3)", async () => {
    /** The Token program's Revoke instructions in the one transaction signed, where they stand, and the swap's place. */
    const revokesOf = (w: ReturnType<typeof world>) => {
      const { instructions, built } = w.sent();
      const at = instructions.flatMap((one, index) =>
        one.program === TOKEN_PROGRAM_ADDRESS &&
        one.data.length === 1 &&
        one.data[0] === 5
          ? [index]
          : []
      );
      return {
        at,
        swapAt: instructions.findIndex(
          (one) => one.program === DLMM_PRO_PROGRAM_ADDRESS
        ),
        revokes: at.map((index) => ({
          accounts: instructions[index].accounts,
          // As the transaction names them: the account written, the wallet
          // signing (it is the fee payer too, so it writes as well).
          writes: isWritableRole(built[index].accounts![0].role),
          signs: isSignerRole(built[index].accounts![1].role),
        })),
      };
    };
    // The receive account there already, the member's and clean, as the
    // browser's RPC says: revoked by the wallet, then paid into.
    const handedAway = { [TRADER.tokens]: tokenAccount(MINT, OTHER, 1n) };
    const there = world({
      ...handedAway,
      [OTHER_ACCOUNT]: tokenAccount(MINT, WALLET, 0n),
    });
    expect(await there.trade(BUY)).toBe(SIGNATURE);
    expect(there.sent().swap.accounts[6]).toBe(OTHER_ACCOUNT);
    const { at, swapAt, revokes } = revokesOf(there);
    expect(revokes).toEqual([
      { accounts: [OTHER_ACCOUNT, WALLET], writes: true, signs: true },
    ]);
    expect(at[0]).toBeLessThan(swapAt);
    // A buy into an account it opens, or into the associated account,
    // revokes nothing: the wallet's opening, or the creation's own check,
    // binds those to the wallet.
    const opened = world(handedAway);
    await opened.trade(BUY);
    expect(revokesOf(opened).revokes).toEqual([]);
    const usual = world();
    await usual.trade(BUY);
    expect(revokesOf(usual).revokes).toEqual([]);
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
    // DLMM Pro's swap, the fifth instruction, refused for the price having
    // moved past the minimum (ExceededSlippage, 6019).
    w.failWith({ InstructionError: [4, { Custom: 6019 }] });
    const error = await w.trade(BUY).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(TradeSendError);
    expect((error as TradeSendError).failure).toBe("refused");
    expect((error as TradeSendError).programError).toBe(6019);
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

describe("a large trade, where large trades go privately (protection.ts)", () => {
  /** A band as Bench's server could give it. */
  const BAND: TradeProtectionConfig = {
    tipLowLamports: 10_000n,
    tipHighLamports: 90_000n,
  };
  /** The least SOL a large trade moves on this pool: about 0.8 SOL. */
  const FROM = largeTradeFrom(pool)!;
  /** The tips in a transaction, read as Jito's own reader takes them. */
  const tipsOf = (built: readonly Instruction[]) =>
    built.map(parseTipInstruction).filter((tip) => tip !== null);
  /** The generic marker, never one of Bench's own. */
  const MARKER = "jitodontfront111111111111111111111111111111";

  test("carries exactly one tip, last: within the band, to one of Jito's accounts, with the generic marker; and goes to Jito, not to the browser's RPC", async () => {
    expect(BUY.amountIn).toBeGreaterThanOrEqual(FROM);
    const w = world();
    expect(
      await w.trade(BUY, {}, { protection: BAND, blockEngine: w.engine })
    ).toBe(SIGNATURE);
    const { built, instructions } = w.sent();
    // The trade as ever, then the tip.
    expect(instructions).toHaveLength(7);
    expect(tipsOf(built)).toHaveLength(1);
    const tip = parseTipInstruction(built[6])!;
    expect(tip.payer).toBe(WALLET);
    expect(JITO_TIP_ACCOUNTS).toContain(tip.tipAccount);
    expect(tip.lamports).toBeGreaterThanOrEqual(BAND.tipLowLamports);
    expect(tip.lamports).toBeLessThanOrEqual(BAND.tipHighLamports);
    expect(instructions[6].accounts[2]).toBe(MARKER as Address);
    // The tip was in what was simulated and signed (send.ts signs only
    // what it simulated). Then the signed transaction was offered to Jito,
    // and the browser's RPC wasn't asked to send it.
    expect(w.asked).toEqual(["read", "blockhash", "simulate", "sign"]);
    expect(w.offered.length).toBeGreaterThan(0);
    for (const offer of w.offered) {
      expect(w.engine.endpoints).toContain(offer.endpoint);
      expect(offer.wire).toBe(w.wire());
    }
  });

  test("a sale is large by what it brings now", async () => {
    const tokens = tokensForProceeds(pool, FROM, 10n ** 15n)!;
    const holding = { [TRADER.tokens]: tokenAccount(MINT, WALLET, tokens) };
    const large = world(holding);
    await large.trade(
      { side: "sell", amountIn: tokens, minimumOut: 1n },
      {},
      { protection: BAND, blockEngine: large.engine }
    );
    expect(tipsOf(large.sent().built)).toHaveLength(1);
    expect(large.offered.length).toBeGreaterThan(0);
    // A base unit less brings less than the line: the normal way.
    const small = world(holding);
    await small.trade(
      { side: "sell", amountIn: tokens - 1n, minimumOut: 1n },
      {},
      { protection: BAND, blockEngine: small.engine }
    );
    expect(tipsOf(small.sent().built)).toEqual([]);
    expect(small.offered).toEqual([]);
    expect(small.asked.at(-1)).toBe("send");
  });

  test("a smaller one carries none, and goes the normal way", async () => {
    const w = world();
    await w.trade(
      { ...BUY, amountIn: FROM - 1n },
      {},
      { protection: BAND, blockEngine: w.engine }
    );
    expect(w.sent().instructions).toHaveLength(6);
    expect(tipsOf(w.sent().built)).toEqual([]);
    expect(w.asked).toEqual(["read", "blockhash", "simulate", "sign", "send"]);
    expect(w.offered).toEqual([]);
  });

  test("without a band, or without Jito's block engines, every trade goes exactly as it always has", async () => {
    const plain = world();
    await plain.trade(BUY);
    for (const deps of [
      (engine: BlockEngineClient) => ({
        protection: null,
        blockEngine: engine,
      }),
      () => ({ protection: BAND, blockEngine: null }),
      () => ({ protection: BAND }),
    ]) {
      const w = world();
      expect(await w.trade(BUY, {}, deps(w.engine))).toBe(SIGNATURE);
      // The very same transaction, sent the same way.
      expect(w.wire()).toBe(plain.wire());
      expect(w.asked).toEqual(plain.asked);
      expect(w.offered).toEqual([]);
    }
  });

  test("the press counts the most the tip can be: a wallet that holds the trade but not that is refused before anything is built", async () => {
    // The buy, the fee and the wrapped-SOL account's rent: all a buy needs
    // here the normal way.
    const needs = BUY.amountIn + 5_000n + RENTS.tokenAccount;
    const wallet = (lamports: bigint) => ({
      [WALLET]: { owner: SYSTEM_PROGRAM, lamports, data: new Uint8Array(0) },
    });
    expect(await world(wallet(needs)).trade(BUY)).toBe(SIGNATURE);
    const short = world(wallet(needs + 89_999n));
    const error = await short
      .trade(BUY, {}, { protection: BAND, blockEngine: short.engine })
      .then(
        () => null,
        (thrown: unknown) => thrown
      );
    expect(error).toBeInstanceOf(TradeRefusedError);
    expect((error as TradeRefusedError).refusal.code).toBe("not_enough_sol");
    expect(short.asked).toEqual(["read"]);
    const enough = world(wallet(needs + 90_000n));
    expect(
      await enough.trade(
        BUY,
        {},
        { protection: BAND, blockEngine: enough.engine }
      )
    ).toBe(SIGNATURE);
  });
});
