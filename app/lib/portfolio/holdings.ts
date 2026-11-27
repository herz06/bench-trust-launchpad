/**
 * What a member holds, read by their own browser from the chain through the
 * browser's RPC, never through Bench (docs/docs-index.md, step 9: a member's
 * own figures are read by their own browser; Bench's server works nothing
 * out from a member's wallet):
 *
 *   loadHoldings(reader, …)  → the wallet's SOL, its Bench tokens by mint
 *                              (every token account of each), its
 *                              deposits in trusted sales, the tokens of a
 *                              sale's payout that wait for it, and the
 *                              permissions others hold on its accounts
 *
 * The header's balance and portfolio, "You hold" on the Trade page and My
 * Portfolio are worked out from this (positions.ts).
 *
 * - **The tokens** are every account of the Token program the wallet owns,
 *   in one request (`getTokenAccountsByOwner`): Bench's trades use the
 *   associated account, but a token can sit in any account of the wallet's.
 *   Only accounts that can be used count (initialized, not frozen), as for
 *   a trade (app/lib/trade/chain.ts). Which mints are Bench's tokens is the
 *   market's list to say (positions.ts); every mint is kept here.
 * - **The deposits** are the wallet's tickets: the program keeps each
 *   depositor's amount in a ticket account (app/lib/trusted-sale/ticket.ts).
 *   They are found in one request by what never changes in a ticket, its
 *   kind and its depositor, and then each is read again directly: only what
 *   the account itself says counts, as on the server
 *   (app/lib/server/launch-chain.ts: readAccountsOfKind), because a node's
 *   index of a program's accounts can trail the accounts themselves.
 * - **A deposit's token number** isn't in its ticket, which names the mint.
 *   The program's token state of the sale holds both, and is found the same
 *   way by its mint; a number never changes, so each is looked up once per
 *   page. One that can't be found leaves the number out, nothing else.
 * - **Tokens that wait** (the second review's H-04, 2026-11-27): a ticket
 *   whose seal says its payout's tokens wait in the payout vault
 *   (app/lib/chain/ticket-seal.ts) is no deposit any more. What the page
 *   can see of why they wait is read from the wallet's associated token
 *   account of the mint: not there, held by another wallet (read directly:
 *   the wallet's own accounts don't list it), or there with a delegate or a
 *   close authority. One without either is clear: the settle job's claim
 *   pays the tokens into it.
 * - **The permissions others hold** on the wallet's accounts, of any mint:
 *   a delegate (Revoke takes it back) or a close authority (only its
 *   holder can), as the Token program keeps them
 *   (app/lib/chain/token-account.ts). The pages pick the accounts of Bench's
 *   tokens and the associated wrapped-SOL account.
 *
 * The reader is a parameter, so tests pass their own. No server-only code.
 */
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  createSolanaRpc,
  getBase58Decoder,
  getBase64Encoder,
  type Address,
  type Base58EncodedBytes,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  getTicketDecoder,
  getTicketSize,
  getTokenStateDecoder,
  getTokenStateSize,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import {
  decodeTokenAccount,
  standingOf,
  TOKEN_ACCOUNT_INITIALIZED,
} from "../chain/token-account";
import { refundWaits, tokensWaitingIn } from "../chain/ticket-seal";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";

/** An account as the reader gives it: where it lives and what it holds. */
export type FoundAccount = { address: Address; data: Uint8Array };

/** A kind of the program's accounts: its size and its discriminator. */
export type AccountKind = {
  size: number;
  discriminator: ReadonlyUint8Array;
};

/** What the portfolio asks the browser's RPC; tests replace it. */
export type PortfolioReader = {
  /** The SOL in `wallet`, in lamports, at "confirmed": 0 where nothing lives. */
  balance(wallet: Address): Promise<bigint>;
  /** Every account of the Token program that `owner` owns, at "confirmed". */
  tokenAccounts(owner: Address): Promise<FoundAccount[]>;
  /**
   * The accounts of one kind that `program` owns and that hold `naming.address`
   * at `naming.offset`, each as the account itself says now: found by one
   * `getProgramAccounts` call that asks for their addresses alone, then read
   * again directly (`getMultipleAccounts`, at "confirmed"). Only an account
   * that is still the program's, of that size and with that discriminator,
   * is given.
   */
  accountsOfKind(
    program: Address,
    kind: AccountKind,
    naming: { offset: number; address: Address }
  ): Promise<FoundAccount[]>;
  /**
   * Several accounts as they are now, at "confirmed", in `addresses`'
   * order: the program that owns each and what it holds, null where
   * nothing lives.
   */
  accounts(
    addresses: readonly Address[]
  ): Promise<({ owner: Address; data: Uint8Array } | null)[]>;
};

/** How long the browser's RPC gets for one read. */
export const PORTFOLIO_READ_TIMEOUT_MS = 15_000;

/** A read stopped because the site went quiet: no request was sent after it. */
export class PortfolioReadStopped extends Error {
  constructor() {
    super("The site went quiet: what is held wasn't read on");
    this.name = "PortfolioReadStopped";
  }
}

/** The most addresses `getMultipleAccounts` takes at once. */
const ACCOUNTS_PER_READ = 100;

/**
 * The reader for the browser's RPC URL (the public one of the trade
 * config). Every read gets `readTimeoutMs` and is given up after it.
 *
 * **Before every request it asks `paused()`,** and sends nothing once that
 * is true (`PortfolioReadStopped` instead): the site's quiet switch
 * (app/lib/quiet.ts) is on from the press of Pull until the pull has
 * ended, and the site must then start no request at all
 * (docs/creator-withdrawal-model.md, Pull without warning 2 and 3). A read
 * of what is held is several requests one after the other (the tickets'
 * search, their read, a sale's number): one that was under way at the
 * press stops before its next request.
 */
export function createPortfolioReader(
  rpcUrl: string,
  readTimeoutMs: number = PORTFOLIO_READ_TIMEOUT_MS,
  paused: () => boolean = () => false
): PortfolioReader {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  const inTime = () => {
    if (paused()) throw new PortfolioReadStopped();
    return { abortSignal: AbortSignal.timeout(readTimeoutMs) };
  };
  const bytes = (data: readonly [string, string]) =>
    new Uint8Array(base64.encode(data[0]));

  return {
    async balance(wallet) {
      const { value } = await rpc
        .getBalance(wallet, { commitment: "confirmed" })
        .send(inTime());
      return BigInt(value);
    },
    async tokenAccounts(owner) {
      const { value } = await rpc
        .getTokenAccountsByOwner(
          owner,
          { programId: TOKEN_PROGRAM_ADDRESS },
          { encoding: "base64", commitment: "confirmed" }
        )
        .send(inTime());
      return value
        .filter(({ account }) => account.owner === TOKEN_PROGRAM_ADDRESS)
        .map(({ pubkey, account }) => ({
          address: pubkey,
          data: bytes(account.data),
        }));
    },
    async accountsOfKind(program, kind, naming) {
      const found = await rpc
        .getProgramAccounts(program, {
          encoding: "base64",
          commitment: "confirmed",
          // The addresses are all this call is for.
          dataSlice: { offset: 0, length: 0 },
          filters: [
            { dataSize: BigInt(kind.size) },
            {
              memcmp: {
                offset: 0n,
                bytes: getBase58Decoder().decode(
                  kind.discriminator
                ) as Base58EncodedBytes,
                encoding: "base58",
              },
            },
            // An address is the base58 of its 32 bytes.
            {
              memcmp: {
                offset: BigInt(naming.offset),
                bytes: naming.address as string as Base58EncodedBytes,
                encoding: "base58",
              },
            },
          ],
        })
        .send(inTime());
      const candidates = found.map(({ pubkey }) => pubkey);
      const accounts: FoundAccount[] = [];
      for (let at = 0; at < candidates.length; at += ACCOUNTS_PER_READ) {
        const addresses = candidates.slice(at, at + ACCOUNTS_PER_READ);
        const { value } = await rpc
          .getMultipleAccounts(addresses, {
            encoding: "base64",
            commitment: "confirmed",
          })
          .send(inTime());
        value.forEach((account, index) => {
          if (!account || account.owner !== program) return;
          const data = bytes(account.data);
          if (
            data.length !== kind.size ||
            !kind.discriminator.every((byte, i) => data[i] === byte)
          )
            return;
          accounts.push({ address: addresses[index], data });
        });
      }
      return accounts;
    },
    async accounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await rpc
        .getMultipleAccounts([...addresses], {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send(inTime());
      if (value.length !== addresses.length)
        throw new Error("The accounts read don't match the ones asked for");
      return value.map((account) =>
        account ? { owner: account.owner, data: bytes(account.data) } : null
      );
    },
  };
}

/** Where a ticket names its depositor: after the discriminator (8). */
export const TICKET_DEPOSITOR_OFFSET = 8;
/** Where a token state names its mint: after the discriminator (8) and the owner (32). */
export const TOKEN_STATE_MINT_OFFSET = 40;

const TICKET: AccountKind = {
  size: getTicketSize(),
  discriminator: TICKET_DISCRIMINATOR,
};
const TOKEN_STATE: AccountKind = {
  size: getTokenStateSize(),
  discriminator: TOKEN_STATE_DISCRIMINATOR,
};

/**
 * A token account of `wallet`'s, or null if `data` isn't one that can be
 * used: a token account (app/lib/chain/token-account.ts), owned by the
 * wallet, initialized and not frozen.
 */
function tokenAccountOf(data: Uint8Array, wallet: Address) {
  const read = decodeTokenAccount(data);
  return read &&
    read.owner === wallet &&
    read.state === TOKEN_ACCOUNT_INITIALIZED
    ? read
    : null;
}

/** What a wallet holds in one mint. */
export type HeldToken = {
  /** The wallet's usable token accounts of the mint, the empty ones too. */
  accounts: readonly Address[];
  /** What they hold together, in base units. */
  amount: bigint;
};

/** A deposit in a trusted sale. */
export type HeldDeposit = {
  /** Lamports deposited and not taken back. */
  lamports: bigint;
  /** The sale's token number; null where it couldn't be found. */
  number: number | null;
};

/**
 * Why a sale's tokens wait for the wallet, as the page sees it now: the
 * wallet isn't the System Program's any more (the program pays no tokens
 * to such a wallet, and its claim refuses it: nothing the member can do
 * here changes that); else its associated token account of the mint:
 * there is none; someone else may move tokens out of it (a delegate) or
 * close it (a close authority); another wallet holds it; or it is clear,
 * and the settle job's claim pays the tokens into it.
 */
export type WaitingReason =
  | "wallet_not_system"
  | "no_account"
  | "delegate"
  | "close_authority"
  | "handed_away"
  | "clear";

/** A trusted sale's tokens that wait for the wallet, from its ticket. */
export type HeldWaiting = {
  /** The tokens, in base units, in the sale's payout vault. */
  tokens: bigint;
  /** A refund that waits in the ticket beside them, in lamports; 0 for none. */
  refund: bigint;
  /** The sale's token number; null where it couldn't be found. */
  number: number | null;
  /** The sale's token state, which a claim names (app/lib/trade/revoke.ts: receiveTokens); null where it couldn't be found. */
  tokenState: Address | null;
  /** Why they wait (above). */
  reason: WaitingReason;
};

/** A permission someone else holds on one of the wallet's token accounts. */
export type HeldPermission = {
  account: Address;
  mint: Address;
  /** Who may move tokens out of it; null for nobody. */
  delegate: Address | null;
  /** Who may close it; null for nobody. */
  closeAuthority: Address | null;
};

/** What a member holds, read from the chain a moment ago. */
export type Holdings = {
  /** The wallet's SOL, in lamports. */
  lamports: bigint;
  /** By mint: every mint the wallet has a usable token account of. */
  tokens: ReadonlyMap<Address, HeldToken>;
  /** By mint: the wallet's deposits in trusted sales, each above 0. */
  deposits: ReadonlyMap<Address, HeldDeposit>;
  /** By mint: a sale's tokens that wait for the wallet. */
  waiting: ReadonlyMap<Address, HeldWaiting>;
  /** Every usable token account of the wallet's, of any mint, with a delegate or a close authority. */
  permissions: readonly HeldPermission[];
};

/** Token numbers and token states by program and mint, found once per page: neither ever changes. */
const numbers = new Map<string, Sale>();

/** A sale as the program keeps it: its token number, and its token state's address. */
type Sale = { number: number; tokenState: Address };

/**
 * The token number of `mint`'s sale and the address of its token state,
 * from the program's token state that names the mint; null if there isn't
 * exactly one.
 */
async function saleOf(
  reader: PortfolioReader,
  programId: Address,
  mint: Address
): Promise<Sale | null> {
  const key = `${programId}:${mint}`;
  const known = numbers.get(key);
  if (known !== undefined) return known;
  const states = await reader.accountsOfKind(programId, TOKEN_STATE, {
    offset: TOKEN_STATE_MINT_OFFSET,
    address: mint,
  });
  const decoder = getTokenStateDecoder();
  const found = states.flatMap(({ address, data }) => {
    try {
      const state = decoder.decode(data);
      return state.mint === mint
        ? [{ number: state.number, tokenState: address }]
        : [];
    } catch {
      return [];
    }
  });
  if (found.length !== 1) return null;
  numbers.set(key, found[0]);
  return found[0];
}

/** Forgets the numbers found so far: for tests. */
export function forgetSaleNumbers(): void {
  numbers.clear();
}

/**
 * What `wallet` holds (see above). Rejects if the wallet's SOL, its token
 * accounts or its tickets couldn't be read; a deposit whose number couldn't
 * be found is given without one.
 */
export async function loadHoldings(
  reader: PortfolioReader,
  input: {
    wallet: Address;
    /** Bench's program: its tickets and token states. */
    programId: Address;
  }
): Promise<Holdings> {
  const { wallet, programId } = input;
  const [lamports, tokenAccounts, tickets] = await Promise.all([
    reader.balance(wallet),
    reader.tokenAccounts(wallet),
    reader.accountsOfKind(programId, TICKET, {
      offset: TICKET_DEPOSITOR_OFFSET,
      address: wallet,
    }),
  ]);

  const tokens = new Map<Address, { accounts: Address[]; amount: bigint }>();
  const permissions: HeldPermission[] = [];
  /** The wallet's usable token accounts, by address. */
  const own = new Map<
    Address,
    NonNullable<ReturnType<typeof tokenAccountOf>>
  >();
  for (const { address, data } of tokenAccounts) {
    const held = tokenAccountOf(data, wallet);
    if (!held) continue;
    own.set(address, held);
    const entry = tokens.get(held.mint) ?? { accounts: [], amount: 0n };
    entry.accounts.push(address);
    entry.amount += held.amount;
    tokens.set(held.mint, entry);
    if (held.delegate !== null || held.closeAuthority !== null)
      permissions.push({
        account: address,
        mint: held.mint,
        delegate: held.delegate,
        closeAuthority: held.closeAuthority,
      });
  }

  const decoder = getTicketDecoder();
  const deposited = new Map<Address, bigint>();
  const parked = new Map<Address, { tokens: bigint; refund: bigint }>();
  for (const { data } of tickets) {
    let ticket;
    try {
      ticket = decoder.decode(data);
    } catch {
      continue;
    }
    // A ticket names one depositor and one mint: the program's seeds hold it so.
    if (ticket.depositor !== wallet) continue;
    const seal = Uint8Array.from(ticket.seal);
    // Tokens that wait for the wallet (ticket-seal.ts), with the refund that
    // waits beside them, if any: no deposit any more.
    const waits = tokensWaitingIn(seal);
    if (waits !== null) {
      parked.set(ticket.mint, { tokens: waits, refund: ticket.amount });
      continue;
    }
    if (ticket.amount === 0n) continue;
    // A refund that waits in its ticket for the wallet (its seal all 0xFF,
    // step 15) is no deposit any more: the portfolio's outcome line of the
    // token shows it (sale-outcome.ts).
    if (refundWaits(seal)) continue;
    deposited.set(
      ticket.mint,
      (deposited.get(ticket.mint) ?? 0n) + ticket.amount
    );
  }
  /** The sale's number and token state, or null; the site going quiet stops the whole read. */
  const saleOfMint = (mint: Address) =>
    saleOf(reader, programId, mint).catch((error: unknown) => {
      if (error instanceof PortfolioReadStopped) throw error;
      return null;
    });
  // In the order the tickets were read, whichever number is found first.
  const deposits = new Map<Address, HeldDeposit>(
    await Promise.all(
      [...deposited].map(
        async ([mint, lamports]) =>
          [
            mint,
            { lamports, number: (await saleOfMint(mint))?.number ?? null },
          ] as const
      )
    )
  );
  const reasons = await waitingReasons(reader, wallet, [...parked.keys()], own);
  const waiting = new Map<Address, HeldWaiting>(
    await Promise.all(
      [...parked].map(async ([mint, { tokens: waits, refund }]) => {
        const sale = await saleOfMint(mint);
        return [
          mint,
          {
            tokens: waits,
            refund,
            number: sale?.number ?? null,
            tokenState: sale?.tokenState ?? null,
            reason: reasons.get(mint) ?? "no_account",
          },
        ] as const;
      })
    )
  );

  return { lamports, tokens, deposits, waiting, permissions };
}

/**
 * Why each mint's tokens wait for `wallet` (`WaitingReason`): the wallet
 * itself first, read directly, then its associated token account of the
 * mint, from the wallet's own accounts where it is one of them, else read
 * directly, all in one request. A delegate counts before a close
 * authority: Revoke can take it back.
 */
async function waitingReasons(
  reader: PortfolioReader,
  wallet: Address,
  mints: readonly Address[],
  own: ReadonlyMap<Address, NonNullable<ReturnType<typeof tokenAccountOf>>>
): Promise<Map<Address, WaitingReason>> {
  const reasons = new Map<Address, WaitingReason>();
  if (mints.length === 0) return reasons;
  const unread: { mint: Address; address: Address }[] = [];
  for (const mint of mints) {
    const [address] = await findAssociatedTokenPda({
      owner: wallet,
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const held = own.get(address);
    if (held && held.mint === mint)
      reasons.set(
        mint,
        held.delegate !== null
          ? "delegate"
          : held.closeAuthority !== null
            ? "close_authority"
            : "clear"
      );
    else unread.push({ mint, address });
  }
  const [walletAccount, ...read] = await reader.accounts([
    wallet,
    ...unread.map(({ address }) => address),
  ]);
  unread.forEach(({ mint }, at) => {
    const standing = standingOf(read[at] ?? null, {
      mint,
      wallet,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    reasons.set(mint, standing.handedAway ? "handed_away" : "no_account");
  });
  // A wallet that isn't the System Program's any more: the program pays it
  // no tokens, whatever its accounts are (anchor's handle_payout), and its
  // claim refuses it too.
  if (walletAccount && walletAccount.owner !== SYSTEM_PROGRAM_ADDRESS)
    for (const mint of mints) reasons.set(mint, "wallet_not_system");
  return reasons;
}

/** The System Program: a plain wallet's program. */
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111" as Address;
