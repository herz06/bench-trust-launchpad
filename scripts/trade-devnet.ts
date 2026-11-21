/**
 * Trading on a real cluster (devnet), with generated members only (build
 * step 9, part 3): a generated member trades live tokens the way a member's
 * browser does, through the page's own code (app/lib/trade/), and the script
 * holds every fill against its quote (docs/creator-withdrawal-model.md,
 * Fees; docs/docs-index.md, step 9).
 *
 *   npm run trade:devnet
 *       the survey: every live token with its price, what a buy for 0.01 SOL
 *       is quoted at, the most that can be sold, and the generated members'
 *       wallets. Sends nothing.
 *   npm run trade:devnet -- --run <trader>[:<SOL>[:<owner>]]
 *       <trader> trades every live token but their own, or with <owner>
 *       that owner's token alone: a buy for <SOL> (0.01 if left out), half
 *       of the tokens it brought sold, the rest of them sold. Each fill must be its quote to the base unit and to the
 *       lamport, the pool's price after it the quote's, and the treasury's
 *       referral account must have grown. On the trader's own token the
 *       trade must be refused before anything is signed, as the page
 *       refuses it. What the trader held before stays theirs.
 *   npm run trade:devnet -- --sell <trader>:<owner>:<tokens | max>
 *       <trader> sells that many of <owner>'s tokens, or with `max` as many
 *       of the ones they hold as the pool can pay for: the page's Max.
 *   npm run trade:devnet -- --checks <trader>:<owner>
 *       on <owner>'s token, what the page relies on:
 *       - a trade that names no referral account lands and fills the same;
 *       - a trade whose minimum is one base unit above what the pool gives
 *         is refused in the simulation with the ExceededSlippage of the
 *         token's AMM (DAMM v2's 6002, DLMM Pro's 6019: each numbers its own
 *         errors), and nothing is signed; the page's words for it are the
 *         AMM's (app/lib/amm/trade-errors.ts);
 *       - a swap that names a referral account which doesn't exist is
 *         refused in the simulation: that is why the page looks first;
 *       - how long the holders request trails a first buy and a last sale.
 *
 * Members are named by their handle (`dn8` for `fake_dn8`).
 *
 * What stands in for what:
 * - The trader signs with their fake-Turnkey wallet, where a member's
 *   browser would sign with its Turnkey session.
 * - The chain is reached through SOLANA_RPC_URL, where a browser uses the
 *   public RPC of the trade config.
 * - Everything else is the page's own: the chain read with the launch
 *   record's check (chain.ts), the quote (quote.ts), the checks before a
 *   trade (plan.ts), the trade itself (client.ts, instructions.ts), the
 *   simulation and the following of it (send.ts). Each goes through the
 *   AMM switch (app/lib/amm/), so a token on DLMM Pro is traded, quoted and
 *   held to its quote on DLMM Pro, with the same steps and checks.
 *
 * Settings come from .env.local (SOLANA_RPC_URL, DATABASE_URL). Dev builds
 * with the fake Turnkey organization only, on a local database: never real
 * members. Nothing here prints an error's own text: the RPC URL may carry an
 * API key.
 */
import {
  createSolanaRpc,
  generateKeyPairSigner,
  getBase64Decoder,
  getBase64Encoder,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchMaybeLaunchRecord,
  SalePhase,
} from "../app/generated/bench";
import {
  isDlmmPool,
  maxSellTokensOn,
  quoteBuyOn,
  type TradePool,
} from "../app/lib/amm/trade";
import { tradeErrorMessageOn } from "../app/lib/amm/trade-errors";
import { getTradeInstructionsFor } from "../app/lib/amm/trade-instructions";
import { feeSharesOf } from "../app/lib/dlmm/quote";
import { WSOL_MINT_ADDRESS } from "../app/lib/launch-addresses";
import { solToLamports } from "../app/lib/launch-template";
import { priceSol } from "../app/lib/market/numbers";
import { fakeTurnkeyWalletSigner } from "../app/lib/server/fake-turnkey.dev";
import { serverEnv } from "../app/lib/server/env";
import {
  createHoldersBook,
  createHoldersRpc,
} from "../app/lib/server/holders-book";
import {
  findLaunchRecordAddress,
  listSalesInPhase,
} from "../app/lib/server/launch-chain";
import { formatFee } from "../app/lib/trade/amounts";
import {
  createTradeChainReader,
  loadTradeState,
  loadTreasury,
  type TradeState,
} from "../app/lib/trade/chain";
import { makeTrade } from "../app/lib/trade/client";
import {
  findTraderAccounts,
  TRADE_FEE_LAMPORTS,
  type PoolRef,
} from "../app/lib/trade/instructions";
import { checkTrade, type TradeOrder } from "../app/lib/trade/plan";
import { minimumOut, type TradeQuote } from "../app/lib/trade/quote";
import { findReferralAccount } from "../app/lib/trade/referral";
import { TradeRefusedError } from "../app/lib/trade/refusal";
import {
  createTradeNetwork,
  sendTrade,
  TradeSendError,
} from "../app/lib/trade/send";
import { slippageErrorOn } from "./lib/dlmm-devnet";
import {
  generatedMembers,
  generatedMembersOnlyRefusal,
  signAsMember,
  type GeneratedMember,
} from "./lib/generated-members";

const TAG = "trade:devnet";
const LAMPORTS_PER_SOL = 1_000_000_000n;
const BASE_UNITS_PER_TOKEN = 1_000_000n;
/** What a buy pays where the command names no amount. */
const DEFAULT_BUY_LAMPORTS = 10_000_000n;
const USAGE =
  "usage: npm run trade:devnet -- [--run <trader>[:<SOL>[:<owner>]]] [--sell <trader>:<owner>:<tokens|max>] [--checks <trader>:<owner>]";

const say = (line: string) => console.log(`[${TAG}] ${line}`);
function refuse(message: string): never {
  console.error(`[${TAG}] ${message}`);
  process.exit(2);
}

const formatSol = (lamports: bigint) => {
  const sign = lamports < 0n ? "-" : "";
  const value = lamports < 0n ? -lamports : lamports;
  const fraction = (value % LAMPORTS_PER_SOL)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${sign}${value / LAMPORTS_PER_SOL}${fraction ? `.${fraction}` : ""} SOL`;
};
/** The refusals' words: SOL to the lamport, least and most amounts alike. */
const words = { atLeast: formatSol, atMost: formatSol };
const formatTokens = (baseUnits: bigint) => {
  const fraction = (baseUnits % BASE_UNITS_PER_TOKEN)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${baseUnits / BASE_UNITS_PER_TOKEN}${fraction ? `.${fraction}` : ""}`;
};

/** Why something failed, without anything a node wrote. */
function reasonOf(error: unknown): string {
  if (error instanceof TradeRefusedError)
    return `refused: ${error.refusal.code}`;
  if (error instanceof TradeSendError)
    return `${error.failure}${error.programError === null ? "" : `, program error ${error.programError}`}`;
  return error instanceof Error ? error.name : "error";
}

// ---------------------------------------------------------------- arguments and guards

type Step =
  | { kind: "run"; trader: string; lamports: bigint; owner: string | null }
  | { kind: "sell"; trader: string; owner: string; amount: bigint | "max" }
  | { kind: "checks"; trader: string; owner: string };

/** An amount of tokens as an argument writes it: up to six decimals. */
function tokensToBaseUnits(text: string): bigint | null {
  if (!/^[0-9]+(\.[0-9]{1,6})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * BASE_UNITS_PER_TOKEN + BigInt(fraction.padEnd(6, "0"));
}

function parseSteps(args: readonly string[]): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value) refuse(USAGE);
    const parts = value.split(":");
    if (flag === "--run" && parts.length >= 1 && parts.length <= 3) {
      let lamports = DEFAULT_BUY_LAMPORTS;
      if (parts[1] !== undefined && parts[1] !== "") {
        try {
          lamports = solToLamports(parts[1]);
        } catch {
          refuse(`--run: ${parts[1]} isn't an amount of SOL`);
        }
      }
      if (lamports <= 0n) refuse("--run: the amount must be more than 0");
      steps.push({
        kind: "run",
        trader: parts[0],
        lamports,
        owner: parts[2] ?? null,
      });
    } else if (flag === "--sell" && parts.length === 3) {
      const amount = parts[2] === "max" ? "max" : tokensToBaseUnits(parts[2]);
      if (amount === null || amount === 0n)
        refuse(`--sell: ${parts[2]} isn't an amount of tokens`);
      steps.push({ kind: "sell", trader: parts[0], owner: parts[1], amount });
    } else if (flag === "--checks" && parts.length === 2)
      steps.push({ kind: "checks", trader: parts[0], owner: parts[1] });
    else refuse(USAGE);
  }
  return steps;
}

const steps = parseSteps(process.argv.slice(2));
const refusal = generatedMembersOnlyRefusal();
if (refusal) refuse(refusal);
if (serverEnv.SOLANA_CLUSTER !== "devnet")
  refuse("devnet only: these are generated members' trades");

// ---------------------------------------------------------------- the chain

const rpcUrl = serverEnv.SOLANA_RPC_URL;
const rpc = createSolanaRpc(rpcUrl);
/** Devnet's genesis block: what tells devnet from every other cluster. */
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/** Anchor's error for an account that should hold something and doesn't. */
const ANCHOR_ACCOUNT_NOT_INITIALIZED = 3012;
{
  // The setting says devnet; the chain has to say so too. A chain on this
  // machine is a copy for a rehearsal, which can't be anyone's real money.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(
    new URL(rpcUrl).hostname
  );
  let genesis: string | null = null;
  try {
    genesis = await rpc.getGenesisHash().send();
  } catch {
    refuse("the chain can't be reached");
  }
  if (!local && genesis !== DEVNET_GENESIS_HASH)
    refuse("SOLANA_RPC_URL isn't devnet's: nothing is traded anywhere else");
}
const confirmed = { commitment: "confirmed" } as const;
const programId = BENCH_PROGRAM_ADDRESS;
const reader = createTradeChainReader(rpcUrl);
const network = createTradeNetwork(rpcUrl);

/** Checks that failed, by name: the exit code. */
const failures: string[] = [];
function check(what: string, ok: boolean, detail = "") {
  say(`  ${ok ? "ok    " : "FAILED"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
}

type LiveToken = { number: number; owner: Address; ref: PoolRef };

/** Every live token, by number, with the pool its launch record names. */
async function liveTokens(): Promise<LiveToken[]> {
  const sales = await listSalesInPhase(rpcUrl, SalePhase.Live);
  const tokens: LiveToken[] = [];
  for (const sale of sales) {
    const record = await fetchMaybeLaunchRecord(
      rpc,
      await findLaunchRecordAddress(sale.mint),
      confirmed
    );
    if (!record.exists) continue;
    tokens.push({
      number: sale.number,
      owner: sale.owner,
      ref: { mint: sale.mint, pool: record.data.pool },
    });
  }
  return tokens.sort((a, b) => a.number - b.number);
}

/** A token account's amount; 0 if nothing lives there. */
async function tokenAmountAt(account: Address): Promise<bigint> {
  const [found] = await reader.accounts([account]);
  if (!found || found.data.length < 72) return 0n;
  return new DataView(
    found.data.buffer,
    found.data.byteOffset,
    found.data.byteLength
  ).getBigUint64(64, true);
}

// ---------------------------------------------------------------- the trader

type Trader = {
  member: GeneratedMember;
  wallet: Address;
  /** How often the wallet was asked to sign. */
  signed: number;
  sign(wallet: Address, transaction: Uint8Array): Promise<Uint8Array>;
};

async function traderNamed(
  members: readonly GeneratedMember[],
  handle: string
): Promise<Trader> {
  const member = members.find((one) => one.handle === handle);
  if (!member) refuse(`no generated member is named ${handle}`);
  const signer = await fakeTurnkeyWalletSigner(member.xUserId);
  const trader: Trader = {
    member,
    wallet: signer.address,
    signed: 0,
    async sign(_wallet, transaction) {
      trader.signed += 1;
      const wire = await signAsMember(
        member,
        getBase64Decoder().decode(transaction)
      );
      return new Uint8Array(getBase64Encoder().encode(wire));
    },
  };
  return trader;
}

/**
 * What a quoted trade pays the referral account it names, on the pool's
 * AMM: on DAMM v2 Meteora's share of the fee and of that the referral's,
 * each rounded down as the program does; on DLMM Pro its own split
 * (app/lib/dlmm/fee.ts: splitFee).
 */
function referralShareOf(pool: TradePool, quote: TradeQuote): bigint {
  if (isDlmmPool(pool)) return feeSharesOf(pool, quote, true).referral;
  const meteora = (quote.feeLamports * BigInt(pool.protocolFeePercent)) / 100n;
  return (meteora * BigInt(pool.referralFeePercent)) / 100n;
}

/** What a trade is worked out from, for `trader` on `token` (always with the treasury's referral account looked at). */
async function stateOf(
  trader: Trader,
  token: LiveToken,
  treasury: Address | null
): Promise<TradeState & { member: NonNullable<TradeState["member"]> }> {
  const accounts = await findTraderAccounts(trader.wallet, token.ref.mint);
  const state = await loadTradeState(reader, {
    programId,
    number: token.number,
    mint: token.ref.mint,
    pool: token.ref.pool,
    member: { wallet: trader.wallet, ...accounts },
    treasury,
  });
  if (!state || !state.member)
    throw new Error("The pool isn't the token's as the chain has it");
  return { ...state, member: state.member };
}

// ---------------------------------------------------------------- one trade, held against its quote

type Setting = {
  treasury: Address | null;
  rents: { tokenAccount: bigint; wallet: bigint };
  referral: Address | null;
};

/**
 * One trade as the page makes it, and its read-back: the fill is the quote,
 * the price after it the quote's, the wallet paid or received what the
 * quote says besides the network fee and the rent, and the referral account
 * grew (or, where the trade names none, didn't).
 */
async function tradeAndCheck(
  label: string,
  trader: Trader,
  token: LiveToken,
  setting: Setting,
  side: "buy" | "sell",
  amountOf: (
    member: NonNullable<TradeState["member"]>,
    pool: TradeState["pool"]
  ) => bigint,
  options: { nameReferral: boolean } = { nameReferral: true }
): Promise<{ quote: TradeQuote; signature: Signature } | null> {
  try {
    const accounts = await findTraderAccounts(trader.wallet, token.ref.mint);
    const before = await stateOf(trader, token, setting.treasury);
    const amountIn = amountOf(before.member, before.pool);
    const { quote, refusal: why } = checkTrade({
      side,
      amountIn,
      pool: before.pool,
      member: before.member,
      ownToken: false,
      rents: setting.rents,
      words,
    });
    if (why || !quote) {
      say(`${label}: not sent (${why?.code ?? "no quote"})`);
      failures.push(label);
      return null;
    }
    const order: TradeOrder = {
      side,
      amountIn,
      minimumOut: minimumOut(quote.amountOut),
    };
    const [tokenAccount] = await reader.accounts([accounts.tokens]);
    const referralBefore = setting.referral
      ? await tokenAmountAt(setting.referral)
      : 0n;
    const signature = await makeTrade(
      { reader, network, sign: trader.sign },
      {
        programId,
        number: token.number,
        token: token.ref,
        wallet: trader.wallet,
        treasury: options.nameReferral ? setting.treasury : null,
        rents: setting.rents,
        ownToken: false,
        order,
        words,
      }
    );
    const after = await stateOf(trader, token, setting.treasury);
    const referralAfter = setting.referral
      ? await tokenAmountAt(setting.referral)
      : 0n;
    const walletChange =
      after.member.walletLamports - before.member.walletLamports;
    const held = after.member.holding - before.member.holding;
    say(
      `${label}: ${signature}; ${
        side === "buy"
          ? `${formatSol(amountIn)} for ${formatTokens(held)} tokens`
          : `${formatTokens(amountIn)} tokens for ${formatSol(quote.amountOut)}`
      }, fee ${formatFee(quote.feeNumerator)}`
    );
    check(
      "the pool's price after the trade is the quote's",
      after.pool.sqrtPrice === quote.nextSqrtPrice
    );
    if (side === "buy") {
      check(
        "the tokens received are the quote's, to the base unit",
        held === quote.amountOut,
        `${held} received, ${quote.amountOut} quoted`
      );
      // The amount, the network fee, and the rent of a token account that
      // wasn't there. The wrapped-SOL account's rent comes back.
      const expected = -(
        amountIn +
        TRADE_FEE_LAMPORTS +
        (before.member.hasTokenAccount ? 0n : setting.rents.tokenAccount)
      );
      if (!before.member.hasWsolAccount)
        check(
          "the wallet paid the amount, the network fee and a new token account's rent, and nothing else",
          walletChange === expected,
          `${walletChange} lamports, ${expected} expected`
        );
    } else {
      check(
        "the tokens sold are the order's",
        held === -amountIn,
        `${held} base units`
      );
      // A sale of everything closes the token account: its lamports come
      // back with the proceeds.
      const closed = !after.member.hasTokenAccount;
      const expected =
        quote.amountOut -
        TRADE_FEE_LAMPORTS +
        (closed ? (tokenAccount?.lamports ?? 0n) : 0n);
      if (!before.member.hasWsolAccount)
        check(
          "the wallet received the quote's SOL to the lamport, less the network fee",
          walletChange === expected,
          `${walletChange} lamports, ${expected} expected`
        );
      if (amountIn === before.member.holding)
        check("a sale of everything closed the token account", closed);
    }
    if (setting.referral) {
      const grew = referralAfter - referralBefore;
      const share = referralShareOf(before.pool, quote);
      if (options.nameReferral)
        check(
          "the treasury's referral account received its share of the fee, to the lamport",
          grew === share && share > 0n,
          `${grew} lamports, ${share} expected: ${((Number(grew) / Number(quote.feeLamports)) * 100).toFixed(2)}% of the fee`
        );
      else
        check(
          "a trade that names no referral account pays none",
          grew === 0n,
          `${grew} lamports`
        );
    } else
      check(
        "the treasury's referral account is there to be checked",
        false,
        "create it with scripts/create-referral-account.ts"
      );
    return { quote, signature };
  } catch (error) {
    say(`${label}: failed (${reasonOf(error)})`);
    failures.push(label);
    return null;
  }
}

// ---------------------------------------------------------------- the steps

async function settingOf(): Promise<Setting> {
  const treasury = await loadTreasury(reader, programId);
  const [tokenAccount, wallet] = await Promise.all([
    reader.minimumBalance(165),
    reader.minimumBalance(0),
  ]);
  let referral: Address | null = null;
  if (treasury) {
    const account = await findReferralAccount(treasury);
    const [found] = await reader.accounts([account]);
    referral = found ? account : null;
  }
  return { treasury, rents: { tokenAccount, wallet }, referral };
}

async function survey(members: readonly GeneratedMember[]) {
  const setting = await settingOf();
  say(
    `a token account's rent is ${formatSol(setting.rents.tokenAccount)}, a wallet's minimum ${formatSol(setting.rents.wallet)}`
  );
  say(
    setting.referral
      ? `the treasury's referral account exists and holds ${formatSol(await tokenAmountAt(setting.referral))}`
      : "there is no referral account: trades name none"
  );
  for (const token of await liveTokens()) {
    const state = await loadTradeState(reader, {
      programId,
      number: token.number,
      mint: token.ref.mint,
      pool: token.ref.pool,
      member: null,
      treasury: setting.treasury,
    });
    if (!state) {
      say(`TT ${token.number}: its pool isn't the token's as the chain has it`);
      failures.push(`TT ${token.number}`);
      continue;
    }
    const quote = quoteBuyOn(state.pool, DEFAULT_BUY_LAMPORTS);
    say(
      `TT ${token.number}${state.venue.amm === "dlmm" ? " (on DLMM Pro)" : ""}: ${priceSol(state.pool.sqrtPrice)} SOL a token; ${formatSol(DEFAULT_BUY_LAMPORTS)} buys ${quote ? formatTokens(quote.amountOut) : "nothing"} at a fee of ${quote ? formatFee(quote.feeNumerator) : "?"}; ${formatTokens(maxSellTokensOn(state.pool))} tokens can be sold at the most`
    );
  }
  for (const member of members) {
    const signer = await fakeTurnkeyWalletSigner(member.xUserId);
    const { value } = await rpc.getBalance(signer.address, confirmed).send();
    say(`${member.handle}: ${formatSol(value)}`);
  }
}

async function run(
  members: readonly GeneratedMember[],
  step: Extract<Step, { kind: "run" }>
) {
  const trader = await traderNamed(members, step.trader);
  const setting = await settingOf();
  const only = step.owner
    ? (await traderNamed(members, step.owner)).wallet
    : null;
  const tokens = (await liveTokens()).filter(
    (token) => only === null || token.owner === only
  );
  if (tokens.length === 0)
    refuse(
      step.owner ? `${step.owner} has no live token` : "there is no live token"
    );
  for (const token of tokens) {
    const name = `${step.trader} on TT ${token.number}`;
    if (token.owner === trader.wallet) {
      // The page refuses a token's own owner; the chain's word decides.
      const signedBefore = trader.signed;
      const outcome = await makeTrade(
        { reader, network, sign: trader.sign },
        {
          programId,
          number: token.number,
          token: token.ref,
          wallet: trader.wallet,
          treasury: setting.treasury,
          rents: setting.rents,
          ownToken: false,
          order: { side: "buy", amountIn: step.lamports, minimumOut: 1n },
          words,
        }
      ).then(
        () => "sent",
        (error: unknown) => reasonOf(error)
      );
      say(`${name}: their own token`);
      check(
        "the owner's trade is refused before anything is signed",
        outcome === "refused: own_token" && trader.signed === signedBefore,
        outcome
      );
      continue;
    }
    const bought = await tradeAndCheck(
      `${name}: a buy`,
      trader,
      token,
      setting,
      "buy",
      () => step.lamports
    );
    if (!bought) continue;
    // What the buy brought is sold again, in two parts. The second is all
    // the trader holds if they held nothing before, and never more than the
    // pool can pay for: the page's Max.
    const tokens = bought.quote.amountOut;
    await tradeAndCheck(
      `${name}: half of it sold`,
      trader,
      token,
      setting,
      "sell",
      () => tokens / 2n
    );
    await tradeAndCheck(
      `${name}: the rest of it sold`,
      trader,
      token,
      setting,
      "sell",
      (_member, pool) => {
        const rest = tokens - tokens / 2n;
        const most = maxSellTokensOn(pool);
        if (most < rest)
          say(
            `${name}: the pool can pay for ${formatTokens(most)} of the ${formatTokens(rest)} left`
          );
        return most < rest ? most : rest;
      }
    );
  }
}

async function sell(
  members: readonly GeneratedMember[],
  step: Extract<Step, { kind: "sell" }>
) {
  const trader = await traderNamed(members, step.trader);
  const owner = await traderNamed(members, step.owner);
  const token = (await liveTokens()).find((one) => one.owner === owner.wallet);
  if (!token) refuse(`${step.owner} has no live token`);
  const { amount } = step;
  await tradeAndCheck(
    `${step.trader} on TT ${token.number}: a sale`,
    trader,
    token,
    await settingOf(),
    "sell",
    (member, pool) => {
      if (amount !== "max") return amount;
      const most = maxSellTokensOn(pool);
      return member.holding < most ? member.holding : most;
    }
  );
}

/** How many wallets hold the token, asked of the chain now. */
async function holdersNow(token: LiveToken): Promise<number | null> {
  // A book of its own each time: nothing kept from the read before.
  const book = createHoldersBook({ rpc: createHoldersRpc(rpcUrl) });
  const read = await book.holders({
    mint: token.ref.mint,
    pool: token.ref.pool,
    moved: BigInt(Date.now()),
  });
  return read ? read.count : null;
}

/** Asks for the holders until they are `wanted`, at most 40 seconds; the seconds it took, or null. */
async function holdersReach(
  token: LiveToken,
  wanted: number
): Promise<number | null> {
  const started = Date.now();
  for (;;) {
    if ((await holdersNow(token)) === wanted)
      return Math.round((Date.now() - started) / 100) / 10;
    if (Date.now() - started > 40_000) return null;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function checks(
  members: readonly GeneratedMember[],
  step: Extract<Step, { kind: "checks" }>
) {
  const trader = await traderNamed(members, step.trader);
  const owner = await traderNamed(members, step.owner);
  const token = (await liveTokens()).find((one) => one.owner === owner.wallet);
  if (!token) refuse(`${step.owner} has no live token`);
  const setting = await settingOf();
  const name = `${step.trader} on TT ${token.number}`;

  // 1. The holders request, around a first buy without a referral account.
  const start = await stateOf(trader, token, setting.treasury);
  if (start.member.holding > 0n)
    refuse(`${step.trader} already holds TT ${token.number}: sell it first`);
  const holdersBefore = await holdersNow(token);
  const bought = await tradeAndCheck(
    `${name}: a buy that names no referral account`,
    trader,
    token,
    setting,
    "buy",
    () => DEFAULT_BUY_LAMPORTS,
    { nameReferral: false }
  );
  if (holdersBefore === null)
    check(
      "the holders request answered before the buy",
      false,
      "the holders checks didn't run"
    );
  if (bought && holdersBefore !== null) {
    const seconds = await holdersReach(token, holdersBefore + 1);
    check(
      "the holders request shows the new holder",
      seconds !== null,
      seconds === null
        ? "not within 40 seconds"
        : `${seconds} seconds after the buy was confirmed`
    );
  }

  // 2. A minimum the pool can't meet: refused in the simulation, with the
  //    program error of the token's AMM.
  {
    const state = await stateOf(trader, token, setting.treasury);
    const slippage = slippageErrorOn(state.venue.amm);
    const quote = quoteBuyOn(state.pool, DEFAULT_BUY_LAMPORTS);
    const signedBefore = trader.signed;
    const outcome = quote
      ? await makeTrade(
          { reader, network, sign: trader.sign },
          {
            programId,
            number: token.number,
            token: token.ref,
            wallet: trader.wallet,
            treasury: setting.treasury,
            rents: setting.rents,
            ownToken: false,
            order: {
              side: "buy",
              amountIn: DEFAULT_BUY_LAMPORTS,
              minimumOut: quote.amountOut + 1n,
            },
            words,
          }
        ).then(
          () => ({ said: "sent", told: "" }),
          (error: unknown) => ({
            said: reasonOf(error),
            told: tradeErrorMessageOn(error, state.venue.amm),
          })
        )
      : { said: "no quote", told: "" };
    say(`${name}: a buy for one base unit more than the pool gives`);
    check(
      `refused in the simulation with ${slippage.name}, and nothing signed`,
      outcome.said === `refused, program error ${slippage.code}` &&
        trader.signed === signedBefore,
      outcome.said
    );
    say(`  the page says: ${outcome.told}`);
  }

  // 3. A referral account that doesn't exist: refused in the simulation.
  {
    const state = await stateOf(trader, token, setting.treasury);
    const quote = quoteBuyOn(state.pool, DEFAULT_BUY_LAMPORTS);
    const nobody = await generateKeyPairSigner();
    const { wsol: missing } = await findTraderAccounts(
      nobody.address,
      WSOL_MINT_ADDRESS
    );
    const signedBefore = trader.signed;
    const outcome = quote
      ? await sendTrade(
          { network, sign: trader.sign },
          {
            wallet: trader.wallet,
            instructions: (signer) =>
              getTradeInstructionsFor(state.venue, state.pool, {
                trader: signer,
                side: "buy",
                amountIn: DEFAULT_BUY_LAMPORTS,
                minimumOut: minimumOut(quote.amountOut),
                referralAccount: missing,
              }),
          }
        ).then(
          () => "sent",
          (error: unknown) => reasonOf(error)
        )
      : "no quote";
    say(`${name}: a buy that names a referral account which doesn't exist`);
    check(
      "refused in the simulation by the program (an account that isn't there), and nothing signed",
      outcome === `refused, program error ${ANCHOR_ACCOUNT_NOT_INITIALIZED}` &&
        trader.signed === signedBefore,
      outcome
    );
  }

  // 4. Everything sold again: the holder is gone from the request.
  if (bought) {
    const sold = await tradeAndCheck(
      `${name}: everything sold again`,
      trader,
      token,
      setting,
      "sell",
      (member) => member.holding
    );
    if (sold && holdersBefore !== null) {
      const seconds = await holdersReach(token, holdersBefore);
      check(
        "the holders request no longer shows them",
        seconds !== null,
        seconds === null
          ? "not within 40 seconds"
          : `${seconds} seconds after the sale was confirmed`
      );
    }
  }
}

// ---------------------------------------------------------------- run

try {
  const members = await generatedMembers();
  if (steps.length === 0) await survey(members);
  for (const step of steps) {
    if (step.kind === "run") await run(members, step);
    else if (step.kind === "sell") await sell(members, step);
    else await checks(members, step);
  }
  if (steps.length > 0)
    say(
      failures.length === 0
        ? "all checks passed"
        : `FAILED: ${failures.join("; ")}`
    );
  process.exit(failures.length === 0 ? 0 : 1);
} catch (error) {
  // The kind of error and nothing of its text: that could name the RPC URL,
  // which may carry an API key.
  console.error(
    `[${TAG}] stopped: ${error instanceof Error ? error.name : "error"}`
  );
  process.exit(1);
}
