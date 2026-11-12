import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase, type TokenState } from "../../generated/bench";
import { asOneReader, sharedPacedSender } from "./chain-history";
import { serverEnv } from "./env";
import { ownerHoldersDependencies } from "./market-runtime";
import type { MyTokenHoldersDependencies, OwnToken } from "./my-token-handlers";
import { isNetworkMember } from "./network";
import { createRateLimiter } from "./rate-limit";
import { readTokenState } from "./launch-chain";
import { createSaleRpc } from "./sale-book";
import {
  createPayoutRpc,
  createSalePayouts,
  type SalePayouts,
} from "./sale-payouts";
import { getSessionUser } from "./session";
import { memberWallet } from "./wallets";

/**
 * `GET /api/my-token/holders`'s dependencies for this server: the member
 * from their session and their own wallet from their row (wallets.ts), their
 * token's state from the chain, the holders from the server's one holders
 * book (market-runtime.ts), and the depositors from the payouts
 * (sale-payouts.ts).
 *
 * - **What the route reads of the chain itself** (the member's token state
 *   and the payouts) goes through the server's one line for its RPC, as one
 *   reader of its own (chain-history.ts: `asOneReader` over
 *   `sharedPacedSender`), like every other read a visitor sets off.
 * - **A live token's state is kept** by wallet, for good: once a token is
 *   live it stays live, and what the route takes from its state (the mint,
 *   the number, the tickets its sale had) never changes again. A page asks
 *   every 15 seconds, so this saves a request each time. A state that isn't
 *   live yet is read again whenever it is asked for: the page only asks
 *   once its own read of the chain says live. 1,000 wallets are kept, the
 *   one asked for least recently going first. In memory, and never
 *   logged: the member's wallet is in the key.
 * - **A limit per member.**
 */

/** The owner's token as their token state has it, as far as the holders route needs it. */
export type OwnTokenState = Pick<
  TokenState,
  "mint" | "number" | "phase" | "depositors"
>;

/**
 * The owner's holders: 60 requests per member per minute, per server
 * instance. The page asks every 15 seconds, so this only stops a loop.
 */
export const MY_TOKEN_HOLDERS_LIMIT = { limit: 60, windowMs: 60_000 };

export const allowMyTokenHolders = createRateLimiter(
  MY_TOKEN_HOLDERS_LIMIT.limit,
  MY_TOKEN_HOLDERS_LIMIT.windowMs
);

/** How many wallets' live tokens are kept. */
export const OWN_TOKENS_KEPT = 1_000;

/**
 * A wallet's own token from its token state, with a live one kept for good
 * (see above); tests pass their own reading of the state.
 */
export function createOwnTokens(deps: {
  /** `owner`'s token state as it is now; null if that wallet has none. May reject. */
  tokenState(owner: Address): Promise<OwnTokenState | null>;
}): (wallet: Address) => Promise<OwnToken | null> {
  const live = new Map<Address, OwnToken>();
  return async (wallet) => {
    const kept = live.get(wallet);
    if (kept) {
      live.delete(wallet);
      live.set(wallet, kept);
      return kept;
    }
    const state = await deps.tokenState(wallet);
    if (!state) return null;
    // Written out field by field: nothing else of the state goes further.
    const token: OwnToken = {
      mint: state.mint,
      number: state.number,
      live: state.phase === SalePhase.Live,
      depositors: state.depositors,
    };
    if (token.live) {
      live.set(wallet, token);
      if (live.size > OWN_TOKENS_KEPT) {
        const [oldest] = live.keys();
        live.delete(oldest);
      }
    }
    return token;
  };
}

/** This server's reading of members' tokens and their payouts: made on first use. */
let reading:
  | {
      ownToken: (wallet: Address) => Promise<OwnToken | null>;
      payouts: SalePayouts;
    }
  | undefined;

function serverReading() {
  if (!reading) {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    const send = asOneReader(sharedPacedSender(rpcUrl));
    const sale = createSaleRpc(rpcUrl, send);
    reading = {
      ownToken: createOwnTokens({
        tokenState: async (owner) => {
          // One account, through the same line as the rest of this reading.
          const state = await readTokenState(
            {
              getAccount: async (at) => (await sale.accounts([at]))[0] ?? null,
            },
            owner
          );
          return (
            state && {
              mint: state.mint,
              number: state.number,
              phase: state.phase,
              depositors: state.depositors,
            }
          );
        },
      }),
      payouts: createSalePayouts({ rpc: createPayoutRpc(rpcUrl, send) }),
    };
  }
  return reading;
}

/** The route's dependencies for this server (see above). */
export function myTokenHoldersDependencies(): MyTokenHoldersDependencies {
  const market = ownerHoldersDependencies();
  return {
    member: async () => {
      const user = await getSessionUser();
      // Of the member's row only these two go any further.
      return user && { id: user.id, xUserId: user.xUserId };
    },
    isNetworkMember: (member) => isNetworkMember(member),
    allow: allowMyTokenHolders,
    memberWallet: (memberId) => memberWallet(memberId),
    ownToken: (wallet) => serverReading().ownToken(wallet),
    holders: market.holders,
    depositors: (token) => serverReading().payouts.depositors(token),
    partyNumbers: market.partyNumbers,
  };
}
