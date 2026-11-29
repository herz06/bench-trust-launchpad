/**
 * What is around one trade on a Bench token's pool, as the member's own
 * browser builds it (docs/creator-withdrawal-model.md, Fees and Who pays
 * transaction fees and rent): the member's wallet pays the network fee,
 * signs alone and trades between its own accounts. No Bench server is in a
 * trade's path, and no Bench program either: a trade is one swap of
 * Meteora's DLMM Pro between the member's two token accounts
 * (app/lib/dlmm/swap.ts, put in the middle by
 * app/lib/amm/trade-instructions.ts), with what wrapped SOL needs around it
 * (`wrapTradeSwap`) and the checks of its amounts first
 * (`assertTradeAmounts`).
 *
 * - **Every trade has a wrapped-SOL account of its own** (the second
 *   review's H-04, 2026-11-27): made for the trade at an address worked
 *   out from the member's wallet and a seed drawn for the trade, and closed
 *   at its end. A trade never touches the member's associated wrapped-SOL
 *   account, so a close authority that a copied session set on that one
 *   can't stop every trade (`wrapTradeSwap`).
 * - A buy: the member's token account is created if it is missing, the
 *   trade's wrapped-SOL account is opened with the SOL to spend in it, the
 *   swap runs, and the account is closed again.
 * - A sale: the trade's wrapped-SOL account is opened, the swap runs, and
 *   the account is closed, which puts the SOL received into the wallet. A
 *   sale of everything the member holds closes their token account too.
 * - A large trade, on a cluster that sends those privately through Jito
 *   (protection.ts), ends with its tip: a transfer from the wallet to one of
 *   Jito's tip accounts, naming the generic marker (jito/tip.ts).
 *
 * Every trade is "exact in": the whole amount for at least `minimumOut`, or
 * nothing at all. The minimum comes from the quote the member saw (quote.ts,
 * `minimumOut`). A trade without a minimum isn't built here.
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import {
  findAssociatedTokenPda,
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeAccount3Instruction,
  getRevokeInstruction,
} from "@solana-program/token";
import {
  AccountRole,
  address,
  createAddressWithSeed,
  getAddressEncoder,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import {
  getTipInstruction,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../jito/tip";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import type { TradeProtection } from "./protection";

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
/** The System Program's instruction 2: Transfer { lamports }. */
const TRANSFER_INSTRUCTION = 2;
/** The System Program's instruction 9: AllocateWithSeed { base, seed, space, owner }. */
const ALLOCATE_WITH_SEED_INSTRUCTION = 9;
/** A token account's size: what a trade's wrapped-SOL account is given. */
export const TRADE_WSOL_ACCOUNT_SIZE = 165n;
/** The longest seed an address made with a seed takes (the System Program's MAX_SEED_LEN). */
const MAX_SEED_BYTES = 32;
/** The most a token account holds, so the most a trade can pay or ask for. */
const U64_MAX = (1n << 64n) - 1n;

/**
 * A trade's network fee, in lamports: one signature, the member's, and no
 * priority fee.
 */
export const TRADE_FEE_LAMPORTS = 5_000n;

/** A Bench token and its pool (from the token's launch record). */
export type PoolRef = { mint: Address; pool: Address };

const writable = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.WRITABLE,
});
const signing = (
  signer: TransactionSigner,
  role: AccountRole.READONLY_SIGNER | AccountRole.WRITABLE_SIGNER
): AccountSignerMeta => ({ address: signer.address, role, signer });

/**
 * A seed for a trade's own wrapped-SOL account: 16 hexadecimal digits from
 * 8 random bytes, drawn afresh for each trade. Nobody can open an account
 * at its address before the trade does without the wallet's signature
 * (`getAllocateWithSeedInstruction`), and a copied session that guessed
 * seeds ahead would have to hit the one drawn later, at a 2^-64 chance a
 * guess.
 */
export function newTradeWsolSeed(
  random: (bytes: Uint8Array) => Uint8Array = (bytes) =>
    globalThis.crypto.getRandomValues(bytes)
): string {
  return Array.from(random(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

/**
 * A trade's own wrapped-SOL account: the address made from the member's
 * wallet, `seed` and the Token program, which owns the account once it is
 * opened (the System Program's address with a seed). Rejects a seed that
 * is empty or longer than 32 bytes.
 */
export async function findTradeWsolAccount(
  wallet: Address,
  seed: string
): Promise<Address> {
  if (seed.length === 0) throw new RangeError("A trade's account has a seed");
  return createAddressWithSeed({
    baseAddress: wallet,
    programAddress: TOKEN_PROGRAM_ADDRESS,
    seed,
  });
}

/**
 * A seed for a new account of a member's, drawn where the account at the
 * usual address can't be used (the verification round's R-H-04-V1): a
 * copied session can occupy that address for good, since it follows from
 * the wallet and the mint alone. "r" and 16 hexadecimal digits from 8
 * random bytes, drawn when it is used: nobody can occupy it ahead, and it
 * never meets a trade's own wrapped-SOL seed (16 digits, no letter first)
 * or the mint's (32 characters).
 */
export function newReceiveSeed(
  random: (bytes: Uint8Array) => Uint8Array = (bytes) =>
    globalThis.crypto.getRandomValues(bytes)
): string {
  return `r${newTradeWsolSeed(random)}`;
}

/**
 * A member's token account at the address made from their wallet, `seed`
 * and the Token program (the System Program's address with a seed): their
 * other account of a mint (`receiveSeedOf`), or a new one
 * (`newReceiveSeed`). Rejects a seed that is empty or longer than 32 bytes.
 */
export async function findSeededTokenAccount(
  wallet: Address,
  seed: string
): Promise<Address> {
  if (
    seed.length === 0 ||
    new TextEncoder().encode(seed).length > MAX_SEED_BYTES
  )
    throw new RangeError("A seed is 1 to 32 bytes");
  return createAddressWithSeed({
    baseAddress: wallet,
    programAddress: TOKEN_PROGRAM_ADDRESS,
    seed,
  });
}

/**
 * The seed of a member's account of `mint` besides their associated one,
 * where Bench pays a trusted sale's tokens that waited when the associated
 * account can't take them (revoke.ts: receiveTokens): the first 32
 * characters of the mint's address. One account per mint and wallet, at
 * an address the pages find again without asking for every account the
 * wallet holds (the trade box sells from it: chain.ts). A trade's own
 * wrapped-SOL account's seed has 16 characters, so the two never meet.
 */
export function receiveSeedOf(mint: Address): string {
  return mint.slice(0, MAX_SEED_BYTES);
}

/**
 * A member's account of `mint` besides their associated one
 * (`receiveSeedOf`): the System Program's address with a seed, from their
 * wallet, the seed and the Token program.
 */
export async function findReceiveAccount(
  wallet: Address,
  mint: Address
): Promise<Address> {
  return findSeededTokenAccount(wallet, receiveSeedOf(mint));
}

/**
 * A token account of `mint` held by `owner`'s wallet, opened at the address
 * with a seed `account` (`findTradeWsolAccount`, `findReceiveAccount`), in
 * three instructions only the wallet's signature can take: `lamports` from
 * the wallet into it (its rent, and for wrapped SOL what it is to hold),
 * the System Program's AllocateWithSeed (165 bytes, handed to the Token
 * program), and the Token program's InitializeAccount3. Nobody can set a
 * delegate or a close authority on it in between.
 */
export function openSeededTokenAccount(input: {
  owner: TransactionSigner;
  account: Address;
  seed: string;
  mint: Address;
  lamports: bigint;
}): Instruction[] {
  const { owner, account } = input;
  if (input.lamports < 0n || input.lamports > U64_MAX)
    throw new RangeError("Not an amount to open a trade's account with");
  return [
    getTransferInstruction({
      from: owner,
      to: account,
      lamports: input.lamports,
    }),
    getAllocateWithSeedInstruction({
      account,
      base: owner,
      seed: input.seed,
      space: TRADE_WSOL_ACCOUNT_SIZE,
      owner: TOKEN_PROGRAM_ADDRESS,
    }),
    getInitializeAccount3Instruction({
      account,
      mint: input.mint,
      owner: owner.address,
    }),
  ];
}

/** The member's two token accounts: their associated ones for the token and for wrapped SOL. */
export async function findTraderAccounts(
  wallet: Address,
  mint: Address
): Promise<{ tokens: Address; wsol: Address }> {
  const associated = async (of: Address) =>
    (
      await findAssociatedTokenPda({
        owner: wallet,
        mint: of,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )[0];
  const [tokens, wsol] = await Promise.all([
    associated(mint),
    associated(WSOL_MINT_ADDRESS),
  ]);
  return { tokens, wsol };
}

const transferData = getStructEncoder([
  ["instruction", getU32Encoder()],
  ["lamports", getU64Encoder()],
]);

/**
 * The System Program's transfer of `lamports` from `from`'s wallet to `to`,
 * encoded by hand: the app has no client for the System Program.
 */
export function getTransferInstruction(input: {
  from: TransactionSigner;
  to: Address;
  lamports: bigint;
}): Instruction {
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      signing(input.from, AccountRole.WRITABLE_SIGNER),
      writable(input.to),
    ],
    data: new Uint8Array(
      transferData.encode({
        instruction: TRANSFER_INSTRUCTION,
        lamports: input.lamports,
      })
    ),
  };
}

/**
 * The System Program's AllocateWithSeed of `account` (the address made from
 * `base`, `seed` and `owner`): `space` bytes, handed to `owner`. Encoded by
 * hand, as the program reads it: the instruction as a u32, the base, the
 * seed as a u64 length and its bytes, the space as a u64, the owner. The
 * base signs; the account itself can't, and needn't. It takes an account
 * that already holds lamports, as long as nobody has given it data or
 * another program: a transfer to the address ahead of the trade (anyone
 * can make one) doesn't stop it, as it would stop CreateAccountWithSeed.
 */
export function getAllocateWithSeedInstruction(input: {
  account: Address;
  base: TransactionSigner;
  seed: string;
  space: bigint;
  owner: Address;
}): Instruction {
  const seed = new TextEncoder().encode(input.seed);
  if (seed.length === 0 || seed.length > MAX_SEED_BYTES)
    throw new RangeError("A seed is 1 to 32 bytes");
  const key = getAddressEncoder();
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      writable(input.account),
      signing(input.base, AccountRole.READONLY_SIGNER),
    ],
    data: Uint8Array.from([
      ...getU32Encoder().encode(ALLOCATE_WITH_SEED_INSTRUCTION),
      ...key.encode(input.base.address),
      ...getU64Encoder().encode(BigInt(seed.length)),
      ...seed,
      ...getU64Encoder().encode(input.space),
      ...key.encode(input.owner),
    ]),
  };
}

export type TradeInput = {
  /**
   * The member's wallet: it pays the fee, signs, and trades between its own
   * accounts. Give the transaction this same signer as its fee payer: Kit
   * refuses a transaction with two different signers for one address.
   */
  trader: TransactionSigner;
  side: "buy" | "sell";
  /** Lamports for a buy, the token's base units for a sale. */
  amountIn: bigint;
  /** What the trade must bring at least, or the program refuses it (quote.ts: minimumOut). */
  minimumOut: bigint;
  /** The treasury's wrapped-SOL account, if it exists (referral.ts); null to name none. */
  referralAccount: Address | null;
  /**
   * The trade's own wrapped-SOL account (`wrapTradeSwap`): the seed drawn
   * for it (`newTradeWsolSeed`), and the rent it is opened with: what the
   * cluster asks a token account to hold (165 bytes), which comes back when
   * it closes.
   */
  wsol: { seed: string; rent: bigint };
  /**
   * The member's token account a sale sells from: their associated one when
   * left out, or another of theirs of the mint where that can't be used
   * (chain.ts: TradeMember.sellFrom). A buy takes no notice of it.
   */
  tokenAccount?: Address;
  /**
   * Where a buy's tokens go when another wallet holds the member's
   * associated account (the verification round's R-H-04-V1; chain.ts:
   * TradeMember.buyInto): another clean account of theirs of the mint,
   * opened first at `open.seed` where it isn't there yet, with a token
   * account's rent from the wallet (`wsol.rent`: the same size). One that
   * is there already is revoked first, by the wallet (`wrapTradeSwap`).
   * Absent: the associated account, created if it is missing. A sale takes
   * no notice of it.
   */
  buyInto?: { account: Address; open: { seed: string } | null } | null;
  /**
   * A sale of everything the member holds: the account it sells from is
   * closed after it, and its rent is theirs again. The account must then be
   * empty, so the whole trade fails if `amountIn` isn't all of it. A buy
   * takes no notice of it.
   */
  sellsAll?: boolean;
  /**
   * The tip of a trade that goes privately through Jito (protection.ts:
   * protectionFor); null or absent for a trade that goes the normal way.
   */
  protection?: TradeProtection | null;
};

/**
 * A private trade's tip (jito/tip.ts: getTipInstruction), paid from the
 * member's wallet: named with the trade's own signer, as every other
 * instruction of the trade names the wallet. Within a trade's own limits,
 * which are narrower than a pull's: no tip of more is built.
 */
function tipOf(
  trader: TransactionSigner,
  protection: TradeProtection
): Instruction {
  if (
    protection.tipLamports < TRADE_MIN_TIP_LAMPORTS ||
    protection.tipLamports > TRADE_MAX_TIP_LAMPORTS
  )
    throw new RangeError(
      `A trade tips between ${TRADE_MIN_TIP_LAMPORTS} and ${TRADE_MAX_TIP_LAMPORTS} lamports`
    );
  const tip = getTipInstruction({
    payer: trader.address,
    tipAccount: protection.tipAccount,
    lamports: protection.tipLamports,
  });
  return {
    ...tip,
    accounts: [
      signing(trader, AccountRole.WRITABLE_SIGNER),
      ...(tip.accounts ?? []).slice(1),
    ],
  };
}

/**
 * Refuses a trade's amount or minimum that isn't between 1 and the largest
 * u64, with a RangeError, before anything of the trade is built. A minimum
 * of 0 would let the program take the member's SOL or tokens and give
 * nothing back.
 */
export function assertTradeAmounts(
  input: Pick<TradeInput, "amountIn" | "minimumOut">
): void {
  const { amountIn, minimumOut } = input;
  if (amountIn < 1n || amountIn > U64_MAX)
    throw new RangeError("Not an amount to trade");
  if (minimumOut < 1n || minimumOut > U64_MAX)
    throw new RangeError("A trade names the least it may bring");
}

/**
 * The instructions of one trade around its `swap`, in order: what the
 * trade's wrapped-SOL account and the member's token account need before
 * and after it, and a private trade's tip. The swap is DLMM Pro's
 * (app/lib/amm/trade-instructions.ts) between the member's associated token
 * account for `mint` and the trade's own wrapped-SOL account
 * (`findTradeWsolAccount` of `input.wsol.seed`), which it must name.
 *
 * **The trade's own wrapped-SOL account** is opened in three steps that
 * only the wallet's signature can take, and closed at the end:
 * - the lamports it starts with, from the wallet: its rent, and for a buy
 *   the SOL to spend;
 * - the System Program's AllocateWithSeed: 165 bytes, handed to the Token
 *   program (`getAllocateWithSeedInstruction`);
 * - the Token program's InitializeAccount3, for wrapped SOL, held by the
 *   wallet: everything in it above its rent is then wrapped SOL, so a buy
 *   needs no `sync_native`.
 * Nobody else signs for it, so a Turnkey session signs a trade as before
 * (docs/connections-and-approvals.md: the session's scope refuses only a
 * System `AdvanceNonceAccount` first). Nobody can set a delegate or a close
 * authority on it before the swap, and the close at the end is the
 * wallet's: it pays everything in it to the wallet.
 *
 * A buy of `amountIn` lamports:
 * 1. the member's token account, created if it is missing; after a
 *    hand-over (`buyInto`), their other account, opened where it isn't
 *    there yet, revoked by the wallet where it is;
 * 2. the rent and `amountIn` lamports from the wallet into the trade's
 *    account, which is allocated and initialized (above);
 * 3. the swap;
 * 4. the trade's account closed: its rent is SOL in the wallet again.
 *
 * A sale of `amountIn` base units, from the member's associated token
 * account or the other account of theirs `tokenAccount` names:
 * 1. the rent from the wallet into the trade's account, which is allocated
 *    and initialized;
 * 2. the swap;
 * 3. the trade's account closed: the SOL received, and the account's rent,
 *    are in the wallet;
 * 4. with `sellsAll`, the account it sold from closed: its rent comes back
 *    too.
 *
 * With a `protection`, either ends with the tip, last in the transaction as
 * Bench's tips always are (jito/tip.ts). It is paid only if the trade lands.
 *
 * The token account is the member's associated one, created by an
 * instruction that does nothing where the account exists, so a trade
 * doesn't depend on what the page last read.
 *
 * Throws for a tip outside a trade's limits (TRADE_MIN_TIP_LAMPORTS to
 * TRADE_MAX_TIP_LAMPORTS) or to an account that isn't one of Jito's
 * (jito/tip.ts), for a seed that isn't 1 to 32 bytes, and for a rent that,
 * with what a buy spends, isn't a u64. The amounts are
 * `assertTradeAmounts`'s to check.
 */
export async function wrapTradeSwap(
  mint: Address,
  input: TradeInput,
  swap: Instruction
): Promise<Instruction[]> {
  const { trader, side, amountIn } = input;
  const [{ tokens }, wsol] = await Promise.all([
    findTraderAccounts(trader.address, mint),
    findTradeWsolAccount(trader.address, input.wsol.seed),
  ]);
  const close = (account: Address): Instruction =>
    getCloseAccountInstruction({
      account,
      destination: trader.address,
      owner: trader,
    });
  if (input.wsol.rent < 0n)
    throw new RangeError("Not an amount to open a trade's account with");
  const open = openSeededTokenAccount({
    owner: trader,
    account: wsol,
    seed: input.wsol.seed,
    mint: WSOL_MINT_ADDRESS,
    lamports: input.wsol.rent + (side === "buy" ? amountIn : 0n),
  });
  // Closing the trade's account pays everything in it to the wallet: what
  // the swap left or brought, and the account's rent.
  const closeWsol = close(wsol);
  const tip = input.protection ? [tipOf(trader, input.protection)] : [];

  if (side === "buy") {
    // The account the buy pays into: the associated one, created where it
    // is missing (the creation fails where another wallet holds it); or,
    // where another wallet holds that one, another of the member's, opened
    // first where it isn't there yet (R-H-04-V1). One that is there already
    // is revoked first, by the wallet: the Token program takes a Revoke
    // only from the account's holder, so the whole trade fails unless the
    // wallet holds it, whatever the browser's RPC said of it, and a
    // delegate the RPC didn't show is taken back before the tokens arrive
    // (the follow-up round's 05-3).
    const into = input.buyInto ?? null;
    const destination = into
      ? into.open
        ? openSeededTokenAccount({
            owner: trader,
            account: into.account,
            seed: into.open.seed,
            mint,
            lamports: input.wsol.rent,
          })
        : [getRevokeInstruction({ source: into.account, owner: trader })]
      : [
          getCreateAssociatedTokenIdempotentInstruction({
            payer: trader,
            ata: tokens,
            owner: trader.address,
            mint,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          }),
        ];
    return [...destination, ...open, swap, closeWsol, ...tip];
  }
  return [
    ...open,
    swap,
    closeWsol,
    ...(input.sellsAll ? [close(input.tokenAccount ?? tokens)] : []),
    ...tip,
  ];
}

/**
 * The lamports a trade needs in the wallet besides what it trades with, for
 * the page's "not enough SOL" check before anything is signed. A buy of
 * `amountIn` lamports goes through with `amountIn + needed` in the wallet, a
 * sale with `needed`.
 *
 * - `needed`: the network fee, and the rent of each account the trade
 *   opens: its own wrapped-SOL account, every time (`wrapTradeSwap`), and
 *   for a buy the member's token account if it isn't there.
 *   `tokenAccountRent` is what the cluster asks for a token account (165
 *   bytes); both accounts are that size. A trade that goes privately pays
 *   its tip as well (`tipLamports`; before the press the most it can be:
 *   protection.ts, tipToCount), which the page counts as part of the
 *   network fee.
 * - `returned`: the part of `needed` that is in the wallet again when the
 *   trade has landed: the rent of its wrapped-SOL account, which it
 *   closes. So `needed - returned` is what the trade costs besides the
 *   trading: the fee, and on a first buy the token account's rent, which
 *   stays in that account until a sale of everything closes it.
 *
 * Not in here:
 * - What a sale of everything pays the wallet on top: the token account's
 *   rent.
 * - The wallet's own rent minimum. Solana takes a fee only from a wallet
 *   that keeps that minimum afterwards (or nothing at all), which matters
 *   to a wallet within the fee of it: its trade fails in the simulation.
 * - A priority fee: a trade made on Bench carries none.
 */
export function tradeCosts(input: {
  side: "buy" | "sell";
  hasTokenAccount: boolean;
  tokenAccountRent: bigint;
  /** The tip of a trade that goes privately; none by default. */
  tipLamports?: bigint;
}): { needed: bigint; returned: bigint } {
  // A sale's token account is there, or there is nothing to sell.
  const kept =
    input.side === "buy" && !input.hasTokenAccount
      ? input.tokenAccountRent
      : 0n;
  const lent = input.tokenAccountRent;
  const fee = TRADE_FEE_LAMPORTS + (input.tipLamports ?? 0n);
  return { needed: fee + kept + lent, returned: lent };
}
