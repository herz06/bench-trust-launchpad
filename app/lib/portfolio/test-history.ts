import {
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_DISCRIMINATOR,
} from "@solana-program/token";
import idl from "../../../anchor/idls/cp_amm.json";
import {
  BENCH_PROGRAM_ADDRESS,
  getPaidOutEventEncoder,
  LAUNCH_DISCRIMINATOR,
  PAYOUT_DISCRIMINATOR,
  RESEED_DISCRIMINATOR,
  WITHDRAW_ALL_DISCRIMINATOR,
} from "../../generated/bench";
import { payoutVaultsOf } from "../chain/payouts";
import { DLMM_SIDE, dlmmSwapRan } from "../chain/test-dlmm-swaps";
import {
  toChainTransaction,
  type ChainTransaction,
  type RpcInstruction,
  type RpcTokenBalance,
  type RpcTransaction,
  type WatchInstruction,
} from "../chain/transactions";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import type { HistoryEntry, TokenHistoryReader } from "./history";

/**
 * A made-up chain for the portfolio's tests: token accounts, transactions
 * that move their tokens the way DLMM Pro's swaps, Bench's payouts and the
 * Token program's transfers do, each landed as a node gives it with the
 * "json" encoding (its accounts, every instruction that ran, its logs, and
 * the token balances before and after with their mints and owners), and
 * every address's list of transactions. The reader answers from it as a
 * node does: newest first, `before` and `until` exclusive, at most `limit`
 * entries. No network.
 *
 * The bytes are the real ones: DLMM Pro's `swap` and `EvtSwap` laid out by
 * its interface file (app/lib/chain/test-dlmm-swaps.ts), Bench's payout by
 * the generated client's discriminator, its `PaidOut` event by the
 * generated encoder, the Token program's transfers by its own tags.
 *
 * And DAMM v2's swaps (`swapRan`, `benchSwapRan`: its instruction and
 * `EvtSwap2` laid out by its IDL, anchor/idls/cp_amm.json), for the tests
 * of what is DAMM v2's own until DAMM v2 leaves the app; a swap of the
 * chain is DAMM v2's only where it names DAMM v2's instruction.
 */

// ---------------------------------------------------------------- names

/** A distinct, valid address: the `index`th of its `kind` (any byte). */
export function addressOf(kind: number, index: number): Address {
  const bytes = new Uint8Array(32).fill(kind);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
}

const base58 = getBase58Decoder();
/** A distinct, valid signature for each number. */
export function signatureOf(n: number): Signature {
  const bytes = new Uint8Array(64).fill(9);
  new DataView(bytes.buffer).setUint32(0, n + 1);
  return base58.decode(bytes) as Signature;
}

/** The token everything is about, its pool, and the vaults and accounts around it. */
export const MINT = addressOf(1, 1);
export const POOL = addressOf(2, 1);
export const OTHER_POOL = addressOf(2, 2);
export const OTHER_MINT = addressOf(1, 2);
/** The member's wallet, and its associated token account of the mint. */
export const WALLET = addressOf(3, 1);
export const ACCOUNT = addressOf(4, 1);
/** Another token account of the member's, of the same mint. */
export const SECOND_ACCOUNT = addressOf(4, 2);
/** Someone else, and their token account of the mint. */
export const STRANGER = addressOf(3, 2);
export const STRANGERS_ACCOUNT = addressOf(4, 3);
/** DAMM v2's own accounts of the pools: their authority, event authority and token vaults. */
export const DAMM = {
  poolAuthority: addressOf(5, 1),
  eventAuthority: addressOf(5, 2),
  tokenVault: addressOf(5, 3),
  solVault: addressOf(5, 4),
};
/** The pool's token vault of `mint`: DAMM.tokenVault for MINT, another for each other mint. */
const vaults = new Map<Address, Address>();
export function poolVaultOf(mint: Address): Address {
  if (mint === MINT) return DAMM.tokenVault;
  let vault = vaults.get(mint);
  if (!vault) {
    vault = addressOf(5, 100 + vaults.size);
    vaults.set(mint, vault);
  }
  return vault;
}

/**
 * The pool's reserve of `mint` on DLMM Pro, where a buy's tokens come from
 * and a sale's go: DLMM_SIDE.reserveX for MINT, another for each other
 * mint (a token account holds one mint).
 */
const reserves = new Map<Address, Address>();
export function reserveOf(mint: Address): Address {
  if (mint === MINT) return DLMM_SIDE.reserveX;
  let reserve = reserves.get(mint);
  if (!reserve) {
    reserve = addressOf(21, 100 + reserves.size);
    reserves.set(mint, reserve);
  }
  return reserve;
}
/** The pool's reserve of MINT. */
export const RESERVE = reserveOf(MINT);

/** The trader's wrapped-SOL account: its SOL isn't the token's, so no balance of it is kept. */
const TRADERS_SOL = addressOf(5, 5);
/** Bench's accounts of the token: its state (the vaults' authority), launch record, settings and payer. */
export const TOKEN_STATE = addressOf(6, 1);
const LAUNCH_RECORD = addressOf(6, 2);
const GLOBAL = addressOf(6, 3);
export const BENCH_PAYER = addressOf(6, 4);
export const { payoutVault: PAYOUT_VAULT, tokenVault: TOKEN_VAULT } =
  await payoutVaultsOf(MINT);
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const OTHER_PROGRAM = addressOf(7, 1);

// ---------------------------------------------------------------- DAMM v2, by its IDL

type IdlType = string | { defined: { name: string } };
type IdlField = { name: string; type: IdlType };
type IdlStruct = { name: string; type: { fields?: IdlField[] } };

const idlStructs = new Map(
  (idl.types as unknown as IdlStruct[]).map((struct) => [struct.name, struct])
);
const swapInstruction = (name: "swap" | "swap2") => {
  const found = idl.instructions.find((entry) => entry.name === name);
  if (!found) throw new Error(`the IDL has no instruction ${name}`);
  return found;
};
/** Anchor's tag for an event sent as an instruction (`EVENT_IX_TAG_LE`), which the IDL doesn't carry. */
const EVENT_TAG = [228, 69, 165, 46, 81, 203, 154, 29];
const SWAP_EVENT_DISCRIMINATOR = idl.events.find(
  (event) => event.name === "EvtSwap2"
)!.discriminator;

/** A value of an IDL type as borsh writes it: integers little-endian, a struct's fields one after the other. */
function borsh(type: IdlType, value: unknown, out: number[]) {
  if (typeof type === "object") {
    const fields = idlStructs.get(type.defined.name)?.type.fields;
    if (!fields) throw new Error(`the IDL has no struct ${type.defined.name}`);
    for (const field of fields)
      borsh(field.type, (value as Record<string, unknown>)[field.name], out);
    return;
  }
  if (value === undefined) throw new Error(`a ${type} is missing`);
  if (type === "pubkey") {
    out.push(...getAddressEncoder().encode(value as Address));
    return;
  }
  if (type === "bool") {
    out.push(value ? 1 : 0);
    return;
  }
  const size = { u8: 1, u64: 8, u128: 16 }[type];
  if (!size) throw new Error(`unexpected IDL type ${type}`);
  let rest = BigInt(value as bigint | number);
  for (let at = 0; at < size; at++) {
    out.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
}

const u64 = (value: bigint): number[] => {
  const out: number[] = [];
  borsh("u64", value, out);
  return out;
};

/** The Token program's Transfer: source, destination, authority. */
export const transferRan = (
  from: Address,
  to: Address,
  amount: bigint,
  authority: Address
): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [from, to, authority],
  data: Uint8Array.from([TRANSFER_DISCRIMINATOR, ...u64(amount)]),
});

/** TransferChecked: source, mint, destination, authority, with the decimals after the amount. */
export const transferCheckedRan = (
  from: Address,
  to: Address,
  amount: bigint,
  authority: Address,
  mint: Address = MINT
): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [from, mint, to, authority],
  data: Uint8Array.from([TRANSFER_CHECKED_DISCRIMINATOR, ...u64(amount), 6]),
});

/** What a swap is made of. */
export type MadeSwap = {
  side: "buy" | "sell";
  /** What the trader paid (a buy) or received (a sale). */
  lamports: bigint;
  /** What the trader received (a buy) or sold (a sale). */
  tokens: bigint;
  /** Who signed as its payer. */
  trader: Address;
  /** The trader's token account of the mint: where a buy's tokens go, and a sale's come from. */
  account: Address;
  /** Default: POOL. */
  pool?: Address;
  /** The pool's token. Default: MINT. */
  mint?: Address;
  /**
   * DAMM v2's instruction: given, the swap is DAMM v2's (swapRan's default
   * is `swap2`). Without it, tradeTop and the chain's buys and sales swap
   * on DLMM Pro.
   */
  instruction?: "swap" | "swap2";
};

/**
 * A swap as DAMM v2 runs it and the node lists it: the instruction, with
 * its accounts where the IDL has them, its two transfers, and the event it
 * sends itself.
 */
export function swapRan(made: MadeSwap): WatchInstruction[] {
  const pool = made.pool ?? POOL;
  const mint = made.mint ?? MINT;
  const tokenVault = poolVaultOf(mint);
  const buy = made.side === "buy";
  const [paid, got] = buy
    ? [made.lamports, made.tokens]
    : [made.tokens, made.lamports];
  const [from, to] = buy
    ? [TRADERS_SOL, made.account]
    : [made.account, TRADERS_SOL];
  const named: Record<string, Address> = {
    pool_authority: DAMM.poolAuthority,
    pool,
    input_token_account: from,
    output_token_account: to,
    token_a_vault: tokenVault,
    token_b_vault: DAMM.solVault,
    token_a_mint: mint,
    token_b_mint: WSOL_MINT_ADDRESS,
    payer: made.trader,
    token_a_program: TOKEN_PROGRAM_ADDRESS,
    token_b_program: TOKEN_PROGRAM_ADDRESS,
    // No referral: Anchor puts the program in an optional account's place.
    referral_token_account: DAMM_V2_PROGRAM_ADDRESS,
    event_authority: DAMM.eventAuthority,
    program: DAMM_V2_PROGRAM_ADDRESS,
  };
  const instruction = swapInstruction(made.instruction ?? "swap2");
  const parameters: number[] = [...u64(paid), ...u64(0n)];
  if (instruction.name === "swap2") parameters.push(0);
  const event: number[] = [...EVENT_TAG, ...SWAP_EVENT_DISCRIMINATOR];
  borsh(
    { defined: { name: "EvtSwap2" } },
    {
      pool,
      trade_direction: buy ? 1 : 0,
      collect_fee_mode: 1,
      has_referral: false,
      params: { amount_0: paid, amount_1: 0n, swap_mode: 0 },
      swap_result: {
        included_fee_input_amount: paid,
        excluded_fee_input_amount: paid,
        amount_left: 0n,
        output_amount: got,
        next_sqrt_price: 900_108_944_359_803_676n,
        claiming_fee: 0n,
        protocol_fee: 0n,
        compounding_fee: 0n,
        referral_fee: 0n,
      },
      included_transfer_fee_amount_in: paid,
      included_transfer_fee_amount_out: got,
      excluded_transfer_fee_amount_out: got,
      current_timestamp: 1_794_400_000n,
      reserve_a_amount: 1n,
      reserve_b_amount: 1n,
    },
    event
  );
  return [
    {
      programAddress: DAMM_V2_PROGRAM_ADDRESS,
      accounts: instruction.accounts.map((account) => named[account.name]),
      data: Uint8Array.from([...instruction.discriminator, ...parameters]),
    },
    transferCheckedRan(
      from,
      buy ? DAMM.solVault : tokenVault,
      paid,
      made.trader,
      buy ? WSOL_MINT_ADDRESS : mint
    ),
    transferCheckedRan(
      buy ? tokenVault : DAMM.solVault,
      to,
      got,
      DAMM.poolAuthority,
      buy ? mint : WSOL_MINT_ADDRESS
    ),
    {
      programAddress: DAMM_V2_PROGRAM_ADDRESS,
      accounts: [DAMM.eventAuthority],
      data: Uint8Array.from(event),
    },
  ];
}

/** Bench's instructions that swap, with the account each signs its swap with in place `payerAt`. */
const BENCH_SWAPS = {
  launch: { discriminator: LAUNCH_DISCRIMINATOR, payerAt: 9 },
  withdraw_all: { discriminator: WITHDRAW_ALL_DISCRIMINATOR, payerAt: 4 },
  reseed: { discriminator: RESEED_DISCRIMINATOR, payerAt: 1 },
} as const;

/** An instruction of Bench's that swaps, signing its swap with `signer`, and the swap DAMM v2 made under it. */
export function benchSwapRan(
  kind: keyof typeof BENCH_SWAPS,
  signer: Address,
  swap: Omit<MadeSwap, "trader">,
  programId: Address = BENCH_PROGRAM_ADDRESS
): WatchInstruction[] {
  const { discriminator, payerAt } = BENCH_SWAPS[kind];
  const accounts = Array.from({ length: 12 }, (_, at) => addressOf(8, at));
  accounts[payerAt] = signer;
  return [
    {
      programAddress: programId,
      accounts,
      data: Uint8Array.from(discriminator),
    },
    ...swapRan({ ...swap, trader: signer }),
  ];
}

// ---------------------------------------------------------------- logs

const DATA = "Program data: ";
const base64 = (bytes: ArrayLike<number>) =>
  Buffer.from(Uint8Array.from(bytes)).toString("base64");

/** One paid ticket of a payout. */
export type PaidTicket = {
  wallet: Address;
  /** The token account paid: the wallet's. */
  account: Address;
  deposit: bigint;
  tokens: bigint;
};

/** `PaidOut` as Bench's program logs it. */
export const paidOutLine = (paid: PaidTicket, mint: Address = MINT): string =>
  DATA +
  base64(
    getPaidOutEventEncoder().encode({
      mint,
      depositor: paid.wallet,
      deposit: paid.deposit,
      tokens: paid.tokens,
    })
  );

/**
 * A payout as Bench's program runs it: the instruction with its
 * `[ticket, destination]` pairs, a Transfer out of the payout vault for
 * each ticket that pays tokens, and the logs: Bench's frame, the Token
 * program's frame inside it for each transfer, then the `PaidOut` line.
 */
export function payoutRan(
  tickets: readonly PaidTicket[],
  programId: Address = BENCH_PROGRAM_ADDRESS
): { instructions: WatchInstruction[]; logs: string[] } {
  const token = `Program ${TOKEN_PROGRAM_ADDRESS}`;
  const logs = [
    `Program ${programId} invoke [1]`,
    "Program log: Instruction: Payout",
  ];
  const transfers: WatchInstruction[] = [];
  for (const paid of tickets) {
    if (paid.tokens > 0n) {
      transfers.push(
        transferRan(PAYOUT_VAULT, paid.account, paid.tokens, TOKEN_STATE)
      );
      logs.push(
        `${token} invoke [2]`,
        "Program log: Instruction: Transfer",
        `${token} consumed 4645 of 180000 compute units`,
        `${token} success`
      );
    }
    logs.push(paidOutLine(paid));
  }
  logs.push(
    `Program ${programId} consumed 31000 of 200000 compute units`,
    `Program ${programId} success`
  );
  return {
    instructions: [
      {
        programAddress: programId,
        accounts: [
          GLOBAL,
          BENCH_PAYER,
          TOKEN_STATE,
          LAUNCH_RECORD,
          PAYOUT_VAULT,
          TOKEN_VAULT,
          TOKEN_PROGRAM_ADDRESS,
          ...tickets.flatMap((paid, at) => [addressOf(9, at), paid.account]),
        ],
        data: Uint8Array.from(PAYOUT_DISCRIMINATOR),
      },
      ...transfers,
    ],
    logs,
  };
}

/** The associated token program's idempotent creation of `owner`'s account. */
export const createAccountRan = (
  owner: Address,
  account: Address,
  payer: Address = owner
): WatchInstruction => ({
  programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  accounts: [
    payer,
    account,
    owner,
    MINT,
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM_ADDRESS,
  ],
  data: Uint8Array.of(1),
});

/** The Token program's CloseAccount: the account, where its rent goes, its owner. */
export const closeAccountRan = (
  account: Address,
  owner: Address
): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [account, owner, owner],
  data: Uint8Array.of(9),
});

/** The Token program's SetAuthority of an account's owner: the account, its owner, then the new one in the data. */
export const setOwnerRan = (
  account: Address,
  owner: Address,
  next: Address
): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [account, owner],
  data: Uint8Array.from([6, 2, 1, ...getAddressEncoder().encode(next)]),
});

/** An instruction of some other program that names `accounts`. */
export const otherRan = (...accounts: Address[]): WatchInstruction => ({
  programAddress: OTHER_PROGRAM,
  accounts,
  data: Uint8Array.of(1),
});

// ---------------------------------------------------------------- the chain

/** A token account as the chain has it. */
type TokenAccount = { mint: Address; owner: Address; amount: bigint };

/** What a transaction does to the token accounts, in order. */
export type Move =
  | { kind: "create"; account: Address; owner: Address; mint?: Address }
  | { kind: "close"; account: Address }
  | { kind: "move"; from: Address; to: Address; amount: bigint }
  | { kind: "owner"; account: Address; owner: Address };

/** An instruction of the transaction's own, with the ones it called after it. */
export type Top = {
  ran: WatchInstruction;
  called?: readonly WatchInstruction[];
};

/** What a transaction is: who pays, what ran, what it logged and what it did to the token accounts. */
export type Made = {
  payer: Address;
  /** Each of its own instructions with the ones it called. */
  instructions: readonly Top[];
  logs?: readonly string[] | null;
  moves?: readonly Move[];
  /** More accounts it names, besides the instructions'. */
  names?: readonly Address[];
  failed?: boolean;
  /** Default: the next slot. */
  slot?: bigint;
  /** Whether the node says it is finalized. Default: true. */
  finalized?: boolean;
};

/** Every instruction in `list` as one of the transaction's own, calling nothing. */
export const own = (...list: WatchInstruction[]): Top[] =>
  list.map((ran) => ({ ran }));

/**
 * The made-up chain. Each landed transaction gets the next signature and
 * (unless given) the next slot, and goes on the list of every account it
 * names, as a node lists it. The token accounts it names are recorded
 * before and after it where it names a token program, as a node records
 * them.
 */
export class TestChain {
  readonly tokens = new Map<Address, TokenAccount>();
  readonly lists = new Map<Address, HistoryEntry[]>();
  readonly transactions = new Map<Signature, RpcTransaction>();
  private landed = 0;
  private readonly numbers = new Map<Signature, number>();
  slot = 400_000_000n;

  constructor() {
    // The pool's and the payout vault's tokens, from before any history
    // read: the pool's reserve on DLMM Pro, and its vault on DAMM v2.
    this.tokens.set(RESERVE, {
      mint: MINT,
      owner: DLMM_SIDE.poolAuthority,
      amount: 10n ** 18n,
    });
    this.tokens.set(DAMM.tokenVault, {
      mint: MINT,
      owner: DAMM.poolAuthority,
      amount: 10n ** 18n,
    });
    this.tokens.set(PAYOUT_VAULT, {
      mint: MINT,
      owner: TOKEN_STATE,
      amount: 10n ** 15n,
    });
  }

  /** The pool's reserve of `mint` on DLMM Pro, with tokens in it from before any history read. */
  reserve(mint: Address): Address {
    const reserve = reserveOf(mint);
    if (!this.tokens.has(reserve))
      this.tokens.set(reserve, {
        mint,
        owner: DLMM_SIDE.poolAuthority,
        amount: 10n ** 18n,
      });
    return reserve;
  }

  /** The pool's token vault of `mint` on DAMM v2, with tokens in it from before any history read. */
  vault(mint: Address): Address {
    const vault = poolVaultOf(mint);
    if (!this.tokens.has(vault))
      this.tokens.set(vault, {
        mint,
        owner: DAMM.poolAuthority,
        amount: 10n ** 18n,
      });
    return vault;
  }

  /** The pool's account of the swap's mint that the swap moves tokens out of and into. */
  private poolAccount(swap: Omit<MadeSwap, "side">): Address {
    const mint = swap.mint ?? MINT;
    return swap.instruction ? this.vault(mint) : this.reserve(mint);
  }

  /** What `account` holds now: 0 where it isn't a token account. */
  balance(account: Address): bigint {
    return this.tokens.get(account)?.amount ?? 0n;
  }

  private apply(move: Move) {
    switch (move.kind) {
      case "create":
        if (this.tokens.has(move.account))
          throw new Error("an account that exists can't be created");
        this.tokens.set(move.account, {
          mint: move.mint ?? MINT,
          owner: move.owner,
          amount: 0n,
        });
        return;
      case "close": {
        const account = this.tokens.get(move.account);
        if (!account || account.amount !== 0n)
          throw new Error("only an empty account closes");
        this.tokens.delete(move.account);
        return;
      }
      case "move": {
        const from = this.tokens.get(move.from);
        const to = this.tokens.get(move.to);
        if (!from || !to || from.mint !== to.mint || from.amount < move.amount)
          throw new Error("a move the Token program would refuse");
        from.amount -= move.amount;
        to.amount += move.amount;
        return;
      }
      case "owner": {
        const account = this.tokens.get(move.account);
        if (!account) throw new Error("no such account");
        account.owner = move.owner;
        return;
      }
    }
  }

  /** The token accounts among `keys`, as the node records them. */
  private recorded(keys: readonly Address[]): RpcTokenBalance[] {
    const out: RpcTokenBalance[] = [];
    keys.forEach((key, accountIndex) => {
      const account = this.tokens.get(key);
      if (account)
        out.push({
          accountIndex,
          mint: account.mint,
          owner: account.owner,
          uiTokenAmount: { amount: account.amount.toString() },
        });
    });
    return out;
  }

  /** The number of the transaction `signature` names, in the order they landed, from 0. */
  numberOf(signature: Signature): number | null {
    const number = this.numbers.get(signature);
    return number === undefined ? null : number;
  }

  /** Lands `made` and returns its signature. */
  land(made: Made): Signature {
    const signature = signatureOf(this.landed);
    this.numbers.set(signature, this.landed);
    this.landed += 1;
    const slot = made.slot ?? (this.slot += 1n);
    const keys: Address[] = [made.payer];
    const at = (address: Address) => {
      let index = keys.indexOf(address);
      if (index < 0) index = keys.push(address) - 1;
      return index;
    };
    const rpc = (ran: WatchInstruction): RpcInstruction => ({
      programIdIndex: at(ran.programAddress),
      accounts: ran.accounts.map(at),
      data: getBase58Decoder().decode(ran.data),
    });
    const tops = made.instructions.map(({ ran }) => rpc(ran));
    const inner = made.instructions.flatMap(({ called }, index) =>
      called && called.length > 0
        ? [{ index, instructions: called.map(rpc) }]
        : []
    );
    for (const move of made.moves ?? []) {
      if (move.kind === "move") {
        at(move.from);
        at(move.to);
      } else at(move.account);
    }
    for (const address of made.names ?? []) at(address);

    // A node records token balances only where a token program is named.
    const recording = keys.includes(TOKEN_PROGRAM_ADDRESS);
    const pre = recording ? this.recorded(keys) : [];
    if (!made.failed) for (const move of made.moves ?? []) this.apply(move);
    const post = recording ? this.recorded(keys) : [];

    this.transactions.set(signature, {
      slot,
      blockTime: 1_794_400_000n + slot,
      meta: {
        err: made.failed ? { InstructionError: [0, "Custom"] } : null,
        preTokenBalances: pre,
        postTokenBalances: post,
        logMessages: made.logs === undefined ? [] : made.logs,
        loadedAddresses: { writable: [], readonly: [] },
        innerInstructions: inner,
      },
      transaction: { message: { accountKeys: keys, instructions: tops } },
    });
    const inSlot = [...this.transactions.values()].filter(
      (transaction) => transaction.slot === slot
    ).length;
    const entry: HistoryEntry = {
      signature,
      slot,
      blockTime: 1_794_400_000n + slot,
      failed: made.failed ?? false,
      finalized: made.finalized ?? true,
      index: inSlot - 1,
    };
    // Newest first: a transaction of a later slot goes on top.
    for (const key of new Set(keys)) {
      const list = this.lists.get(key) ?? [];
      list.unshift(entry);
      this.lists.set(key, list);
    }
    return signature;
  }

  /**
   * Every transaction that names one of `accounts`, the oldest first, in
   * the browser's form: what a replay of their history reads.
   */
  history(...accounts: Address[]): ChainTransaction[] {
    const signatures = new Set<Signature>();
    for (const account of accounts)
      for (const { signature } of this.lists.get(account) ?? [])
        signatures.add(signature);
    return [...this.transactions.keys()]
      .filter((signature) => signatures.has(signature))
      .map((signature) =>
        toChainTransaction(signature, this.transactions.get(signature)!)
      );
  }

  /** The node now says `signature` is finalized. */
  finalize(signature: Signature) {
    for (const list of this.lists.values())
      for (const [at, entry] of list.entries())
        if (entry.signature === signature)
          list[at] = { ...entry, finalized: true };
  }

  // ---------------------------------------------------------------- what members do

  /**
   * A buy on the pool: the trader's account is created first where it
   * isn't there, then the swap brings the tokens into it.
   */
  buy(swap: Omit<MadeSwap, "side">, made: Partial<Made> = {}): Signature {
    const owner = this.tokens.get(swap.account)?.owner ?? swap.trader;
    const create = !this.tokens.has(swap.account);
    const mint = swap.mint ?? MINT;
    const vault = this.poolAccount(swap);
    return this.land({
      payer: swap.trader,
      instructions: [
        ...(create ? own(createAccountRan(owner, swap.account)) : []),
        tradeTop({ ...swap, side: "buy" }),
      ],
      moves: [
        ...(create
          ? [{ kind: "create" as const, account: swap.account, owner, mint }]
          : []),
        {
          kind: "move",
          from: vault,
          to: swap.account,
          amount: swap.tokens,
        },
      ],
      ...made,
    });
  }

  /** A sale on the pool, out of the trader's account; `close` closes the account after it. */
  sell(
    swap: Omit<MadeSwap, "side">,
    made: Partial<Made> & { close?: boolean } = {}
  ): Signature {
    const { close, ...rest } = made;
    const vault = this.poolAccount(swap);
    return this.land({
      payer: swap.trader,
      instructions: [
        tradeTop({ ...swap, side: "sell" }),
        ...(close ? own(closeAccountRan(swap.account, swap.trader)) : []),
      ],
      moves: [
        {
          kind: "move",
          from: swap.account,
          to: vault,
          amount: swap.tokens,
        },
        ...(close ? [{ kind: "close" as const, account: swap.account }] : []),
      ],
      ...rest,
    });
  }

  /**
   * A payout batch as Bench's launcher sends it: an idempotent creation of
   * each depositor's account, then the payout, which pays each ticket out
   * of the payout vault.
   */
  payout(tickets: readonly PaidTicket[], made: Partial<Made> = {}): Signature {
    const { instructions, logs } = payoutRan(tickets);
    const [payout, ...transfers] = instructions;
    const creates = tickets.filter(({ account }) => !this.tokens.has(account));
    return this.land({
      payer: BENCH_PAYER,
      instructions: [
        ...own(
          ...creates.map(({ wallet, account }) =>
            createAccountRan(wallet, account, BENCH_PAYER)
          )
        ),
        { ran: payout, called: transfers },
      ],
      logs,
      moves: [
        ...creates.map(({ wallet, account }) => ({
          kind: "create" as const,
          account,
          owner: wallet,
        })),
        ...tickets
          .filter(({ tokens }) => tokens > 0n)
          .map(({ account, tokens }) => ({
            kind: "move" as const,
            from: PAYOUT_VAULT,
            to: account,
            amount: tokens,
          })),
      ],
      ...made,
    });
  }

  /** The Token program's SetAuthority: `account` gets a new owner. */
  handOver(
    account: Address,
    owner: Address,
    made: Partial<Made> = {}
  ): Signature {
    const current = this.tokens.get(account)?.owner ?? STRANGER;
    return this.land({
      payer: current,
      instructions: own(setOwnerRan(account, current, owner)),
      moves: [{ kind: "owner", account, owner }],
      ...made,
    });
  }

  /** A plain Token-program transfer, signed by the source's owner; `create` creates the destination first. */
  transfer(
    from: Address,
    to: Address,
    amount: bigint,
    made: Partial<Made> & { create?: Address } = {}
  ): Signature {
    const { create, ...rest } = made;
    const owner = this.tokens.get(from)?.owner ?? STRANGER;
    return this.land({
      payer: owner,
      instructions: own(
        ...(create ? [createAccountRan(create, to, owner)] : []),
        transferRan(from, to, amount, owner)
      ),
      moves: [
        ...(create
          ? [{ kind: "create" as const, account: to, owner: create }]
          : []),
        { kind: "move", from, to, amount },
      ],
      ...rest,
    });
  }
}

/**
 * A swap as DLMM Pro runs it and the node lists it
 * (app/lib/chain/test-dlmm-swaps.ts): the instruction, its two transfers
 * and its event, the token moving out of or into the pool's reserve of the
 * mint.
 */
export function dlmmSwapOf(made: MadeSwap): WatchInstruction[] {
  const mint = made.mint ?? MINT;
  return dlmmSwapRan({
    side: made.side,
    lamports: made.lamports,
    tokens: made.tokens,
    trader: made.trader,
    account: made.account,
    pool: made.pool ?? POOL,
    mint,
    reserveX: reserveOf(mint),
  });
}

/**
 * A swap as one of the transaction's own instructions, with what it
 * called: DLMM Pro's, or DAMM v2's where the swap names its instruction.
 */
export function tradeTop(swap: MadeSwap): Top {
  const [ran, ...called] = swap.instruction ? swapRan(swap) : dlmmSwapOf(swap);
  return { ran, called };
}

// ---------------------------------------------------------------- the node

/** A reader over the chain, which writes down every request it answers. */
export type TestReader = TokenHistoryReader & {
  /** Each request, in the order asked: `list <account> before until limit` or `tx <signature>`. */
  asked: string[];
};

/**
 * A node over `chain`. `pageCap` gives fewer entries than asked for, as a
 * node may; `unserved` are transactions it doesn't serve; `fails` makes a
 * request reject instead of answering (where it returns something).
 */
export function nodeOver(
  chain: TestChain,
  options: {
    pageCap?: number;
    unserved?: ReadonlySet<Signature>;
    /** Entries the node's lists leave out, as a node that lost them would. */
    hidden?: ReadonlySet<Signature>;
    /** A node that doesn't know the entry `until` names, and lists on past it. */
    ignoresUntil?: boolean;
    fails?: (request: string) => unknown;
  } = {}
): TestReader {
  const asked: string[] = [];
  /** A transaction by the number it landed as. */
  const label = (signature: Signature | null) =>
    signature === null ? "-" : `#${chain.numberOf(signature) ?? "?"}`;
  const name = (address: Address) => {
    for (const [called, known] of Object.entries(NAMES))
      if (known === address) return called;
    return address;
  };
  return {
    asked,
    async signatures(address, { before, until, limit }) {
      const request = `list ${name(address)} before=${label(before)} until=${label(until)} limit=${limit}`;
      asked.push(request);
      const failure = options.fails?.(request);
      if (failure) throw failure;
      const list = (chain.lists.get(address) ?? []).filter(
        ({ signature }) => !options.hidden?.has(signature)
      );
      let from = 0;
      if (before) {
        const at = list.findIndex((entry) => entry.signature === before);
        if (at < 0) return [];
        from = at + 1;
      }
      const page: HistoryEntry[] = [];
      const most = Math.min(limit, options.pageCap ?? limit);
      for (let at = from; at < list.length && page.length < most; at++) {
        if (list[at].signature === until && !options.ignoresUntil) break;
        page.push(list[at]);
      }
      return page;
    },
    async transaction(signature) {
      const request = `tx ${label(signature)}`;
      asked.push(request);
      const failure = options.fails?.(request);
      if (failure) throw failure;
      if (options.unserved?.has(signature)) return null;
      const found = chain.transactions.get(signature);
      return found ? toChainTransaction(signature, found) : null;
    },
  };
}

/** The accounts the requests name, by name. */
const NAMES: Record<string, Address> = {
  ACCOUNT,
  SECOND_ACCOUNT,
  STRANGERS_ACCOUNT,
};
