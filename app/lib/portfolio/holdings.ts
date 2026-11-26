/**
 * What a member holds, read by their own browser from the chain through the
 * browser's RPC, never through Bench (docs/docs-index.md, step 9: a member's
 * own figures are read by their own browser; Bench's server works nothing
 * out from a member's wallet):
 *
 *   loadHoldings(reader, …)  → the wallet's SOL, its Bench tokens by mint
 *                              (every token account of each), and its
 *                              deposits in trusted sales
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
 *
 * The reader is a parameter, so tests pass their own. No server-only code.
 */
import {
  createSolanaRpc,
  getAddressDecoder,
  getBase58Decoder,
  getBase64Encoder,
  getU64Decoder,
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
  };
}

/** An SPL token account: its size, and where its mint, owner, amount and state sit. */
const TOKEN_ACCOUNT_SIZE = 165;
const TOKEN_ACCOUNT_OWNER_OFFSET = 32;
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;
const TOKEN_ACCOUNT_STATE_OFFSET = 108;
const TOKEN_ACCOUNT_INITIALIZED = 1;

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
 * The mint and amount of a token account of `wallet`'s, or null if `data`
 * isn't one that can be used: a token account's size, owned by the wallet,
 * initialized and not frozen.
 */
function tokenAccountOf(
  data: Uint8Array,
  wallet: Address
): { mint: Address; amount: bigint } | null {
  if (data.length !== TOKEN_ACCOUNT_SIZE) return null;
  const key = getAddressDecoder();
  if (
    key.decode(data, TOKEN_ACCOUNT_OWNER_OFFSET) !== wallet ||
    data[TOKEN_ACCOUNT_STATE_OFFSET] !== TOKEN_ACCOUNT_INITIALIZED
  )
    return null;
  return {
    mint: key.decode(data, 0),
    amount: getU64Decoder().decode(data, TOKEN_ACCOUNT_AMOUNT_OFFSET),
  };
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

/** What a member holds, read from the chain a moment ago. */
export type Holdings = {
  /** The wallet's SOL, in lamports. */
  lamports: bigint;
  /** By mint: every mint the wallet has a usable token account of. */
  tokens: ReadonlyMap<Address, HeldToken>;
  /** By mint: the wallet's deposits in trusted sales, each above 0. */
  deposits: ReadonlyMap<Address, HeldDeposit>;
};

/** Token numbers by program and mint, found once per page: a number never changes. */
const numbers = new Map<string, number>();

/**
 * The token number of `mint`'s sale, from the program's token state that
 * names the mint; null if there isn't exactly one.
 */
async function saleNumber(
  reader: PortfolioReader,
  programId: Address,
  mint: Address
): Promise<number | null> {
  const key = `${programId}:${mint}`;
  const known = numbers.get(key);
  if (known !== undefined) return known;
  const states = await reader.accountsOfKind(programId, TOKEN_STATE, {
    offset: TOKEN_STATE_MINT_OFFSET,
    address: mint,
  });
  const decoder = getTokenStateDecoder();
  const found = states.flatMap(({ data }) => {
    try {
      const state = decoder.decode(data);
      return state.mint === mint ? [state.number] : [];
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
  for (const { address, data } of tokenAccounts) {
    const held = tokenAccountOf(data, wallet);
    if (!held) continue;
    const entry = tokens.get(held.mint) ?? { accounts: [], amount: 0n };
    entry.accounts.push(address);
    entry.amount += held.amount;
    tokens.set(held.mint, entry);
  }

  const decoder = getTicketDecoder();
  const deposited = new Map<Address, bigint>();
  for (const { data } of tickets) {
    let ticket;
    try {
      ticket = decoder.decode(data);
    } catch {
      continue;
    }
    // A ticket names one depositor and one mint: the program's seeds hold it so.
    if (ticket.depositor !== wallet || ticket.amount === 0n) continue;
    // A refund that waits in its ticket for the wallet (its seal all 0xFF,
    // step 15) is no deposit any more: the portfolio's outcome line of the
    // token shows it (sale-outcome.ts).
    if (Uint8Array.from(ticket.seal).every((byte) => byte === 0xff)) continue;
    deposited.set(
      ticket.mint,
      (deposited.get(ticket.mint) ?? 0n) + ticket.amount
    );
  }
  // In the order the tickets were read, whichever number is found first.
  const deposits = new Map<Address, HeldDeposit>(
    await Promise.all(
      [...deposited].map(
        async ([mint, lamports]) =>
          [
            mint,
            {
              lamports,
              number: await saleNumber(reader, programId, mint).catch(
                (error: unknown) => {
                  // The site went quiet: the whole read stops.
                  if (error instanceof PortfolioReadStopped) throw error;
                  return null;
                }
              ),
            },
          ] as const
      )
    )
  );

  return { lamports, tokens, deposits };
}
