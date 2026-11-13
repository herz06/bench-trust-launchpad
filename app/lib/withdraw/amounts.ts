import {
  address,
  isAddress,
  isOffCurveAddress,
  type Address,
} from "@solana/kit";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "../launch-addresses";
import { commaInAmount, LAMPORTS_PER_SOL } from "../trade/amounts";
import type { TradeChainAccount } from "../trade/chain";

/**
 * What the withdraw dialog works out from what a member types, before
 * anything is built or signed: the amount, the most that can leave the
 * wallet, and why a withdrawal can't go. One function says why, so the
 * button and the note beside it can't disagree, and the same check runs once
 * more on the chain's newest state right before the transfer is built
 * (client.ts). What it lets through is still simulated before the member
 * signs, and the chain has the last word.
 *
 * A withdrawal sends SOL from the member's Bench wallet to an outside
 * address: one System Program transfer, paid for by the member
 * (docs/creator-withdrawal-model.md, Who pays transaction fees and rent). It
 * needs no confirmation besides the press: on Bench only pulling liquidity
 * does (docs/README__Bench.md, Header).
 *
 * Pure: nothing here reads the chain.
 */

/** An amount of SOL as it may be typed: digits, with a point and at most nine decimals. */
const SOL_AMOUNT = /^(?:[0-9]+(?:\.[0-9]{0,9})?|\.[0-9]{1,9})$/;

/**
 * What was typed as an amount of SOL, in lamports, exactly: worked out on
 * the digits, never through a float, which can't hold every amount. Null if
 * it isn't one: no digit, anything but digits and one point ("1,5", "-1",
 * "1e3"), or more than nine decimals, which would be less than a lamport.
 * Spaces around it don't count.
 */
export function parseSolAmount(text: string): bigint | null {
  const typed = text.trim();
  if (!SOL_AMOUNT.test(typed)) return null;
  const [whole, fraction = ""] = typed.split(".");
  return (
    BigInt(whole || "0") * LAMPORTS_PER_SOL + BigInt(fraction.padEnd(9, "0"))
  );
}

/** The address typed to send to, or null if it isn't a Solana address. Spaces around it don't count. */
export function parseDestination(text: string): Address | null {
  const typed = text.trim();
  return isAddress(typed) ? typed : null;
}

/**
 * A withdrawal's network fee, in lamports: one signature, the member's, at
 * 5,000 lamports, and no priority fee. A withdrawal is sent as a trade is
 * (trade/send.ts: sendTrade), which sets only the two resource limits of its
 * version 1 message, the compute units and the loaded account data that its
 * simulation measured. It never sets `priorityFeeLamports`, and a version 1
 * message without it pays no priority fee. The same 5,000 lamports as a
 * trade's (trade/instructions.ts: TRADE_FEE_LAMPORTS).
 */
export const WITHDRAWAL_FEE_LAMPORTS = 5_000n;

/**
 * The most that can leave a wallet holding `balance` lamports: everything
 * but the fee for sending it, which comes out of the same wallet. 0 if that
 * leaves nothing. A withdrawal of all of it leaves the wallet at 0, which
 * Solana allows; whether the wallet can pay a fee at all is
 * `withdrawalRefusal`'s to say.
 */
export function maxWithdrawal(balance: bigint): bigint {
  return balance > WITHDRAWAL_FEE_LAMPORTS
    ? balance - WITHDRAWAL_FEE_LAMPORTS
    : 0n;
}

/** The System Program: the owner of every wallet. */
const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");

/** The token programs: an account they own is a token account or a token's mint. */
const TOKEN_PROGRAMS = new Set<Address>([
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
]);

/**
 * The loaders: the owners of every program on Solana, of their programs'
 * data and of their buffers. Only a loader marks an account executable, so
 * an account one of them owns is a program or a part of one, never a
 * wallet. The reader doesn't say whether an account is executable
 * (trade/chain.ts); its owner says that and more.
 */
const LOADERS = new Set<Address>([
  // The System Program and Solana's other built-in programs.
  address("NativeLoader1111111111111111111111111111111"),
  address("BPFLoader1111111111111111111111111111111111"),
  address("BPFLoader2111111111111111111111111111111111"),
  address("BPFLoaderUpgradeab1e11111111111111111111111"),
  address("LoaderV411111111111111111111111111111111111"),
]);

export type WithdrawalRefusalCode =
  | "empty_wallet"
  | "too_little_to_send"
  | "no_address"
  | "not_an_address"
  | "own_wallet"
  | "token_account"
  | "program"
  | "not_a_wallet"
  | "no_key"
  | "no_amount"
  | "not_an_amount"
  | "more_than_the_most"
  | "leaves_too_little"
  | "new_wallet_too_small";

export type WithdrawalRefusal = {
  code: WithdrawalRefusalCode;
  message: string;
};

export type WithdrawalAttempt = {
  /** The member's wallet: it sends, and pays the fee. */
  wallet: Address;
  /** The SOL in it, in lamports. */
  walletLamports: bigint;
  /** What was typed as the address to send to. */
  destination: string;
  /**
   * The account at that address as the chain has it, read for that very
   * address (client.ts: loadWithdrawalState): null where nothing lives
   * there, undefined while it hasn't been read. Without it only what holds
   * for any address is checked; withdrawSol always reads it.
   */
  destinationAccount:
    Pick<TradeChainAccount, "owner" | "lamports"> | null | undefined;
  /**
   * The amount: what was typed into the field, in SOL (parseSolAmount), or
   * its lamports, as withdrawSol checks them again.
   */
  amount: string | bigint;
  /**
   * What a wallet must hold to exist: the cluster's rent-exempt minimum for
   * an account without data (hooks/use-trade.ts: `rents.wallet`).
   */
  walletMinimum: bigint;
  /** How the dialog writes an amount of SOL: dollars first. */
  money(lamports: bigint): string;
};

/**
 * The first reason not to send `attempt`, or null if there is none. The
 * wallet is looked at first, then the address, then what lives there, then
 * the amount.
 *
 * - **A wallet holds its rent-exempt minimum, or nothing.** Solana refuses a
 *   transaction that leaves an account with less than its minimum and more
 *   than nothing. So a withdrawal takes everything, or leaves the minimum;
 *   and an address nothing lives at becomes a wallet with what it is sent,
 *   so it is sent the minimum at least. (An account that exists holds its
 *   minimum already, as every one made since that rule does, and more SOL
 *   never takes it below.)
 * - **The fee is taken before anything runs,** and only from a wallet that
 *   keeps its minimum after it: a wallet with less than the minimum and the
 *   fee can send nothing at all, not even everything it holds. (A wallet
 *   below its minimum from before that rule could; no member's wallet is
 *   that old.)
 * - **Only to a wallet, or to an address nothing lives at yet:** to an
 *   account the System Program owns, as it owns every wallet. The chain takes
 *   SOL sent to a token account, a token's mint or a program, and none of it
 *   arrives in a wallet; those are said by name. (To the System Program a
 *   transfer can't even be built, which sendTrade could only call
 *   unchecked.) Every other account a program owns is refused too, a stake
 *   account included: only the program that owns an account can move SOL
 *   out of it, and a program keeps its own books, so SOL sent to one of its
 *   accounts rarely reaches anyone. An account of the System Program's that
 *   holds data, a nonce account, is let through: its authority can take
 *   the SOL out again. So is one at an address no key can sign for that
 *   the System Program owns (a multisig's vault): its program moves it. But
 *   an address nothing lives at yet must be one a key can sign for (on the
 *   curve): one that isn't is a program's derived address, such as a token
 *   account not made yet, and SOL sent there wouldn't reach a wallet.
 * - **At most everything but the fee,** which comes out of the same wallet.
 */
export function withdrawalRefusal(
  attempt: WithdrawalAttempt
): WithdrawalRefusal | null {
  const { walletLamports: have, walletMinimum, money } = attempt;
  if (have === 0n)
    return {
      code: "empty_wallet",
      message: "There's no SOL in your wallet to withdraw.",
    };
  if (have < walletMinimum + WITHDRAWAL_FEE_LAMPORTS)
    return {
      code: "too_little_to_send",
      message: `Your wallet holds too little to send anything: Solana takes a network fee only from a wallet that holds at least ${money(walletMinimum + WITHDRAWAL_FEE_LAMPORTS)}.`,
    };

  if (attempt.destination.trim() === "")
    return { code: "no_address", message: "Enter the address to send to." };
  const destination = parseDestination(attempt.destination);
  if (!destination)
    return {
      code: "not_an_address",
      message:
        "This isn't a Solana address. Withdrawals are SOL on Solana only.",
    };
  if (destination === attempt.wallet)
    return {
      code: "own_wallet",
      message:
        "That's your own Bench wallet. Enter the address you want to send to.",
    };
  const account = attempt.destinationAccount;
  if (account && TOKEN_PROGRAMS.has(account.owner))
    return {
      code: "token_account",
      message:
        "This address is a token's account, not a wallet: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
    };
  if (account && LOADERS.has(account.owner))
    return {
      code: "program",
      message:
        "This address belongs to a program, not a wallet: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
    };
  if (account && account.owner !== SYSTEM_PROGRAM_ADDRESS)
    return {
      code: "not_a_wallet",
      message:
        "This address is an account of a program, not a wallet: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
    };
  // Nothing lives there, and no key can sign for it: a program's derived
  // address, such as a token account not made yet. Only that program could
  // ever move SOL from there.
  if (account === null && isOffCurveAddress(destination))
    return {
      code: "no_key",
      message:
        "No key can sign for this address, so it isn't a wallet's: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
    };

  const { amount } = attempt;
  const lamports = typeof amount === "bigint" ? amount : parseSolAmount(amount);
  if (lamports === null && typeof amount === "string" && amount.trim() !== "")
    return {
      code: "not_an_amount",
      message:
        commaInAmount(amount, "sol") ??
        "Write the amount in SOL with digits and a point, like 0.25, and at most nine digits after the point.",
    };
  if (lamports === null || lamports <= 0n)
    return { code: "no_amount", message: "Enter an amount." };
  const most = maxWithdrawal(have);
  if (lamports > most)
    return {
      code: "more_than_the_most",
      message: `You can withdraw ${money(most)} at the most: the network fee comes out of your wallet too.`,
    };
  const left = most - lamports;
  if (left > 0n && left < walletMinimum) {
    // The most that leaves the minimum behind: not below 0, since the
    // wallet holds at least the minimum and the fee (above).
    const keeping = most - walletMinimum;
    return {
      code: "leaves_too_little",
      message:
        keeping > 0n
          ? `Withdraw everything, or at most ${money(keeping)}, which leaves ${money(walletMinimum)}: a wallet on Solana holds at least that, or nothing.`
          : `Withdraw everything: a wallet on Solana holds at least ${money(walletMinimum)}, or nothing, and yours would hold less.`,
    };
  }
  const isNew = account === null || account?.lamports === 0n;
  if (isNew && lamports < walletMinimum)
    return {
      code: "new_wallet_too_small",
      message: `This address has no SOL yet, and a new wallet on Solana needs at least ${money(walletMinimum)}: send at least that.`,
    };
  return null;
}
