import "server-only";
import type { Address } from "@solana/kit";
import type { MyHolder, MyHolders } from "../my-token/holders";
import type { HoldersRead } from "./holders-book";
import type { SaleDepositors } from "./sale-payouts";

/**
 * GET /api/my-token/holders (the route file passes the real dependencies;
 * tests pass their own): the holders of the signed-in member's own live
 * token, for their profile's My Token (docs/docs-index.md, step 9, part 7).
 *
 * - **The member's own token only,** found from their own wallet on the
 *   chain: the token state the program keeps for that wallet
 *   (`["token_state", wallet]`), the wallet from their own row. The request
 *   names nothing.
 * - **Who asks:** the signed-in member (`signed_out`), in the network
 *   (`not_in_network`: only network members have a token), within their
 *   limit (`rate_limited`). A GET changes nothing, so any origin may ask:
 *   a browser sends none with its own page's GET.
 * - **A token whose sale still runs** (open, closed and launching, lapsed)
 *   answers 404 `not_live`: the page shows the sale's participants then,
 *   from the public participants route. No wallet, or no token: 404
 *   `no_token`.
 * - **The holders** are the server's holders book's (holders-book.ts), as a
 *   token's route counts them: wallets and their amounts, without the
 *   pool's and Bench's own accounts of the token. `{ readAt, total,
 *   holders }`: the largest first, 100 at the most, `total` how many in all,
 *   `readAt` when they were read, in Unix seconds. While they can't be
 *   read: 503 `unavailable`. A token that launched within the last minute
 *   isn't in the server's list of live tokens yet (it is read once a
 *   minute): 503 `not_listed`, which the page shows as loading, not as a
 *   failure.
 * - **A holder is a token number or a wallet, never a name.** A wallet that
 *   owns a Bench token, by the chain and by Bench's own record of whose
 *   wallet it is, is given as that token's number, without the wallet
 *   (trader-numbers.ts); any other as the wallet. Who is behind a number is
 *   for the lists of people to say (docs/docs-index.md, step 9: the two
 *   rules for every page). The amount is the token's base units, as a
 *   decimal string.
 * - **`via`: how the holder came by the token.** `"trusted_sale"` where the
 *   trusted sale's payout paid them (sale-payouts.ts), whatever else they
 *   did: a holder who also bought is one of these. `"market"` for everyone
 *   else, once the payouts are settled: every payout is known, so a holder
 *   outside them came by their tokens another way, bought on the market or
 *   sent by someone. `null` where that can't be told yet: while the payouts
 *   are under way, can't be read, or aren't known whole.
 * - Every answer is `private, no-store`.
 *
 * Errors answer `{ error: { code, message } }`. Nothing about a request is
 * logged; what fails is, as one fixed line, never with a member, a wallet,
 * a token or an error's text.
 */

/** A member's token as its state on the chain says now. */
export type OwnToken = {
  mint: Address;
  number: number;
  /** The sale is over and the token is traded: its phase is live. */
  live: boolean;
  /** How many tickets its trusted sale had at its close (the token state's `depositors`). */
  depositors: number;
};

export type MyTokenHoldersDependencies = {
  /** The signed-in member; null if nobody is signed in. */
  member(): Promise<{ id: string; xUserId: string } | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Whether this member may ask once more now (their rate limit). Asking counts. */
  allow(memberId: string): boolean;
  /** The member's own wallet (wallets.ts); null if they have none. */
  memberWallet(memberId: string): Promise<Address | null>;
  /** The token `wallet` owns, as its token state says; null if it owns none. Rejects if that can't be read. */
  ownToken(wallet: Address): Promise<OwnToken | null>;
  /** A live token's holders (holders-book.ts); `"not_listed"` while the server's list of live tokens doesn't have it yet; null while there are none to serve. */
  holders(mint: Address): Promise<HoldersRead | "not_listed" | null>;
  /** The trusted sale's depositors as its payouts tell them (sale-payouts.ts). */
  depositors(token: {
    mint: Address;
    depositors: number;
  }): Promise<SaleDepositors>;
  /** By wallet: the number of the Bench token it owns, where that is confirmed (trader-numbers.ts). */
  partyNumbers(
    wallets: readonly Address[]
  ): Promise<ReadonlyMap<string, number>>;
};

/** The most holders an answer lists: the largest. */
export const MY_HOLDERS_LISTED = 100;

type MyHoldersErrorCode =
  | "signed_out"
  | "not_in_network"
  | "rate_limited"
  | "no_token"
  | "not_live"
  | "not_listed"
  | "unavailable";

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: MyHoldersErrorCode,
  message: string
) {
  return Response.json(
    { error: { code, message } },
    { status, headers: PRIVATE }
  );
}

const noToken = () => errorResponse(404, "no_token", "You have no token yet");
const unavailable = () =>
  errorResponse(503, "unavailable", "Your holders can't be read right now");

/** A count as a party's number is: a whole number from 0. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Nobody is said to be a depositor, and nothing of anyone else. */
const UNTOLD: SaleDepositors = { wallets: new Set(), settled: false };

/** GET /api/my-token/holders (see above). */
export async function handleMyTokenHolders(
  deps: MyTokenHoldersDependencies
): Promise<Response> {
  try {
    const member = await deps.member();
    if (!member || !member.id)
      return errorResponse(401, "signed_out", "Sign in first");
    if (!(await deps.isNetworkMember({ xUserId: member.xUserId })))
      return errorResponse(
        403,
        "not_in_network",
        "Only network members have a token: you need an invitation first"
      );
    if (!deps.allow(member.id))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again in a minute."
      );

    const wallet = await deps.memberWallet(member.id);
    if (!wallet) return noToken();
    const token = await deps.ownToken(wallet);
    if (!token) return noToken();
    if (!token.live)
      return errorResponse(
        404,
        "not_live",
        "Your token isn't live yet: its Trusted Sale has participants, not holders"
      );

    const [read, sale] = await Promise.all([
      deps.holders(token.mint),
      Promise.resolve()
        .then(() =>
          deps.depositors({ mint: token.mint, depositors: token.depositors })
        )
        .catch(() => UNTOLD),
    ]);
    if (read === "not_listed")
      return errorResponse(
        503,
        "not_listed",
        "Your token has just launched: its holders show within a minute"
      );
    if (!read) return unavailable();

    const listed = read.holders.slice(0, MY_HOLDERS_LISTED);
    const numbers = await Promise.resolve()
      .then(() => deps.partyNumbers(listed.map((holder) => holder.wallet)))
      .catch(() => null);
    const holders: MyHolder[] = listed.map(({ wallet: holder, amount }) => {
      const tt = numbers instanceof Map ? numbers.get(holder) : undefined;
      return {
        // The number in the wallet's place, never beside it.
        party: isCount(tt) ? { tt } : { wallet: holder },
        amount: amount.toString(),
        via: sale.wallets.has(holder)
          ? "trusted_sale"
          : sale.settled
            ? "market"
            : null,
      };
    });
    const body: MyHolders = { readAt: read.readAt, total: read.count, holders };
    return Response.json(body, { headers: PRIVATE });
  } catch {
    // The kind of failure only: an error's text can name the RPC URL or a member.
    console.error("[my-token] holders failed");
    return unavailable();
  }
}
