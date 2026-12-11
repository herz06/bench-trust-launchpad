/**
 * 23-dlmm-recorded
 *
 * What the real DLMM Pro did, held against Meteora's SDK
 * (`@meteora-ag/dlmm-pro-sdk`, pinned in spike/).
 *
 * The record is anchor/programs/bench/tests/fixtures/dlmm.vectors.json: the
 * program's test anchor/programs/bench/tests/dlmm_vectors.rs ran Bench's
 * program against mainnet's DLMM Pro build in LiteSVM and wrote down
 * launches, trades, fee claims and pulls (the pool's accounts just before
 * each, and what happened), and every call Bench's instructions made into
 * DLMM Pro. Script 22 asked the SDK about pools it made up; this one asks it
 * about what the real program did:
 *
 * 1. every recorded account decodes with the SDK's own decoders, and is the
 *    pool Bench creates, standing where the record says;
 * 2. trades: the SDK's own quote on the accounts before a trade is what the
 *    program did, and for a refused trade the SDK says why;
 * 3. claims: what the SDK says the position can claim is what the pool paid;
 * 4. launches: the SDK's quote of the trusted sale's buy on the fresh pool
 *    is what the launch bought;
 * 5. pulls: what a pull took, beside the SDK's figure for the position;
 * 6. calls: each call decoded and named by the SDK's interface, every
 *    address the SDK derives in its place, and the SDK's own instruction
 *    built for it and compared byte for byte.
 *
 * Nothing here reaches a chain and no key is read. Where the SDK wants a
 * connection it gets one that hands back the recorded accounts and nothing
 * else of DLMM Pro's. Beside them it holds what the record doesn't and the
 * SDK asks for: the two mints, as classic SPL Token mints (the pool's own
 * flags say so; the SDK looks at who owns them), and a clock, set to the
 * second each pool was created (the fee schedule runs 2^32 - 1 seconds from
 * there, and part 2 checks that the time within it changes no quote).
 *
 * What the record doesn't hold, and what stands in for it:
 * - the pool just before a launch's buy (a launch's accounts are from right
 *   after it): the recorded pool with its price and its current tick put
 *   back on the floor, which is all that a buy inside the range changes of
 *   what a quote reads;
 * - the accounts between the calls of one instruction: a pull's own sale is
 *   quoted on the pool as the pull has it for that moment, put together
 *   here from the accounts before (the position's liquidity taken out, the
 *   order placed);
 * - the token vault, and the size of the trusted sale behind a recorded
 *   launch call: ten calls take an amount or tick arrays that only the
 *   instruction's own run decides (a pull's sale and its add again, a
 *   launch's add once the guard is out, and its buy). For those the SDK's
 *   instruction is built with the call's own amount and tick arrays, and
 *   counted apart from the 26 built from the record alone. The guard's own
 *   calls (since step 58: its add in the first step, its removal and the
 *   free moves back to the floor in the second) are among those 26.
 *
 * It prints one line for each group of checks and writes the same counts to
 * spike/results/23-dlmm-recorded.json, which is the same on every run (no
 * time, no address, no path). Any failed check ends it with exit code 1.
 *
 * Two differences from the SDK are known and explained. They are printed in
 * full under DIFFERENCES and don't fail the run; each is told by its exact
 * shape, and anything else fails:
 * - for a swap into a pool that holds nothing the record names two tick
 *   arrays, where the SDK's rule names none (the record's come from the
 *   Rust tests' own rule);
 * - Bench names a pool's bitmap extension in every call that takes one,
 *   once a stranger has created it. The SDK's builders for liquidity and
 *   orders name it only if a tick array lies outside the pool's own bitmap,
 *   which none of Bench's does. Told to name it, the SDK builds the same
 *   instruction.
 *
 * Run (from spike/):
 *   npx ts-node scripts/23-dlmm-recorded.ts           writes the result
 *   npx ts-node scripts/23-dlmm-recorded.ts --check   writes nothing, and
 *                                                     fails if the committed
 *                                                     result isn't what it
 *                                                     would write
 */
import fs from "fs";
import path from "path";
import BN from "bn.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SystemProgram,
  type AccountInfo,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  BITMAP_SIZE,
  DLMM_PRO_PROGRAM_ID,
  DlmmProClient,
  DlmmProIDL,
  LIMIT_ORDER_PROTOCOL_FEE_BPS,
  MAX_BASIS_POINT,
  MM_PROTOCOL_FEE_BPS,
  PoolError,
  PoolErrorCode,
  PoolType,
  bondingCurveActivationParameters,
  decodePoolExtensionsFromData,
  decodePositionsFromData,
  decodeTicksFromData,
  deriveDynamicConfig,
  deriveLimitOrder,
  deriveOracle,
  derivePool,
  derivePoolAuthority,
  derivePosition,
  deriveReserve,
  deriveTickArray,
  deriveTickArrayBitmapExtension,
  encodeMarketCapSchedulerBaseFeeData,
  findNftAccount,
  getAmountsFromLiquidity,
  getBaseFeeNumerator,
  getLiquidityFromAmounts,
  getSqrtPriceFromTickId,
  getTokenProgram,
  liquidityBitmap,
  openActivationParameters,
  quoteExactIn,
  tickArraysForRanges,
  tickArraysForSwap,
  tickArraysForTickIds,
  tickIndexFromId,
  type DecodedPoolExtensions,
  type DecodedPosition,
  type DecodedTick,
  type Pool,
  type PositionArray,
  type QuoteExactInResult,
  type TickArray,
} from "@meteora-ag/dlmm-pro-sdk";

const SDK_VERSION = "0.2.0-rc.0";

const REPO = path.resolve(__dirname, "..", "..");
const RECORD_NAME = "anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
const RECORD_FILE = path.join(REPO, ...RECORD_NAME.split("/"));
const INTERFACE_FILE = path.join(REPO, "anchor", "idls", "dlmm_pro.json");
const RESULT_FILE = path.join(
  REPO,
  "spike",
  "results",
  "23-dlmm-recorded.json"
);

// ---------------------------------------------------------- the record

/** Where a pool stands: its price, its current tick, its active liquidity. */
interface Standing {
  sqrtPrice: string;
  tickCurrent: number;
  liquidity: string;
}

/** The accounts a page reads of a token's pool, base64. */
interface Accounts {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
  position: string;
}

/** DLMM Pro's swap event: its fields, and its bytes from the discriminator on. */
interface RecordedSwap {
  preTick: number;
  postTick: number;
  preSqrtPrice: string;
  postSqrtPrice: string;
  swapForY: boolean;
  amountIn: string;
  amountLeft: string;
  amountOut: string;
  mmFee: string;
  protocolFee: string;
  limitOrderFee: string;
  hostFee: string;
  partnerFee: string;
  feesOnInput: boolean;
  feesOnTokenX: boolean;
  bytes: string;
}

interface Token {
  name: string;
  mint: string;
  owner: string;
  tokenState: string;
  pool: string;
  oracle: string;
  reserveX: string;
  reserveY: string;
  position: string;
  positionNftMint: string;
  positionNftAccount: string;
  floorTickArray: string;
  topTickArray: string;
  bitmapExtension: string;
  orderNftMint: string;
  orderNftAccount: string;
  limitOrder: string;
}

interface Launch extends Accounts {
  presaleLamports: string;
  tokensBought: string;
  after: Standing;
}

interface Trade extends Accounts {
  note: string;
  side: "buy" | "sell";
  amountIn: string;
  /** "floor", "top" or "floor,top". */
  tickArrays: string;
  before: Standing;
  landed: boolean;
  amountOut?: string;
  event?: RecordedSwap;
  after?: Standing;
  /** DLMM Pro's error code, where it refused. */
  error?: number;
}

interface Claim extends Accounts {
  note: string;
  before: Standing;
  landed: boolean;
  feesLamports: string;
}

interface Pull extends Accounts {
  note: string;
  before: Standing;
  after: Standing;
  vaultTokens: string;
  vaultTokensAfter: string;
  orderLamports: string;
  orderSaleTokens: string;
  liquidityLamports: string;
  feesLamports: string;
  tokensSold: string;
  saleEvent?: RecordedSwap;
}

interface RecordedCall {
  accounts: { address: string }[];
  /** Hex. */
  data: string;
}

/** One of Bench's instructions: its calls into DLMM Pro, and the pool's accounts before it where the pool existed. */
interface Calls extends Partial<Accounts> {
  token: string;
  instruction: string;
  payer: string;
  calls: RecordedCall[];
}

interface Record_ {
  dlmmProgram: { address: string; sha256: string };
  benchProgram: string;
  dlmmConfig: string;
  template: {
    tickSpacing: number;
    floorTick: number;
    topTick: number;
    floorSqrtPrice: string;
    topSqrtPrice: string;
    feeSqrtPriceStepBps: number;
    orderLamports: string;
    orderSaleTokens: string;
  };
  tokens: Token[];
  launches: Launch[];
  trades: Trade[];
  claims: Claim[];
  pulls: Pull[];
  calls: Calls[];
}

const RECORD: Record_ = JSON.parse(fs.readFileSync(RECORD_FILE, "utf8"));
const T = RECORD.template;

// ------------------------------------------------------ Bench's own part
//
// What Bench's program brings to its calls and the SDK can't know. From the
// program's source, not from the record: so an SDK instruction built with
// them is built without looking at the call it is compared with.

/** Bench's program addresses, by their seeds (anchor/programs/bench/src/lib.rs). */
const BENCH_PROGRAM = new PublicKey(RECORD.benchProgram);
function benchAddress(seed: string, ...keys: PublicKey[]): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...keys.map((key) => key.toBuffer())],
    BENCH_PROGRAM
  )[0];
}

/**
 * Bench's config on DLMM Pro, which every pool of the record was created
 * through: number 3031 of the program's PDA of the seed `dlmm_pool_creator`,
 * the config's only pool creator authority. Meteora created it on
 * 2026-12-10, at the same address on mainnet and devnet; part 1 holds the
 * SDK's derivation to that address.
 */
const BENCH_POOL_CREATOR = benchAddress("dlmm_pool_creator");
const BENCH_CONFIG_INDEX = 3031;
const BENCH_CONFIG = deriveDynamicConfig(
  BENCH_POOL_CREATOR,
  BENCH_CONFIG_INDEX
);
const BENCH_CONFIG_ADDRESS = new PublicKey(
  "DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2"
);

/** Every Bench token: 21,000,000 tokens of 6 decimals, all in its vault until its launch. */
const SUPPLY = 21_000_000_000_000n;
/**
 * What a launch's first step puts into the pool from the vault and its
 * second takes out again, since step 58: 1,000 tokens (the program's
 * LAUNCH_GUARD_TOKENS; script 22 holds it too).
 */
const LAUNCH_GUARD_TOKENS = 1_000_000_000n;
/** Bench's fee schedule (docs/fee-schedule.md): 1.5% falling by 0.06% in each of 19 steps, for good. */
const FEE = {
  baseFeeMode: 3,
  cliffFeeNumerator: 15_000_000n,
  reductionFactor: 600_000n,
  numberOfPeriod: 19,
  schedulerExpirationDuration: 0xffff_ffff,
};
/** A pull sells at most half the vault (`DROP_DIVISOR`). */
const DROP_DIVISOR = 2n;
/** The position is slot 0 of the program's position array, from the floor to the top. */
const RANGE = { tickLowerId: T.floorTick, tickUpperId: T.topTick };
const SLOT_0 = liquidityBitmap([0]);

// ------------------------------------------------------------ small things

const bn = (value: bigint | number | string): BN => new BN(value.toString());
const big = (value: BN | bigint | number | string): bigint =>
  BigInt(value.toString());

/**
 * Whether a value is an address. By what it can do, not by its class: the
 * SDK's own copy of web3.js makes keys of another `PublicKey` class than
 * this script's.
 */
function isKey(value: unknown): value is PublicKey {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toBase58?: unknown }).toBase58 === "function"
  );
}

/** Anything a check compares, as text. */
function text(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (BN.isBN(value)) return value.toString();
  if (isKey(value)) return value.toBase58();
  if (typeof value === "object") return stable(value);
  return String(value);
}

/** A value as plain data: numbers that may not fit a double as decimal strings, keys in base58. */
function plain(value: unknown): unknown {
  if (BN.isBN(value)) return value.toString();
  if (typeof value === "bigint") return value.toString();
  if (isKey(value)) return value.toBase58();
  if (Buffer.isBuffer(value)) return [...value];
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item)])
    );
  return value;
}

/** JSON with every object's keys in order, so that two equal values are equal text. */
function stable(value: unknown): string {
  const sorted = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(sorted)
      : item !== null && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, inner]) => [key, sorted(inner)])
          )
        : item;
  return JSON.stringify(sorted(plain(value)));
}

function tokenNamed(name: string): Token {
  const found = RECORD.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`the record has no token "${name}"`);
  return found;
}

/** The SDK's name for what it threw; anything else is a fault of this script. */
function refusal(error: unknown): PoolError {
  if (error instanceof PoolError) return error;
  throw error;
}

// ---------------------------------------------------------------- checks

/** One group of checks: what it holds, and how many passed. */
class Group {
  passed = 0;
  failed = 0;
  constructor(
    readonly part: string,
    readonly what: string
  ) {}
}

const GROUPS: Group[] = [];
/** Every failed check, in full. */
const FAILURES: { group: Group; where: string; detail: string }[] = [];
/** What is known to differ from the SDK and why: stated, not failed. */
const DIFFERENCES: { part: string; where: string; what: string }[] = [];

function group(part: string, what: string): Group {
  const made = new Group(part, what);
  GROUPS.push(made);
  return made;
}

function check(
  g: Group,
  where: string,
  holds: boolean,
  detail: () => string
): boolean {
  if (holds) g.passed++;
  else {
    g.failed++;
    FAILURES.push({ group: g, where, detail: detail() });
  }
  return holds;
}

/** One check of several things at once: each a name, what the SDK says and what the record says. */
function same(
  g: Group,
  where: string,
  pairs: [what: string, sdk: unknown, recorded: unknown][]
): boolean {
  const off = pairs.filter(([, sdk, recorded]) => text(sdk) !== text(recorded));
  return check(g, where, off.length === 0, () =>
    off
      .map(
        ([what, sdk, recorded]) =>
          `${what}: the SDK ${text(sdk)}, the record ${text(recorded)}`
      )
      .join("; ")
  );
}

// ------------------------------------------- the chain the SDK is shown

/**
 * A stand-in for web3.js's Connection that hands back the accounts it was
 * given and nothing else, as in script 22: the SDK's client reads through
 * it, so its own fetching and decoding run on the recorded bytes. It notes
 * every address the SDK asked for in vain.
 */
class World {
  private readonly accounts = new Map<string, AccountInfo<Buffer>>();
  readonly missing: string[] = [];
  readonly connection: Connection;
  readonly client: DlmmProClient;

  constructor() {
    const read = (address: PublicKey) => {
      const found = this.accounts.get(address.toBase58()) ?? null;
      if (!found) this.missing.push(address.toBase58());
      return found;
    };
    this.connection = {
      getAccountInfo: async (address: PublicKey) => read(address),
      getMultipleAccountsInfo: async (addresses: PublicKey[]) =>
        addresses.map(read),
    } as unknown as Connection;
    this.client = new DlmmProClient(this.connection, "confirmed");
    // Wrapped SOL: a classic SPL Token mint.
    this.set(NATIVE_MINT, TOKEN_PROGRAM_ID, Buffer.alloc(82));
  }

  set(address: PublicKey, owner: PublicKey, data: Buffer): void {
    this.accounts.set(address.toBase58(), {
      data,
      owner,
      executable: false,
      lamports: 1_000_000_000,
      rentEpoch: 0,
    });
  }

  /** The clock sysvar at a time in seconds; the slot and the epoch are 0. */
  setClock(timestamp: bigint): void {
    const data = Buffer.alloc(40);
    data.writeBigInt64LE(timestamp, 32);
    this.set(
      SYSVAR_CLOCK_PUBKEY,
      new PublicKey("Sysvar1111111111111111111111111111111111111"),
      data
    );
  }
}

/** The SDK's own coder, for everything the interface file describes. */
const CODER = new World().client.program.coder;
/** The part of it that reads a call's data as its name and its arguments. */
const INSTRUCTION_CODER = CODER.instruction as unknown as {
  decode(data: Buffer): { name: string; data: object } | null;
};

/** A token's addresses as keys. */
function keysOf(token: Token) {
  const key = (address: string) => new PublicKey(address);
  return {
    mint: key(token.mint),
    owner: key(token.owner),
    tokenState: key(token.tokenState),
    pool: key(token.pool),
    oracle: key(token.oracle),
    reserveX: key(token.reserveX),
    reserveY: key(token.reserveY),
    position: key(token.position),
    positionNftMint: key(token.positionNftMint),
    positionNftAccount: key(token.positionNftAccount),
    floorTickArray: key(token.floorTickArray),
    topTickArray: key(token.topTickArray),
    bitmapExtension: key(token.bitmapExtension),
    orderNftMint: key(token.orderNftMint),
    orderNftAccount: key(token.orderNftAccount),
    limitOrder: key(token.limitOrder),
  };
}

/** A recorded set of accounts as the SDK decodes it. */
interface Decoded {
  pool: Pool;
  extensions: DecodedPoolExtensions;
  floor: { header: TickArray; ticks: DecodedTick[] };
  top: { header: TickArray; ticks: DecodedTick[] };
  position: { header: PositionArray; slots: DecodedPosition[] };
}

const data = (base64: string): Buffer => Buffer.from(base64, "base64");

/** Every account of a set through the SDK's decoders. They throw for bytes that aren't the account. */
function decode(vector: Accounts): Decoded {
  const tickArray = (bytes: Buffer) => ({
    header: CODER.accounts.decode("tickArray", bytes) as TickArray,
    // No Bench pool has rewards: its ticks and slots are the plain ones.
    ticks: decodeTicksFromData(bytes, false) as DecodedTick[],
  });
  const position = data(vector.position);
  return {
    pool: CODER.accounts.decode("pool", data(vector.pool)) as Pool,
    extensions: decodePoolExtensionsFromData(data(vector.pool)),
    floor: tickArray(data(vector.floorTickArray)),
    top: tickArray(data(vector.topTickArray)),
    position: {
      header: CODER.accounts.decode("positionArray", position) as PositionArray,
      slots: decodePositionsFromData(position, false) as DecodedPosition[],
    },
  };
}

/**
 * A chain that holds one recorded set of accounts, the token's mint and
 * wrapped SOL's, and a clock `after` seconds past the pool's creation.
 */
function worldOf(vector: Accounts, after = 0n): World {
  const token = keysOf(tokenNamed(vector.token));
  const world = new World();
  world.set(token.mint, TOKEN_PROGRAM_ID, Buffer.alloc(82));
  world.set(token.pool, DLMM_PRO_PROGRAM_ID, data(vector.pool));
  world.set(
    token.floorTickArray,
    DLMM_PRO_PROGRAM_ID,
    data(vector.floorTickArray)
  );
  world.set(token.topTickArray, DLMM_PRO_PROGRAM_ID, data(vector.topTickArray));
  world.set(token.position, DLMM_PRO_PROGRAM_ID, data(vector.position));
  const created = CODER.accounts.decode("pool", data(vector.pool)) as Pool;
  world.setClock(big(created.activationPoint) + after);
  return world;
}

/** The last second of a Bench pool's fee schedule, counted from its creation. */
const SCHEDULE_SECONDS = BigInt(FEE.schedulerExpirationDuration);

/** A tick array's address as the record names it. */
function arrayName(token: Token, address: PublicKey): string {
  const text = address.toBase58();
  return text === token.floorTickArray
    ? "floor"
    : text === token.topTickArray
      ? "top"
      : text;
}

/** The bit of tick array `index` in the pool's own bitmap of 16 u64. */
function bitmapWith(indexes: number[]): BN[] {
  const limbs = Array.from({ length: 16 }, () => 0n);
  for (const index of indexes) {
    const offset = index + BITMAP_SIZE;
    if (offset < 0 || offset >= 2 * BITMAP_SIZE)
      throw new Error("outside the pool's bitmap");
    limbs[offset >> 6] |= 1n << BigInt(offset & 63);
  }
  return limbs.map(bn);
}

/** The SDK's pure quote on decoded accounts, at the second the pool was created. */
function pureQuote(
  token: Token,
  pool: Pool,
  extensions: DecodedPoolExtensions,
  tickArrays: { header: TickArray; ticks: DecodedTick[] }[],
  swapForY: boolean,
  amount: bigint
): QuoteExactInResult {
  return quoteExactIn({
    poolAddress: new PublicKey(token.pool),
    pool,
    poolActivation: extensions.activation ?? null,
    tickArrays: tickArrays.map(({ header, ticks }) => ({
      pool: header.pool,
      tickIndex: header.tickIndex,
      ticks,
    })),
    bitmapExtension: null,
    inputAmount: bn(amount),
    swapForY,
    hasReferral: false,
    swapper: null,
    currentSlot: new BN(0),
    currentTimestamp: pool.activationPoint,
    epoch: 0n,
    inputMint: null,
    outputMint: null,
  });
}

/**
 * Meteora's part of a swap's fee in a pool from a config, by the SDK's
 * constant: a tenth of the fee, rounded down (MM_PROTOCOL_FEE_BPS; a launch
 * pool gives a fifth), beside what the fee's own parts say Meteora got. A
 * referral's and a partner's parts come out of Meteora's. Null where that
 * rule doesn't decide: an order was filled (its fee is shared by a
 * rule of its own: part 5), or the positions got nothing (a swap too small
 * to move anything: its whole fee is Meteora's).
 */
function configPoolShare(fee: {
  mmFee: BN | string;
  protocolFee: BN | string;
  limitOrderFee: BN | string;
  hostFee: BN | string;
  partnerFee: BN | string;
}): { aTenth: bigint; meteoras: bigint } | null {
  const positions = big(fee.mmFee);
  const meteoras =
    big(fee.protocolFee) + big(fee.hostFee) + big(fee.partnerFee);
  if (big(fee.limitOrderFee) !== 0n || positions === 0n) return null;
  return {
    aTenth:
      ((positions + meteoras) * BigInt(MM_PROTOCOL_FEE_BPS)) /
      BigInt(MAX_BASIS_POINT),
    meteoras,
  };
}

// ------------------------------------------------------ events and calls

/** Anchor writes the SDK's names in camel case; the interface file in snake case. */
const camel = (name: string): string =>
  name.replace(/_+([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

/** A recorded swap event's bytes through the SDK's interface. */
function decodeSwapEvent(event: RecordedSwap): Record<string, unknown> {
  const decoded = CODER.events.decode(
    Buffer.from(event.bytes, "hex").toString("base64")
  );
  if (!decoded || decoded.name.toLowerCase() !== "evtswap")
    throw new Error("not a swap event");
  return decoded.data as Record<string, unknown>;
}

/** A recorded swap event against its own bytes as the SDK reads them: what to compare. */
function eventPairs(
  event: RecordedSwap,
  token: Token
): [string, unknown, unknown][] {
  let read: Record<string, unknown>;
  try {
    read = decodeSwapEvent(event);
  } catch (error) {
    return [["the event's bytes", `unreadable: ${error}`, "a swap event"]];
  }
  return [
    ["pool", read.pool, token.pool],
    ["preTickId", read.preTickId, event.preTick],
    ["postTickId", read.postTickId, event.postTick],
    ["preSqrtPrice", read.preSqrtPrice, event.preSqrtPrice],
    ["postSqrtPrice", read.postSqrtPrice, event.postSqrtPrice],
    ["swapForY", read.swapForY, event.swapForY],
    ["amountIn", read.amountIn, event.amountIn],
    ["amountLeft", read.amountLeft, event.amountLeft],
    ["amountOut", read.amountOut, event.amountOut],
    ["transferFeeIn", read.transferFeeIn, "0"],
    ["transferFeeOut", read.transferFeeOut, "0"],
    ["mmFee", read.mmFee, event.mmFee],
    ["protocolFee", read.protocolFee, event.protocolFee],
    ["limitOrderFee", read.limitOrderFee, event.limitOrderFee],
    ["hostFee", read.hostFee, event.hostFee],
    ["partnerFee", read.partnerFee, event.partnerFee],
    ["feesOnInput", read.feesOnInput, event.feesOnInput],
    ["feesOnTokenX", read.feesOnTokenX, event.feesOnTokenX],
  ];
}

interface IdlAccountItem {
  name: string;
  address?: string;
  /** A group of accounts (an Anchor composite). */
  accounts?: IdlAccountItem[];
}

const flatten = (items: IdlAccountItem[]): IdlAccountItem[] =>
  items.flatMap((item) => (item.accounts ? flatten(item.accounts) : [item]));

/** DLMM Pro's instructions by their first 8 bytes, with the interface file's own names. */
const INSTRUCTIONS = new Map(
  (
    DlmmProIDL.instructions as unknown as {
      name: string;
      discriminator: number[];
      accounts: IdlAccountItem[];
    }[]
  ).map((instruction) => [
    Buffer.from(instruction.discriminator).toString("hex"),
    { name: instruction.name, accounts: flatten(instruction.accounts) },
  ])
);

/** The address Anchor's events go through: `["__event_authority"]`. The SDK has no function for it; its own instructions name it. */
const EVENT_AUTHORITY = PublicKey.findProgramAddressSync(
  [Buffer.from("__event_authority")],
  DLMM_PRO_PROGRAM_ID
)[0];

/** How DLMM Pro, like any Anchor program, is told that an optional account is left out. */
const NONE = DLMM_PRO_PROGRAM_ID;

/** An amount that only the run of Bench's instruction decides. */
const DECIDED_INSIDE = "decided inside the instruction";

// =================================================================== 1

function tokensPart(): void {
  const derived = group(
    "1",
    "tokens: every address is the one the SDK derives (the pool is the pair's pool through Bench's config)"
  );
  const own = group(
    "1",
    "tokens: Bench's own addresses are the ones its seeds give"
  );
  // Bench's config is the one Meteora created for the program's PDA, and
  // the one the record says its pools were created through.
  same(derived, "Bench's config", [
    ["config", BENCH_CONFIG, BENCH_CONFIG_ADDRESS],
    ["the record's", BENCH_CONFIG, new PublicKey(RECORD.dlmmConfig)],
  ]);
  for (const token of RECORD.tokens) {
    const k = keysOf(token);
    // A pool through a config: its address follows from the config and the
    // two mints.
    const pool = derivePool(BENCH_CONFIG, k.mint, NATIVE_MINT);
    const tickArray = (tick: number) =>
      deriveTickArray(pool, tickIndexFromId(tick, T.tickSpacing));
    const pairs: [string, PublicKey, PublicKey][] = [
      ["pool", pool, k.pool],
      ["oracle", deriveOracle(pool), k.oracle],
      ["reserveX", deriveReserve(k.mint, pool), k.reserveX],
      ["reserveY", deriveReserve(NATIVE_MINT, pool), k.reserveY],
      [
        "bitmapExtension",
        deriveTickArrayBitmapExtension(pool),
        k.bitmapExtension,
      ],
      ["floorTickArray", tickArray(T.floorTick), k.floorTickArray],
      ["topTickArray", tickArray(T.topTick), k.topTickArray],
      ["position", derivePosition(k.positionNftMint), k.position],
      [
        "positionNftAccount",
        findNftAccount(k.positionNftMint, k.tokenState),
        k.positionNftAccount,
      ],
      ["limitOrder", deriveLimitOrder(k.orderNftMint), k.limitOrder],
      [
        "orderNftAccount",
        findNftAccount(k.orderNftMint, k.tokenState),
        k.orderNftAccount,
      ],
    ];
    for (const [what, sdk, recorded] of pairs)
      same(derived, `${token.name}: ${what}`, [[what, sdk, recorded]]);
    const seeded: [string, PublicKey, PublicKey][] = [
      ["tokenState", benchAddress("token_state", k.owner), k.tokenState],
      [
        "positionNftMint",
        benchAddress("dlmm_position_nft_mint", k.mint),
        k.positionNftMint,
      ],
      [
        "orderNftMint",
        benchAddress("dlmm_order_nft_mint", k.mint),
        k.orderNftMint,
      ],
    ];
    for (const [what, seedsGive, recorded] of seeded)
      check(
        own,
        `${token.name}: ${what}`,
        seedsGive.equals(recorded),
        () => `the seeds give ${seedsGive}, the record ${recorded}`
      );
  }
}

/** Every recorded set of accounts, with where the pool stood when they were read. */
function everySet(): {
  at: string;
  vector: Accounts;
  standing: Standing | null;
}[] {
  return [
    ...RECORD.launches.map((vector, i) => ({
      at: `launches[${i}] ${vector.token}`,
      vector,
      standing: vector.after,
    })),
    ...RECORD.trades.map((vector, i) => ({
      at: `trades[${i}] ${vector.token}`,
      vector,
      standing: vector.before,
    })),
    ...RECORD.claims.map((vector, i) => ({
      at: `claims[${i}] ${vector.token}`,
      vector,
      standing: vector.before,
    })),
    ...RECORD.pulls.map((vector, i) => ({
      at: `pulls[${i}] ${vector.token}`,
      vector,
      standing: vector.before,
    })),
    ...RECORD.calls.flatMap((vector, i) =>
      vector.pool === undefined
        ? []
        : [
            {
              at: `calls[${i}] ${vector.token}`,
              vector: vector as Accounts,
              standing: null,
            },
          ]
    ),
  ];
}

function accountsPart(): void {
  const decodes = group(
    "1",
    "accounts: each decodes with the SDK's decoders, as the token's own"
  );
  const benchPool = group(
    "1",
    "accounts: the pool is the one Bench creates (through Bench's config, the PDA its partner without a share; mints, access rule, fee schedule, floor)"
  );
  const oneRange = group(
    "1",
    "accounts: one range, the position's, from the floor's tick to the top's"
  );
  const stands = group(
    "1",
    "accounts: the pool stands where the record says (price, tick, active liquidity)"
  );
  const target =
    (BigInt(T.topSqrtPrice) * BigInt(MAX_BASIS_POINT)) /
    BigInt(T.floorSqrtPrice);
  // The access rule: nobody named for swaps, the token state alone for
  // liquidity, swaps open from the start and the rest only at the target.
  const accessFor = (tokenState: PublicKey) => ({
    whitelistedSwap: PublicKey.default,
    whitelistedAddLiquidity: tokenState,
    whitelistedRemoveLiquidity: tokenState,
    activations: [
      openActivationParameters(),
      bondingCurveActivationParameters({ targetIncreaseBps: bn(target) }),
    ],
  });
  const feeData = encodeMarketCapSchedulerBaseFeeData({
    cliffFeeNumerator: bn(FEE.cliffFeeNumerator),
    reductionFactor: bn(FEE.reductionFactor),
    sqrtPriceStepBps: T.feeSqrtPriceStepBps,
    schedulerExpirationDuration: FEE.schedulerExpirationDuration,
    numberOfPeriod: FEE.numberOfPeriod,
  });
  const floorIndex = tickIndexFromId(T.floorTick, T.tickSpacing);
  const topIndex = tickIndexFromId(T.topTick, T.tickSpacing);

  for (const { at, vector, standing } of everySet()) {
    const token = tokenNamed(vector.token);
    const k = keysOf(token);
    let d: Decoded;
    try {
      d = decode(vector);
    } catch (error) {
      check(decodes, at, false, () => `the SDK's decoder: ${error}`);
      continue;
    }
    // Each account is DLMM Pro's account of this token's pool.
    same(decodes, `${at}: pool`, [
      ["tokenXMint", d.pool.tokenXMint, k.mint],
      ["tokenYMint", d.pool.tokenYMint, NATIVE_MINT],
      ["reserveX", d.pool.reserveX, k.reserveX],
      ["reserveY", d.pool.reserveY, k.reserveY],
    ]);
    for (const [which, array, index, tick] of [
      ["floorTickArray", d.floor, floorIndex, T.floorTick],
      ["topTickArray", d.top, topIndex, T.topTick],
    ] as const) {
      const [only] = array.ticks;
      same(decodes, `${at}: ${which}`, [
        ["pool", array.header.pool, k.pool],
        ["tickIndex", array.header.tickIndex, index],
        ["ticks", array.ticks.length, 1],
        ["tick", only?.tickId, tick],
        // The price DLMM Pro keeps for the tick is the SDK's.
        ["its price", only?.sqrtPrice, getSqrtPriceFromTickId(tick)],
      ]);
    }
    const [slot] = d.position.slots;
    same(decodes, `${at}: position`, [
      ["pool", d.position.header.pool, k.pool],
      ["nftMint", d.position.header.nftMint, k.positionNftMint],
      ["slots", d.position.slots.length, 1],
      ["tickLowerId", slot?.tickLowerId, T.floorTick],
      ["tickUpperId", slot?.tickUpperId, T.topTick],
    ]);

    same(benchPool, at, [
      ["creator", d.pool.creator, k.tokenState],
      ["tickSpacing", d.pool.tickSpacing, T.tickSpacing],
      ["initSqrtPrice", d.pool.initSqrtPrice, T.floorSqrtPrice],
      ["baseFeeMode", d.pool.feeConfig.baseFee.baseFeeMode, FEE.baseFeeMode],
      ["base fee data", d.pool.feeConfig.baseFee.data, feeData],
      ["dynamic fee", d.pool.feeConfig.dynamicFee.initialized, 0],
      ["collectFeeMode (SOL only)", d.pool.collectFeeMode, 1],
      ["activationType (seconds)", d.pool.activationType, 1],
      ["poolType (a config's)", d.pool.poolType, PoolType.Dynamic],
      // The config names its pool creator authority, the program's PDA, as
      // each pool's partner, and gives it no share of Meteora's part:
      // nothing is set aside for it.
      ["partner (the PDA)", d.pool.poolPartner.partner, BENCH_POOL_CREATOR],
      ["partnerFeeBps", d.pool.partnerFeeBps, 0],
      [
        "the partner's fees (none)",
        [d.pool.poolPartner.pendingFeeX, d.pool.poolPartner.pendingFeeY],
        ["0", "0"],
      ],
      [
        "token flags (classic SPL)",
        [d.pool.tokenXFlag, d.pool.tokenYFlag],
        [0, 0],
      ],
      ["poolStatus", d.pool.poolStatus, 0],
      // The access rule and no other extension.
      ["extensions", [d.pool.extensions, d.extensions.rewards], [2, undefined]],
      ["access rule", d.extensions.activation, accessFor(k.tokenState)],
      // A stranger paid for one token's bitmap extension.
      [
        "isBitmapExtensionInitialized",
        d.pool.isBitmapExtensionInitialized,
        token.name === "calls-with-extension" ? 1 : 0,
      ],
    ]);

    // One range: what begins on the floor's tick ends on the top's, and it
    // is the position's liquidity, all of it unlocked. No order at either.
    const [floor] = d.floor.ticks;
    const [top] = d.top.ticks;
    const liquidity = slot.unlockedLiquidity;
    same(oneRange, at, [
      ["floor liquidityNet", floor.liquidityNet, liquidity],
      ["floor liquidityGross", floor.liquidityGross, liquidity],
      ["top liquidityNet", top.liquidityNet, liquidity.neg()],
      ["top liquidityGross", top.liquidityGross, liquidity],
      [
        "locked or vesting",
        [slot.permanentLockedLiquidity, slot.vestingLiquidity],
        ["0", "0"],
      ],
      [
        "orders",
        [floor, top].flatMap((tick) => [
          tick.openOrderAmount,
          tick.processedOrderRemainingAmount,
        ]),
        ["0", "0", "0", "0"],
      ],
      // Active exactly while the current tick is inside the range.
      [
        "active liquidity",
        d.pool.liquidity,
        d.pool.tickCurrentId >= T.floorTick && d.pool.tickCurrentId < T.topTick
          ? liquidity
          : "0",
      ],
    ]);

    if (standing)
      same(stands, at, [
        ["sqrtPrice", d.pool.sqrtPrice, standing.sqrtPrice],
        ["tickCurrentId", d.pool.tickCurrentId, standing.tickCurrent],
        ["liquidity", d.pool.liquidity, standing.liquidity],
      ]);
  }
}

// =================================================================== 2

/** What the SDK's client says of a trade: its quote and the tick arrays it names, or its refusal. */
type Quoted =
  | {
      quote: QuoteExactInResult;
      tickArrays: PublicKey[];
      extension: PublicKey | null;
    }
  | { refused: PoolError };

async function clientQuote(world: World, trade: Trade): Promise<Quoted> {
  try {
    const answer = await world.client.pool.quoteExactIn({
      pool: new PublicKey(tokenNamed(trade.token).pool),
      inputAmount: bn(trade.amountIn),
      swapForY: trade.side === "sell",
      hasReferral: false,
      swapper: null,
    });
    return {
      quote: answer.quote,
      tickArrays: answer.tickArrays,
      extension: answer.tickArrayBitmapExtension,
    };
  } catch (error) {
    return { refused: refusal(error) };
  }
}

/** A quote or a refusal as text, to tell whether two are the same. */
const quotedText = (quoted: Quoted): string =>
  "refused" in quoted
    ? `refused: ${PoolErrorCode[quoted.refused.code]}`
    : stable(quoted);

/** What the SDK said of each refused trade, for the result file. */
const REFUSED: {
  vector: string;
  note: string;
  error: number;
  name: string;
  sdk: string;
}[] = [];

async function tradesPart(): Promise<void> {
  const out = group(
    "2",
    "trades landed: the SDK's quote takes the whole amount and pays what the trader received"
  );
  const fees = group(
    "2",
    "trades landed: the fee's parts are the event's (positions, Meteora, orders, referral, partner; in SOL), and Meteora's is a config pool's tenth"
  );
  const after = group(
    "2",
    "trades landed: the pool afterwards (price, tick, active liquidity)"
  );
  const refused = group(
    "2",
    "trades refused: the SDK says why (an amount left over for 6020, its own LiquidityIsZero for 6023)"
  );
  const arrays = group(
    "2",
    "trades: the tick arrays the SDK names are the recorded ones, and no bitmap extension"
  );
  const events = group(
    "2",
    "trades landed: the event's bytes read by the SDK's interface are its recorded fields, and this trade's"
  );
  const clock = group(
    "2",
    "trades: the same from the SDK at the last second of the fee schedule"
  );

  for (const [i, trade] of RECORD.trades.entries()) {
    const at = `trades[${i}] ${trade.token}, a ${trade.side} of ${trade.amountIn}`;
    const token = tokenNamed(trade.token);
    const world = worldOf(trade);
    const quoted = await clientQuote(world, trade);
    const errorName =
      trade.error === undefined ? "" : (PoolErrorCode[trade.error] ?? "");

    // The same answer whatever the time within the schedule.
    const late = await clientQuote(worldOf(trade, SCHEDULE_SECONDS), trade);
    check(
      clock,
      at,
      quotedText(late) === quotedText(quoted),
      () =>
        `at the pool's creation ${quotedText(quoted)}, at the end ${quotedText(late)}`
    );

    if ("refused" in quoted) {
      // The SDK refuses outright: for the same reason as the program, with
      // the program's own error number.
      check(
        refused,
        at,
        !trade.landed && quoted.refused.code === trade.error,
        () =>
          `the SDK refuses with ${PoolErrorCode[quoted.refused.code]} (${quoted.refused.code}), the record: ${trade.landed ? "landed" : `refused with ${trade.error}`}`
      );
      REFUSED.push({
        vector: `trades[${i}]`,
        note: trade.note,
        error: trade.error ?? 0,
        name: errorName,
        sdk: `refuses: ${PoolErrorCode[quoted.refused.code]} (${quoted.refused.code}), before it names a tick array`,
      });
      // The SDK's rule for the tick arrays walks the pool's bitmap, which
      // is empty; the record's are what the test's swap was sent with.
      const picked = tickArraysForSwap({
        pool: new PublicKey(token.pool),
        poolState: decode(trade).pool,
        extensionState: null,
        swapForY: trade.side === "sell",
      });
      const names = picked.tickArrays
        .map((address) => arrayName(token, address))
        .join(",");
      if (names === "" && trade.tickArrays !== "")
        DIFFERENCES.push({
          part: "2",
          where: `trades[${i}] (${trade.note})`,
          what: `the record's tickArrays are "${trade.tickArrays}"; the SDK's tickArraysForSwap names none, because the pool's bitmap is empty. The record's come from the Rust tests' own rule (tests/common/dlmm.rs, dlmm_swap_arrays), which names the floor's and the top's whatever the pool holds. DLMM Pro refused the swap either way (${errorName}).`,
        });
      else same(arrays, at, [["tick arrays", names, trade.tickArrays]]);
      continue;
    }

    const { quote } = quoted;
    check(
      arrays,
      at,
      world.missing.length === 0 &&
        quoted.extension === null &&
        quoted.tickArrays
          .map((address) => arrayName(token, address))
          .join(",") === trade.tickArrays,
      () =>
        `the SDK names ${quoted.tickArrays.map((address) => arrayName(token, address)).join(",")}, extension ${quoted.extension}, the record ${trade.tickArrays}; asked in vain for ${world.missing.join(", ") || "nothing"}`
    );

    if (!trade.landed) {
      // The SDK quotes what the pool can take and says what is left over;
      // the program refuses such a swap whole.
      const left = big(quote.amountLeft);
      check(
        refused,
        at,
        trade.error === PoolErrorCode.NotConsumingFullAmountIn && left > 0n,
        () =>
          `the record: refused with ${trade.error}; the SDK: ${left} left over`
      );
      REFUSED.push({
        vector: `trades[${i}]`,
        note: trade.note,
        error: trade.error ?? 0,
        name: errorName,
        sdk: `a part: takes ${quote.consumedInAmount} of ${trade.amountIn} for ${quote.outAmount}, ${left} left over`,
      });
      continue;
    }
    const { event } = trade;
    if (!event || !trade.after || trade.amountOut === undefined)
      throw new Error(`${at}: landed without its event`);

    same(out, at, [
      ["amountLeft", quote.amountLeft, "0"],
      ["consumedInAmount", quote.consumedInAmount, trade.amountIn],
      ["outAmount (the trader's account)", quote.outAmount, trade.amountOut],
      ["outAmount (the event)", quote.outAmount, event.amountOut],
      ["received", quote.transferFeeExcludedOutAmount, trade.amountOut],
      [
        "transfer fees",
        [quote.transferFeeIn, quote.transferFeeOut],
        ["0", "0"],
      ],
    ]);
    const feeParts: [string, unknown, unknown][] = [
      ["mmFee", quote.mmFee, event.mmFee],
      ["protocolFee", quote.protocolFee, event.protocolFee],
      ["limitOrderFee", quote.limitOrderFee, event.limitOrderFee],
      ["hostFee", quote.hostFee, event.hostFee],
      ["partnerFee", quote.partnerFee, event.partnerFee],
      ["feesOnTokenX", quote.feesOnTokenX, event.feesOnTokenX],
    ];
    // By the event's own numbers, whatever the SDK reads from the pool.
    const share = configPoolShare(event);
    if (share)
      feeParts.push([
        "Meteora's part (a tenth of the fee)",
        share.aTenth,
        share.meteoras,
      ]);
    same(fees, at, feeParts);
    same(after, at, [
      ["nextSqrtPrice", quote.nextSqrtPrice, trade.after.sqrtPrice],
      ["nextTickId", quote.nextTickId, trade.after.tickCurrent],
      ["nextLiquidity", quote.nextLiquidity, trade.after.liquidity],
      ["the event's price", quote.nextSqrtPrice, event.postSqrtPrice],
      ["the event's tick", quote.nextTickId, event.postTick],
    ]);
    same(events, at, [
      ...eventPairs(event, token),
      // And it is this trade's, from where the pool stood.
      ["the trade's side", event.swapForY, trade.side === "sell"],
      ["the trade's amount", event.amountIn, trade.amountIn],
      ["the price before", event.preSqrtPrice, trade.before.sqrtPrice],
      ["the tick before", event.preTick, trade.before.tickCurrent],
    ]);
  }
}

// =================================================================== 3

async function claimsPart(): Promise<void> {
  const claimable = group(
    "3",
    "claims: what the SDK says the position can claim is what the pool paid, in SOL only"
  );
  for (const [i, claim] of RECORD.claims.entries()) {
    const at = `claims[${i}] ${claim.token}`;
    const token = tokenNamed(claim.token);
    const world = worldOf(claim);
    const fees = await world.client.position.getClaimableFees({
      pool: new PublicKey(token.pool),
      nftMint: new PublicKey(token.positionNftMint),
    });
    same(claimable, at, [
      ["feeY", fees.feeY, claim.feesLamports],
      ["feeX", fees.feeX, "0"],
      // A claim with nothing to pay is refused, by Bench.
      ["landed", claim.landed, claim.feesLamports !== "0"],
      ["asked in vain", world.missing, []],
    ]);
  }
}

// =================================================================== 4

function launchesPart(): void {
  const liquidity = group(
    "4",
    "launches: the liquidity the SDK works out for the whole supply is the pool's"
  );
  const bought = group(
    "4",
    "launches: the SDK's quote of the trusted sale's buy on the fresh pool is what it bought, and the pool after"
  );
  const cut = group(
    "4",
    "launches: Meteora's part of the buy's fee, as the pool counts it, is the SDK's, and a config pool's tenth"
  );
  for (const [i, launch] of RECORD.launches.entries()) {
    const at = `launches[${i}], a sale of ${launch.presaleLamports} lamports`;
    const token = tokenNamed(launch.token);
    const d = decode(launch);
    const [slot] = d.position.slots;
    const supplyMakes = getLiquidityFromAmounts({
      maxTokenX: bn(SUPPLY),
      maxTokenY: new BN(0),
      tickLowerId: T.floorTick,
      tickUpperId: T.topTick,
      tickCurrentId: T.floorTick,
      currentSqrtPrice: bn(T.floorSqrtPrice),
    });
    same(liquidity, at, [
      ["the pool's", supplyMakes, d.pool.liquidity],
      ["the position's", supplyMakes, slot.unlockedLiquidity],
      ["the record's", supplyMakes, launch.after.liquidity],
    ]);
    // The fresh pool: the recorded one, right after its launch, with the
    // price and the current tick put back on the floor. A buy inside the
    // range changes nothing else that a quote reads.
    const fresh: Pool = {
      ...d.pool,
      sqrtPrice: d.pool.initSqrtPrice,
      tickCurrentId: T.floorTick,
    };
    const quote = pureQuote(
      token,
      fresh,
      d.extensions,
      [d.floor, d.top],
      false,
      BigInt(launch.presaleLamports)
    );
    same(bought, at, [
      ["amountLeft", quote.amountLeft, "0"],
      ["outAmount", quote.outAmount, launch.tokensBought],
      ["nextSqrtPrice", quote.nextSqrtPrice, launch.after.sqrtPrice],
      ["nextTickId", quote.nextTickId, launch.after.tickCurrent],
      ["nextLiquidity", quote.nextLiquidity, launch.after.liquidity],
    ]);
    // The launch's buy is the pool's only trade so far.
    same(cut, at, [
      ["protocolFee", quote.protocolFee, d.pool.protocolFeeY],
      ["in the token", "0", d.pool.protocolFeeX],
      [
        "a tenth of the buy's fee",
        configPoolShare(quote)?.aTenth,
        d.pool.protocolFeeY,
      ],
    ]);
  }
}

// =================================================================== 5

/** One pull beside the SDK's figure for the position, for the result file. */
const PULLS: {
  vector: string;
  token: string;
  note: string;
  sdkLamports: string;
  liquidityLamports: string;
  difference: string;
  rule: string;
  tokensSold: string;
  saleProtocolFee: string;
  saleLimitOrderFee: string;
}[] = [];

function pullsPart(): void {
  const took = group(
    "5",
    "pulls: what the pull took is the SDK's SOL of the position, less Meteora's part of its own sale's fee; nothing on the floor or under twice the order"
  );
  const sold = group(
    "5",
    "pulls: it sold the lesser of the template's sale and half the vault after the SDK's removal"
  );
  const sale = group(
    "5",
    "pulls: the SDK's quote of that sale into an order at the floor is the sale's event, and ends on the floor"
  );
  const events = group(
    "5",
    "pulls: the sale event's bytes read by the SDK's interface are its recorded fields"
  );
  const after = group(
    "5",
    "pulls: afterwards exactly on the floor, or as before where nothing was taken"
  );

  for (const [i, pull] of RECORD.pulls.entries()) {
    const at = `pulls[${i}] ${pull.token}`;
    const token = tokenNamed(pull.token);
    const d = decode(pull);
    const [slot] = d.position.slots;
    const order = BigInt(pull.orderLamports);
    // What taking all of the position out pays, rounded down as a removal.
    const removal = getAmountsFromLiquidity({
      tickCurrentId: d.pool.tickCurrentId,
      tickLowerId: T.floorTick,
      tickUpperId: T.topTick,
      currentSqrtPrice: d.pool.sqrtPrice,
      liquidity: slot.unlockedLiquidity.neg(),
    });
    const sdkLamports = big(removal.amountY);
    const recorded = BigInt(pull.liquidityLamports);
    const event = pull.saleEvent;
    const onTheFloor = big(d.pool.sqrtPrice) <= BigInt(T.floorSqrtPrice);
    const rule = onTheFloor
      ? "on the floor: nothing to take"
      : sdkLamports < 2n * order
        ? "less than twice the order: the dust stays"
        : "everything, less Meteora's part of the sale's fee";
    const taken = !onTheFloor && sdkLamports >= 2n * order;
    const cost = event ? BigInt(event.protocolFee) : 0n;
    same(took, at, [
      ["took", taken ? sdkLamports - cost : 0n, recorded],
      // On the floor the SDK's figure is nothing too.
      ["on the floor", onTheFloor ? sdkLamports : 0n, 0n],
    ]);
    PULLS.push({
      vector: `pulls[${i}]`,
      token: pull.token,
      note: pull.note,
      sdkLamports: sdkLamports.toString(),
      liquidityLamports: pull.liquidityLamports,
      difference: (sdkLamports - recorded).toString(),
      rule,
      tokensSold: pull.tokensSold,
      saleProtocolFee: event?.protocolFee ?? "",
      saleLimitOrderFee: event?.limitOrderFee ?? "",
    });

    // The sale: the lesser of the template's and half of what the vault
    // holds once the removal's tokens are in it.
    const half =
      (BigInt(pull.vaultTokens) + big(removal.amountX)) / DROP_DIVISOR;
    const template = BigInt(pull.orderSaleTokens);
    const wouldSell = taken ? (template < half ? template : half) : 0n;
    same(sold, at, [
      ["tokensSold", wouldSell, pull.tokensSold],
      ["an event exactly where it sold", event !== undefined, wouldSell > 0n],
    ]);

    same(after, at, [
      [
        "afterwards",
        event
          ? { sqrtPrice: T.floorSqrtPrice, tickCurrent: T.floorTick }
          : {
              sqrtPrice: pull.before.sqrtPrice,
              tickCurrent: pull.before.tickCurrent,
              liquidity: pull.before.liquidity,
            },
        event
          ? {
              sqrtPrice: pull.after.sqrtPrice,
              tickCurrent: pull.after.tickCurrent,
            }
          : pull.after,
      ],
    ]);
    if (!event) continue;

    // The pool as the pull has it for the sale: the position's liquidity
    // out, and its order of `orderLamports` waiting at the floor's tick,
    // the only thing in the pool. Put together from the accounts before;
    // the record holds no accounts from inside an instruction.
    const [floorTick] = d.floor.ticks;
    const floorIndex = d.floor.header.tickIndex;
    const quote = pureQuote(
      token,
      {
        ...d.pool,
        liquidity: new BN(0),
        tickArrayBitmap: bitmapWith([floorIndex]),
      },
      d.extensions,
      [
        {
          header: d.floor.header,
          ticks: [
            {
              ...floorTick,
              liquidityNet: new BN(0),
              liquidityGross: new BN(0),
              limitOrderAskSide: 0,
              openOrderAmount: bn(order),
              processedOrderRemainingAmount: new BN(0),
            },
          ],
        },
      ],
      true,
      BigInt(pull.tokensSold)
    );
    const fee = big(quote.protocolFee) + big(quote.limitOrderFee);
    same(sale, at, [
      ["amountLeft", quote.amountLeft, event.amountLeft],
      ["consumedInAmount", quote.consumedInAmount, event.amountIn],
      ["outAmount", quote.outAmount, event.amountOut],
      ["mmFee", quote.mmFee, event.mmFee],
      ["protocolFee", quote.protocolFee, event.protocolFee],
      ["limitOrderFee", quote.limitOrderFee, event.limitOrderFee],
      ["hostFee", quote.hostFee, event.hostFee],
      ["partnerFee", quote.partnerFee, event.partnerFee],
      ["feesOnTokenX", quote.feesOnTokenX, event.feesOnTokenX],
      ["nextSqrtPrice", quote.nextSqrtPrice, event.postSqrtPrice],
      ["nextTickId", quote.nextTickId, event.postTick],
      ["exactly the floor's price", quote.nextSqrtPrice, T.floorSqrtPrice],
      // Meteora's part is the interface file's share of an order's fee,
      // rounded down, and the fee is the pool's at the price before the
      // pull on what the order paid, rounded up.
      [
        "Meteora's part of the fee",
        (fee * BigInt(LIMIT_ORDER_PROTOCOL_FEE_BPS)) / BigInt(MAX_BASIS_POINT),
        event.protocolFee,
      ],
      [
        "the fee",
        ((big(quote.outAmount) + fee) *
          big(
            getBaseFeeNumerator(
              d.pool.feeConfig.baseFee,
              d.pool.activationPoint,
              d.pool.activationPoint,
              d.pool.initSqrtPrice,
              d.pool.sqrtPrice
            )
          ) +
          999_999_999n) /
          1_000_000_000n,
        fee,
      ],
    ]);
    same(events, at, [
      ...eventPairs(event, token),
      ["a sale", event.swapForY, true],
      ["of what the pull sold", event.amountIn, pull.tokensSold],
      [
        "from the price before the pull",
        event.preSqrtPrice,
        pull.before.sqrtPrice,
      ],
    ]);
  }
}

// =================================================================== 6

/** Where an expected address comes from. */
type Source = "the SDK" | "the interface file" | "the record" | "Bench's seeds";
type Expected = { address: PublicKey; from: Source };

/** What one call into DLMM Pro should be, and how the SDK builds it. */
interface ExpectedCall {
  /** The interface file's name of the instruction. */
  name: string;
  /** Its arguments as the SDK's interface decodes them, as plain data. */
  args: unknown;
  /** Every account of the interface file's list, by its name there. */
  accounts: { [name: string]: Expected };
  /** The tick arrays after them. */
  tickArrays: PublicKey[];
  /**
   * Why the SDK's instruction for it can't be built from the record alone;
   * null where it can.
   */
  inside: string | null;
  /**
   * The SDK's own instruction. `extension` is the pool's bitmap extension
   * to name, or undefined for the SDK's own choice. `own` is the recorded
   * call's amount and tick arrays, for a call whose `inside` isn't null.
   */
  build(
    world: World,
    extension: PublicKey | null | undefined,
    own: { amount: BN; tickArrays: PublicKey[] }
  ): Promise<TransactionInstruction>;
}

/** The one instruction of DLMM Pro's in what an SDK builder returns. */
function only(instructions: TransactionInstruction[]): TransactionInstruction {
  const dlmm = instructions.filter((instruction) =>
    instruction.programId.equals(DLMM_PRO_PROGRAM_ID)
  );
  if (dlmm.length !== 1 || instructions.length !== 1)
    throw new Error(
      `the SDK built ${instructions.length} instructions, ${dlmm.length} of DLMM Pro's`
    );
  return dlmm[0];
}

/**
 * The calls one of Bench's instructions should make (docs/dlmm-pro.md,
 * section 2), each with the SDK's builder for it. `before` is the pool's
 * accounts before the instruction, where the pool existed.
 */
function expectedCalls(vector: Calls, before: Decoded | null): ExpectedCall[] {
  const token = tokenNamed(vector.token);
  const k = keysOf(token);
  const payer = new PublicKey(vector.payer);
  // A pool names its bitmap extension once somebody has created it.
  const hasExtension = before?.pool.isBitmapExtensionInitialized === 1;
  // Bench's own accounts.
  const b = {
    tokenVault: benchAddress("token_vault", k.mint),
    payoutVault: benchAddress("payout_vault", k.mint),
    launchPayer: benchAddress("launch_payer", k.mint),
    launchWsol: benchAddress("launch_wsol", k.mint),
    pullWsol: benchAddress("pull_wsol", k.mint),
    positionNftMint: benchAddress("dlmm_position_nft_mint", k.mint),
    orderNftMint: benchAddress("dlmm_order_nft_mint", k.mint),
  };
  // DLMM Pro's, by the SDK: the pair's pool through Bench's config and what
  // hangs on it.
  const pool = derivePool(BENCH_CONFIG, k.mint, NATIVE_MINT);
  const sdk = (address: PublicKey): Expected => ({ address, from: "the SDK" });
  const fixed = (address: PublicKey): Expected => ({
    address,
    from: "the interface file",
  });
  const recorded = (address: PublicKey): Expected => ({
    address,
    from: "the record",
  });
  const seeded = (address: PublicKey): Expected => ({
    address,
    from: "Bench's seeds",
  });
  const tokenProgram = sdk(getTokenProgram(0));
  const none = sdk(NONE);
  const extension = sdk(
    hasExtension ? deriveTickArrayBitmapExtension(pool) : NONE
  );
  const shared = {
    pool: sdk(pool),
    pool_authority: sdk(derivePoolAuthority()),
    event_authority: sdk(EVENT_AUTHORITY),
    program: sdk(DLMM_PRO_PROGRAM_ID),
    token_x_mint: recorded(k.mint),
    token_y_mint: sdk(NATIVE_MINT),
    token_x_program: tokenProgram,
    token_y_program: tokenProgram,
    reserve_x: sdk(deriveReserve(k.mint, pool)),
    reserve_y: sdk(deriveReserve(NATIVE_MINT, pool)),
    memo_program: fixed(
      new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr")
    ),
    system_program: fixed(SystemProgram.programId),
    associated_token_program: fixed(ASSOCIATED_TOKEN_PROGRAM_ID),
  };
  const position = {
    position: sdk(derivePosition(k.positionNftMint)),
    nft_account: sdk(findNftAccount(k.positionNftMint, k.tokenState)),
  };
  const orderAccounts = {
    limit_order: sdk(deriveLimitOrder(k.orderNftMint)),
    nft_account: sdk(findNftAccount(k.orderNftMint, k.tokenState)),
  };
  const rangeArrays = tickArraysForRanges(pool, [RANGE], T.tickSpacing);
  const floorArray = tickArraysForTickIds(pool, [T.floorTick], T.tickSpacing);
  const noHooks = { slices: [] };
  const orderLamports = bn(T.orderLamports);

  // What every position instruction of Bench's shares, for the SDK.
  const forPosition = (userTokenY: PublicKey) => ({
    pool,
    nftMint: k.positionNftMint,
    owner: k.tokenState,
    signer: k.tokenState,
    tokenXMint: k.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: b.tokenVault,
    userTokenY,
    tickRanges: [RANGE],
  });
  const named = (ext: PublicKey | null | undefined) =>
    ext === undefined ? {} : { tickArrayBitmapExtension: ext };

  /**
   * `add_liquidity_imbalance` into slot 0, tokens only; an amount of null
   * is one only the instruction's own run decides, for the reason given.
   */
  const addTokens = (
    userTokenY: PublicKey,
    amount: bigint | null,
    why = "its amount is what the vault holds once the order is cancelled"
  ): ExpectedCall => ({
    name: "add_liquidity_imbalance",
    args: {
      parameters: {
        maxAmountX: amount === null ? DECIDED_INSIDE : amount.toString(),
        maxAmountY: null,
        slippage: { sqrtPriceSlippage: null, minLiquidity: null },
        expectedLayoutVersion: null,
        index: 0,
      },
      remainingAccountInfo: noHooks,
    },
    accounts: {
      ...shared,
      ...position,
      tick_array_bitmap_extension: extension,
      user_token_x: seeded(b.tokenVault),
      user_token_y: seeded(userTokenY),
      signer: recorded(k.tokenState),
    },
    tickArrays: rangeArrays,
    inside: amount === null ? why : null,
    build: async (world, ext, own) =>
      only(
        (
          await world.client.position.addLiquidityImbalance({
            ...forPosition(userTokenY),
            ...named(ext),
            parameters: {
              maxAmountX: amount === null ? own.amount : bn(amount),
              maxAmountY: null,
              slippage: { sqrtPriceSlippage: null, minLiquidity: null },
              expectedLayoutVersion: null,
              index: 0,
            },
          })
        ).tx.instructions
      ),
  });

  /** `remove_liquidity_by_bps`: all of slot 0, tokens to the vault and SOL to `userTokenY`. */
  const removeAll = (userTokenY: PublicKey): ExpectedCall => ({
    name: "remove_liquidity_by_bps",
    args: {
      parameters: {
        minAmountX: "0",
        minAmountY: "0",
        expectedLayoutVersion: null,
        bps: 10_000,
        bitmap: "1",
      },
      remainingAccountInfo: noHooks,
    },
    accounts: {
      ...shared,
      ...position,
      tick_array_bitmap_extension: extension,
      user_token_x: seeded(b.tokenVault),
      user_token_y: seeded(userTokenY),
      signer: recorded(k.tokenState),
    },
    tickArrays: rangeArrays,
    inside: null,
    build: async (world, ext) =>
      only(
        (
          await world.client.position.removeLiquidityByBps({
            ...forPosition(userTokenY),
            ...named(ext),
            parameters: {
              minAmountX: new BN(0),
              minAmountY: new BN(0),
              expectedLayoutVersion: null,
              bps: 10_000,
              bitmap: SLOT_0,
            },
          })
        ).tx.instructions
      ),
  });

  /**
   * `swap_partial_fill` (DLMM Pro 0.2.0) of one base unit to the floor's
   * tick, with no tick array and no fee limit: a launch's free move back to
   * the floor once the guard is out (the program's `move_price`).
   */
  const freeMove = (
    from: PublicKey,
    to: PublicKey,
    user: Expected,
    sale: boolean
  ): ExpectedCall => {
    const feeLimit = {
      maxTransferFeeInputMintBps: null,
      maxTransferFeeOutputMintBps: null,
      maxTradingFeeNumerator: null,
    };
    return {
      name: "swap_partial_fill",
      args: {
        parameters: {
          inputAmount: "1",
          minimumOutputAmount: "0",
          tickIdLimit: T.floorTick,
          feeLimit,
        },
        remainingAccountsInfo: noHooks,
      },
      accounts: {
        ...shared,
        tick_array_bitmap_extension: extension,
        user_token_in: seeded(from),
        user_token_out: seeded(to),
        referral: none,
        oracle: sdk(deriveOracle(pool)),
        user,
      },
      tickArrays: [],
      inside: null,
      build: async (world, ext) =>
        only(
          (
            await world.client.pool.swapPartialFill({
              pool,
              tokenXMint: k.mint,
              tokenYMint: NATIVE_MINT,
              user: user.address,
              userTokenIn: from,
              userTokenOut: to,
              swapForY: sale,
              tickArrays: [],
              ...named(ext),
              parameters: {
                inputAmount: new BN(1),
                minimumOutputAmount: new BN(0),
                tickIdLimit: T.floorTick,
                feeLimit,
              },
            })
          ).tx.instructions
        ),
    };
  };

  /** `swap` between two of Bench's token accounts. */
  const swap = (
    from: PublicKey,
    to: PublicKey,
    user: Expected,
    sale: boolean,
    amount: bigint | null,
    minimum: number,
    tickArrays: PublicKey[],
    inside: string
  ): ExpectedCall => ({
    name: "swap",
    args: {
      parameters: {
        inputAmount: amount === null ? DECIDED_INSIDE : amount.toString(),
        minimumOutputAmount: String(minimum),
      },
      remainingAccountsInfo: noHooks,
    },
    accounts: {
      ...shared,
      tick_array_bitmap_extension: extension,
      user_token_in: seeded(from),
      user_token_out: seeded(to),
      referral: none,
      oracle: sdk(deriveOracle(pool)),
      user,
    },
    tickArrays,
    inside,
    build: async (world, ext, own) =>
      only(
        (
          await world.client.pool.swap({
            pool,
            tokenXMint: k.mint,
            tokenYMint: NATIVE_MINT,
            user: user.address,
            userTokenIn: from,
            userTokenOut: to,
            swapForY: sale,
            tickArrays: own.tickArrays,
            ...named(ext),
            parameters: {
              inputAmount: own.amount,
              minimumOutputAmount: new BN(minimum),
            },
          })
        ).tx.instructions
      ),
  });

  /** `refresh_fees_and_rewards` and `claim_fee`: the SDK builds the two together. */
  const claim = (): ExpectedCall[] => {
    const built = async (world: World) =>
      (
        await world.client.position.claimFee({
          ...forPosition(b.pullWsol),
          bitmap: SLOT_0,
        })
      ).tx.instructions;
    const one = async (world: World, index: number) => {
      const instructions = await built(world);
      if (
        instructions.length !== 2 ||
        !instructions.every((instruction) =>
          instruction.programId.equals(DLMM_PRO_PROGRAM_ID)
        )
      )
        throw new Error("the SDK's claim isn't a refresh and a claim");
      return instructions[index];
    };
    return [
      {
        name: "refresh_fees_and_rewards",
        args: { bitmap: "1" },
        accounts: {
          pool: shared.pool,
          // Named since DLMM Pro 0.2.0.
          pool_authority: shared.pool_authority,
          ...position,
          signer: recorded(k.tokenState),
          event_authority: shared.event_authority,
          program: shared.program,
        },
        tickArrays: rangeArrays,
        inside: null,
        build: (world) => one(world, 0),
      },
      {
        name: "claim_fee",
        args: {
          minAmountX: "0",
          minAmountY: "0",
          remainingAccountInfo: noHooks,
        },
        accounts: {
          ...shared,
          ...position,
          signer: recorded(k.tokenState),
          user_token_x: seeded(b.tokenVault),
          user_token_y: seeded(b.pullWsol),
        },
        tickArrays: [],
        inside: null,
        build: (world) => one(world, 1),
      },
    ];
  };

  switch (vector.instruction) {
    case "dlmm_create_pool": {
      const target =
        (BigInt(T.topSqrtPrice) * BigInt(MAX_BASIS_POINT)) /
        BigInt(T.floorSqrtPrice);
      const parameters = {
        poolFees: {
          baseFeeParameter: {
            baseFeeMode: FEE.baseFeeMode,
            data: encodeMarketCapSchedulerBaseFeeData({
              cliffFeeNumerator: bn(FEE.cliffFeeNumerator),
              reductionFactor: bn(FEE.reductionFactor),
              sqrtPriceStepBps: T.feeSqrtPriceStepBps,
              schedulerExpirationDuration: FEE.schedulerExpirationDuration,
              numberOfPeriod: FEE.numberOfPeriod,
            }),
          },
          dynamicFeeParameter: null,
        },
        tickSpacing: T.tickSpacing,
        collectFeeMode: 1,
        initialSqrtPrice: bn(T.floorSqrtPrice),
        activationType: 1,
        activationPoint: null,
        extensions: 2,
        poolActivation: {
          whitelistedSwap: PublicKey.default,
          whitelistedAddLiquidity: k.tokenState,
          whitelistedRemoveLiquidity: k.tokenState,
          activations: [
            openActivationParameters(),
            bondingCurveActivationParameters({ targetIncreaseBps: bn(target) }),
          ],
        },
      };
      return [
        {
          name: "initialize_pool_with_dynamic_config",
          args: { parameters },
          accounts: {
            ...shared,
            config: sdk(BENCH_CONFIG),
            // A new pool has no bitmap extension, and Bench's tokens need no badge.
            tick_array_bitmap_extension: none,
            token_badge_x: none,
            token_badge_y: none,
            oracle: sdk(deriveOracle(pool)),
            creator: recorded(k.tokenState),
            payer: seeded(b.launchPayer),
            // The config's pool creator authority: the program's PDA, which
            // only the program signs for.
            pool_creator_authority: seeded(BENCH_POOL_CREATOR),
          },
          tickArrays: [],
          inside: null,
          build: async (world) =>
            only(
              (
                await world.client.pool.initializePoolWithDynamicConfig({
                  config: BENCH_CONFIG,
                  poolCreatorAuthority: BENCH_POOL_CREATOR,
                  tokenXMint: k.mint,
                  tokenYMint: NATIVE_MINT,
                  creator: k.tokenState,
                  payer: b.launchPayer,
                  parameters,
                })
              ).tx.instructions
            ),
        },
        {
          name: "open_position",
          args: { parameters: { tickRanges: [RANGE] } },
          accounts: {
            pool: shared.pool,
            pool_authority: shared.pool_authority,
            nft_mint: seeded(b.positionNftMint),
            ...position,
            owner: recorded(k.tokenState),
            payer: seeded(b.launchPayer),
            token_program: fixed(TOKEN_2022_PROGRAM_ID),
            system_program: shared.system_program,
            associated_token_program: shared.associated_token_program,
            event_authority: shared.event_authority,
            program: shared.program,
          },
          tickArrays: rangeArrays,
          inside: null,
          build: async (world) =>
            only(
              (
                await world.client.position.openPosition({
                  pool,
                  owner: k.tokenState,
                  payer: b.launchPayer,
                  nftMint: k.positionNftMint,
                  tickRanges: [RANGE],
                })
              ).tx.instructions
            ),
        },
        // The guard (since step 58): tokens only, from the vault, so that
        // the pool is never empty between the launch's two steps.
        addTokens(b.launchWsol, LAUNCH_GUARD_TOKENS),
      ];
    }
    case "dlmm_launch":
    case "dlmm_launch, after a buy from the guard": {
      if (!before) throw new Error("a launch of a pool that isn't recorded");
      // The guard out (all of the position), then back to the floor for
      // free where a buy from the guard moved the price (the program's
      // back_on_the_floor): down if above it, the
      // vault's tokens offered by the token state; then up onto the floor's
      // own tick wherever the price isn't both on the floor and in its
      // tick, the launch payer's wrapped SOL offered. A removal moves no
      // price.
      const floorPrice = new BN(T.floorSqrtPrice);
      const down = before.pool.sqrtPrice.gt(floorPrice);
      const up =
        down ||
        !before.pool.sqrtPrice.eq(floorPrice) ||
        before.pool.tickCurrentId !== T.floorTick;
      return [
        removeAll(b.launchWsol),
        ...(down
          ? [freeMove(b.tokenVault, b.launchWsol, recorded(k.tokenState), true)]
          : []),
        ...(up
          ? [freeMove(b.launchWsol, b.tokenVault, seeded(b.launchPayer), false)]
          : []),
        // The supply: what the vault holds once the guard is out.
        addTokens(
          b.launchWsol,
          null,
          "its amount is what the vault holds once the guard is out: the supply less the guard, and the guard's tokens the removal returned, which the record doesn't hold (and the SDK's getAmountsFromLiquidity doesn't give to the base unit)"
        ),
        // The trusted sale's buy, for at least one base unit, through the
        // floor's tick array and the top's.
        swap(
          b.launchWsol,
          b.payoutVault,
          seeded(b.launchPayer),
          false,
          null,
          1,
          rangeArrays,
          "its amount is the trusted sale's size, which the record's calls don't hold, and its tick arrays follow from the pool once the supply is in"
        ),
      ];
    }
    case "dlmm_collect_fees":
    case "dlmm_claim_fees":
    case "dlmm_withdraw_all, on the floor":
      return claim();
    case "dlmm_withdraw_all": {
      // The sale's size is the lesser of the template's and half the vault
      // once the removal's tokens are in it. The vault isn't recorded, but
      // what the removal returns follows from the accounts before: where
      // half of that alone is the template's sale or more, the sale is the
      // template's.
      if (!before) throw new Error("a pull of a pool that isn't recorded");
      const removal = getAmountsFromLiquidity({
        tickCurrentId: before.pool.tickCurrentId,
        tickLowerId: T.floorTick,
        tickUpperId: T.topTick,
        currentSqrtPrice: before.pool.sqrtPrice,
        liquidity: before.position.slots[0].unlockedLiquidity.neg(),
      });
      const saleAmount =
        big(removal.amountX) / DROP_DIVISOR >= BigInt(T.orderSaleTokens)
          ? BigInt(T.orderSaleTokens)
          : null;
      return [
        ...claim(),
        removeAll(b.pullWsol),
        {
          name: "open_limit_order",
          args: {
            parameters: {
              isAskSide: false,
              maxAmount: T.orderLamports,
              relativeTick: null,
              ticks: [{ id: T.floorTick, amount: T.orderLamports }],
            },
            remainingAccountInfo: noHooks,
          },
          accounts: {
            pool: shared.pool,
            pool_authority: shared.pool_authority,
            nft_mint: seeded(b.orderNftMint),
            ...orderAccounts,
            tick_array_bitmap_extension: extension,
            reserve: shared.reserve_y,
            token_mint: shared.token_y_mint,
            user_token: seeded(b.pullWsol),
            referral: none,
            payer: recorded(payer),
            owner: recorded(k.tokenState),
            token_program: tokenProgram,
            token2022_program: fixed(TOKEN_2022_PROGRAM_ID),
            system_program: shared.system_program,
            associated_token_program: shared.associated_token_program,
            event_authority: shared.event_authority,
            program: shared.program,
          },
          tickArrays: floorArray,
          inside: null,
          build: async (world, ext) =>
            only(
              (
                await world.client.limitOrder.openLimitOrder({
                  pool,
                  nftMint: k.orderNftMint,
                  owner: k.tokenState,
                  payer,
                  tokenMint: NATIVE_MINT,
                  userToken: b.pullWsol,
                  ...named(ext),
                  parameters: {
                    isAskSide: false,
                    maxAmount: orderLamports,
                    relativeTick: null,
                    ticks: [{ id: T.floorTick, amount: orderLamports }],
                  },
                })
              ).tx.instructions
            ),
        },
        // The pull's own sale into that order, for whatever it brings,
        // through the floor's tick array.
        swap(
          b.tokenVault,
          b.pullWsol,
          recorded(k.tokenState),
          true,
          saleAmount,
          0,
          floorArray,
          saleAmount === null
            ? "its amount is the lesser of the template's sale and half the vault after the removal, and the vault isn't recorded; its tick arrays follow from the pool once the order stands in it"
            : "its tick arrays follow from the pool once the order stands in it (its amount is the template's sale: the removal alone returns more than twice that)"
        ),
        {
          name: "cancel_limit_order",
          args: {
            parameters: {
              tickIds: [T.floorTick],
              minAmountX: "0",
              minAmountY: "0",
            },
            remainingAccountInfo: noHooks,
          },
          accounts: {
            ...shared,
            ...orderAccounts,
            tick_array_bitmap_extension: extension,
            user_token_x: seeded(b.tokenVault),
            user_token_y: seeded(b.pullWsol),
            referral_token: none,
            signer: recorded(k.tokenState),
          },
          tickArrays: floorArray,
          inside: null,
          // The tick is named: the SDK would otherwise read the order,
          // which exists only inside the pull.
          build: async (world, ext) =>
            only(
              (
                await world.client.limitOrder.cancelLimitOrder({
                  pool,
                  nftMint: k.orderNftMint,
                  owner: k.tokenState,
                  signer: k.tokenState,
                  tokenXMint: k.mint,
                  tokenYMint: NATIVE_MINT,
                  userTokenX: b.tokenVault,
                  userTokenY: b.pullWsol,
                  tickIds: [T.floorTick],
                  ...named(ext),
                })
              ).tx.instructions
            ),
        },
        {
          name: "close_limit_order",
          args: {},
          accounts: {
            pool: shared.pool,
            pool_authority: shared.pool_authority,
            nft_mint: seeded(b.orderNftMint),
            ...orderAccounts,
            owner: recorded(k.tokenState),
            rent_receiver: recorded(payer),
            token_program: fixed(TOKEN_2022_PROGRAM_ID),
            event_authority: shared.event_authority,
            program: shared.program,
          },
          tickArrays: floorArray,
          inside: null,
          // Its tick array is named for the same reason.
          build: async (world) =>
            only(
              (
                await world.client.limitOrder.closeLimitOrder({
                  pool,
                  nftMint: k.orderNftMint,
                  owner: k.tokenState,
                  rentReceiver: payer,
                  tickArrays: floorArray,
                })
              ).tx.instructions
            ),
        },
        // What the vault holds then goes back, tokens only.
        addTokens(b.pullWsol, null),
      ];
    }
    default:
      throw new Error(`no expectation for ${vector.instruction}`);
  }
}

/** One call's outcome, for the result file. */
const CALLS: {
  vector: string;
  token: string;
  instruction: string;
  calls: { name: string; comparedWithTheSdksInstruction: string }[];
}[] = [];

/** How the SDK's instruction differs from a recorded call; nothing where they are the same. */
function instructionDiffers(
  built: TransactionInstruction,
  call: RecordedCall,
  names: string[]
): { account: number; text: string }[] {
  const diffs: { account: number; text: string }[] = [];
  const label = (i: number) =>
    `account ${i} (${names[i] ?? `tick array ${i - names.length}`})`;
  if (!built.programId.equals(DLMM_PRO_PROGRAM_ID))
    diffs.push({ account: -1, text: `program ${built.programId}` });
  const want = built.keys.map((key) => key.pubkey.toBase58());
  const got = call.accounts.map((account) => account.address);
  for (let i = 0; i < Math.max(want.length, got.length); i++)
    if (want[i] !== got[i])
      diffs.push({
        account: i,
        text: `${label(i)}: the SDK ${want[i] ?? "none"}, the call ${got[i] ?? "none"}`,
      });
  if (built.data.toString("hex") !== call.data)
    diffs.push({
      account: -2,
      text: `data: the SDK ${built.data.toString("hex")}, the call ${call.data}`,
    });
  return diffs;
}

async function callsPart(): Promise<void> {
  const order = group(
    "6a",
    "calls: each of Bench's instructions makes the calls it should, in order (the SDK's interface names them)"
  );
  const args = group(
    "6a",
    "calls: each call's arguments, decoded with the SDK's interface"
  );
  const derived = group(
    "6b",
    "calls: every account the SDK derives or the interface file fixes is in its place"
  );
  const own = group(
    "6b",
    "calls: every other account is Bench's own (its seeds) or the record's (mint, token state, payer)"
  );
  const byteForByte = group(
    "6c",
    "calls: the SDK's own instruction, built from the record alone, is the call byte for byte"
  );
  const withOwn = group(
    "6c",
    "calls decided inside an instruction: the SDK's instruction, given the call's own amount and tick arrays, is the call byte for byte"
  );

  for (const [i, vector] of RECORD.calls.entries()) {
    const at = `calls[${i}] ${vector.token}, ${vector.instruction}`;
    const token = tokenNamed(vector.token);
    const k = keysOf(token);
    // The pool as it stood before the instruction. The first step of a
    // launch has none yet: the SDK's builders read it for its tick
    // spacing alone, so the pool the step made, recorded before the next
    // instruction, stands in.
    const withPool =
      vector.pool !== undefined
        ? (vector as Accounts)
        : (RECORD.calls.find(
            (other) => other.token === vector.token && other.pool !== undefined
          ) as Accounts | undefined);
    if (!withPool) throw new Error(`${at}: no pool recorded for the token`);
    const before =
      vector.pool !== undefined ? decode(vector as Accounts) : null;
    const hasExtension = before?.pool.isBitmapExtensionInitialized === 1;
    const expected = expectedCalls(vector, before);

    // (a) The calls, by the interface file's names.
    const known = vector.calls.map((call) =>
      INSTRUCTIONS.get(call.data.slice(0, 16))
    );
    same(order, at, [
      [
        "calls",
        known.map((instruction) => instruction?.name ?? "unknown"),
        expected.map((call) => call.name),
      ],
    ]);
    const outcome: (typeof CALLS)[number] = {
      vector: `calls[${i}]`,
      token: vector.token,
      instruction: vector.instruction,
      calls: [],
    };
    CALLS.push(outcome);

    for (const [n, call] of vector.calls.entries()) {
      const want = expected[n];
      const instruction = known[n];
      if (!want || !instruction || instruction.name !== want.name) continue;
      const where = `${at}, call ${n} (${want.name})`;
      const names = instruction.accounts.map((account) => account.name);

      // (a) The arguments.
      let decoded: { name: string; data: object } | null = null;
      try {
        decoded = INSTRUCTION_CODER.decode(Buffer.from(call.data, "hex"));
      } catch {
        // Data the SDK's interface can't read: no arguments to check.
      }
      if (!decoded || decoded.name !== camel(want.name)) {
        check(
          args,
          where,
          false,
          () => `the SDK's interface can't read the call's data: ${call.data}`
        );
        continue;
      }
      const read = plain(decoded.data) as {
        parameters?: { [field: string]: unknown };
      };
      let amountInTheCall = new BN(0);
      if (want.inside !== null) {
        const parameters = read.parameters ?? {};
        const field =
          "inputAmount" in parameters ? "inputAmount" : "maxAmountX";
        amountInTheCall = bn(String(parameters[field]));
        // Where the record can't say the amount: any amount above 0.
        if (
          stable(want.args).includes(DECIDED_INSIDE) &&
          amountInTheCall.gtn(0)
        )
          parameters[field] = DECIDED_INSIDE;
      }
      check(
        args,
        where,
        stable(read) === stable(want.args),
        () => `the call ${stable(read)}, expected ${stable(want.args)}`
      );

      // (b) The accounts, by the interface file's list.
      const tickArrays = call.accounts.slice(names.length);
      for (const [slot, name] of names.entries()) {
        const expectedAccount = want.accounts[name];
        if (!expectedAccount)
          throw new Error(`${where}: no expectation for ${name}`);
        const address = call.accounts[slot]?.address;
        const isDerived =
          expectedAccount.from === "the SDK" ||
          expectedAccount.from === "the interface file";
        // Where the interface file fixes an address, it is that one.
        const fixedTo = instruction.accounts[slot].address;
        check(
          isDerived ? derived : own,
          `${where}, account ${slot} (${name})`,
          address === expectedAccount.address.toBase58() &&
            (fixedTo === undefined || fixedTo === address) &&
            (expectedAccount.from !== "the interface file" ||
              fixedTo !== undefined),
          () =>
            `the call ${address}, by ${expectedAccount.from} ${expectedAccount.address}${fixedTo ? `, the interface file ${fixedTo}` : ""}`
        );
      }
      check(
        derived,
        `${where}, tick arrays`,
        stable(tickArrays.map((account) => account.address)) ===
          stable(want.tickArrays),
        () =>
          `the call ${tickArrays.map((account) => arrayName(token, new PublicKey(account.address))).join(",")}, expected ${want.tickArrays.map((address) => arrayName(token, address)).join(",")}`
      );

      // (c) The SDK's own instruction for it.
      const world = new World();
      world.set(k.mint, TOKEN_PROGRAM_ID, Buffer.alloc(82));
      world.set(k.pool, DLMM_PRO_PROGRAM_ID, data(withPool.pool));
      world.setClock(0n);
      const ownArguments = {
        amount: amountInTheCall,
        tickArrays: tickArrays.map((account) => new PublicKey(account.address)),
      };
      const g = want.inside === null ? byteForByte : withOwn;
      let diffs = instructionDiffers(
        await want.build(world, undefined, ownArguments),
        call,
        names
      );
      let how = "the SDK's own choice of accounts";
      const extensionSlot = names.indexOf("tick_array_bitmap_extension");
      if (
        hasExtension &&
        diffs.length === 1 &&
        diffs[0].account === extensionSlot &&
        call.accounts[extensionSlot].address === token.bitmapExtension
      ) {
        // The one known difference: Bench names the pool's bitmap
        // extension wherever the pool has one; the SDK's builders for
        // liquidity and orders name it only if a tick array lies outside
        // the pool's own bitmap, which none of Bench's does. The SDK takes
        // it as a parameter, and with it builds the same instruction.
        DIFFERENCES.push({
          part: "6c",
          where: `calls[${i}] ${vector.token}, ${vector.instruction}, call ${n} (${want.name})`,
          what: `account ${extensionSlot} (tick_array_bitmap_extension): the call names the pool's bitmap extension, which a stranger created; the SDK's builder leaves it out unless told (its rule: only when a tick array lies outside the pool's own bitmap). With the SDK's tickArrayBitmapExtension parameter set, the SDK builds the call byte for byte.`,
        });
        diffs = instructionDiffers(
          await want.build(world, k.bitmapExtension, ownArguments),
          call,
          names
        );
        how = "the pool's bitmap extension named to the SDK";
      }
      check(
        g,
        where,
        diffs.length === 0 && world.missing.length === 0,
        () =>
          `${diffs.map((diff) => diff.text).join("; ")}${world.missing.length ? `; the SDK asked in vain for ${world.missing.join(", ")}` : ""}`
      );
      outcome.calls.push({
        name: want.name,
        comparedWithTheSdksInstruction:
          want.inside === null
            ? `built from the record alone, with ${how}`
            : `built with the call's own amount and tick arrays, with ${how}: ${want.inside}`,
      });
    }
  }
}

// ------------------------------------------------------------- the result

function printAndWrite(checkOnly: boolean): void {
  const counts = {
    tokens: RECORD.tokens.length,
    launches: RECORD.launches.length,
    trades: RECORD.trades.length,
    claims: RECORD.claims.length,
    pulls: RECORD.pulls.length,
    instructions: RECORD.calls.length,
    calls: RECORD.calls.reduce((sum, vector) => sum + vector.calls.length, 0),
  };
  console.log(
    `23-dlmm-recorded: ${RECORD_NAME} against @meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`
  );
  console.log(
    `  ${counts.tokens} tokens, ${counts.launches} launches, ${counts.trades} trades, ${counts.claims} claims, ${counts.pulls} pulls, ${counts.instructions} of Bench's instructions with ${counts.calls} calls into DLMM Pro\n`
  );
  for (const g of GROUPS)
    console.log(
      `${g.failed === 0 ? "PASS" : "FAIL"}  ${g.part.padEnd(2)}  ${String(g.passed).padStart(3)} of ${String(g.passed + g.failed).padEnd(3)}  ${g.what}`
    );

  console.log("\nRefused trades, and what the SDK says of each:");
  for (const entry of REFUSED)
    console.log(
      `  ${entry.vector} (${entry.note}): DLMM Pro ${entry.error} ${entry.name}; the SDK ${entry.sdk}`
    );

  console.log(
    "\nPulls: the SDK's SOL of the position at the price before (getAmountsFromLiquidity, as a removal), what the pull took, the difference:"
  );
  for (const pull of PULLS)
    console.log(
      `  ${pull.vector} ${pull.token}: ${pull.sdkLamports} - ${pull.liquidityLamports} = ${pull.difference}  (${pull.rule}; sold ${pull.tokensSold}${pull.saleProtocolFee === "" ? "" : `, the sale's fee: Meteora ${pull.saleProtocolFee}, the order ${pull.saleLimitOrderFee}`})  ${pull.note}`
    );

  const builtFromRecord = CALLS.flatMap((entry) =>
    entry.calls.filter((call) =>
      call.comparedWithTheSdksInstruction.startsWith("built from the record")
    )
  ).length;
  console.log(
    `\nCalls: ${builtFromRecord} of ${counts.calls} compared with an SDK instruction built from the record alone; the others, with why:`
  );
  for (const entry of CALLS)
    for (const call of entry.calls)
      if (
        !call.comparedWithTheSdksInstruction.startsWith("built from the record")
      )
        console.log(
          `  ${entry.vector} ${entry.token}, ${entry.instruction}, ${call.name}: ${call.comparedWithTheSdksInstruction}`
        );

  console.log(
    `\nDIFFERENCES from the SDK, known and explained: ${DIFFERENCES.length}`
  );
  for (const difference of DIFFERENCES)
    console.log(
      `  [${difference.part}] ${difference.where}: ${difference.what}`
    );

  const passed = GROUPS.reduce((sum, g) => sum + g.passed, 0);
  const failed = GROUPS.reduce((sum, g) => sum + g.failed, 0);
  if (FAILURES.length > 0) {
    console.log("\nFAILED:");
    for (const failure of FAILURES)
      console.log(
        `  [${failure.group.part}] ${failure.group.what}\n    ${failure.where}: ${failure.detail}`
      );
  }
  console.log(
    `\n${passed} checks passed, ${failed} failed, ${DIFFERENCES.length} known differences`
  );

  // The same on every run: no time, no address, no path of this machine.
  const result = {
    script: "23-dlmm-recorded",
    sdk: `@meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`,
    record: RECORD_NAME,
    dlmmProgramSha256: RECORD.dlmmProgram.sha256,
    vectors: counts,
    passed,
    failed,
    groups: GROUPS.map((g) => ({
      part: g.part,
      checks: g.what,
      passed: g.passed,
      failed: g.failed,
    })),
    failures: FAILURES.map((failure) => ({
      part: failure.group.part,
      checks: failure.group.what,
      // Where, by the record's own numbering; the full detail is printed.
      where: failure.where.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "(address)"),
    })),
    differences: DIFFERENCES,
    refusedTrades: REFUSED,
    pulls: PULLS,
    calls: CALLS,
  };
  const body = JSON.stringify(result, null, 2) + "\n";
  const name = path.relative(REPO, RESULT_FILE).split(path.sep).join("/");
  if (checkOnly) {
    const committed = fs.existsSync(RESULT_FILE)
      ? fs.readFileSync(RESULT_FILE, "utf8")
      : "";
    if (committed.replace(/\r\n/g, "\n") !== body) {
      console.log(`${name} isn't what this script writes`);
      process.exitCode = 1;
    } else console.log(`${name}: as committed (${body.length} bytes)`);
  } else {
    fs.mkdirSync(path.dirname(RESULT_FILE), { recursive: true });
    fs.writeFileSync(RESULT_FILE, body);
    console.log(`${name}: written (${body.length} bytes)`);
  }
  if (failed > 0) process.exitCode = 1;
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes("--check");
  // The SDK this was written against, its interface file unchanged, and a
  // record of the same program.
  const installed = JSON.parse(
    fs.readFileSync(
      require.resolve("@meteora-ag/dlmm-pro-sdk/package.json"),
      "utf8"
    )
  ).version;
  if (installed !== SDK_VERSION) throw new Error(`the SDK is ${installed}`);
  if (
    !fs
      .readFileSync(INTERFACE_FILE)
      .equals(
        fs.readFileSync(
          require.resolve("@meteora-ag/dlmm-pro-sdk/idl/dlmm-pro")
        )
      )
  )
    throw new Error("anchor/idls/dlmm_pro.json isn't the SDK's interface file");
  if (RECORD.dlmmProgram.address !== DLMM_PRO_PROGRAM_ID.toBase58())
    throw new Error("the record is of another program");

  // A part that throws (bytes the SDK can't read at all) is a failed check
  // like any other: the rest still runs, and the result is still written.
  const parts: [string, () => void | Promise<void>][] = [
    ["1, tokens", tokensPart],
    ["1, accounts", accountsPart],
    ["2, trades", tradesPart],
    ["3, claims", claimsPart],
    ["4, launches", launchesPart],
    ["5, pulls", pullsPart],
    ["6, calls", callsPart],
  ];
  const ran: [string, unknown][] = [];
  for (const [name, part] of parts) {
    try {
      await part();
      ran.push([name, null]);
    } catch (error) {
      ran.push([name, error]);
    }
  }
  const whole = group("-", "every part ran to its end");
  for (const [name, error] of ran)
    check(whole, `part ${name}`, error === null, () => `it threw: ${error}`);
  printAndWrite(checkOnly);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
