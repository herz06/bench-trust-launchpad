import { describe, expect, test } from "bun:test";
import { getProgramDerivedAddress, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "../launch-addresses";
import type { TradeChainAccount } from "../trade/chain";
import { TRADE_FEE_LAMPORTS } from "../trade/instructions";
import {
  maxWithdrawal,
  parseDestination,
  parseSolAmount,
  WITHDRAWAL_FEE_LAMPORTS,
  withdrawalRefusal,
  type WithdrawalAttempt,
} from "./amounts";

const SOL = 1_000_000_000n;
const FEE = 5_000n;
/** A wallet's rent-exempt minimum on devnet and a surfnet today: 128 bytes at 5,080 lamports. */
const MIN = 650_240n;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const STAKE_PROGRAM = "Stake11111111111111111111111111111111111111" as Address;
/** A program that owns pools. */
const POOL_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG" as Address;
/** The owner of the sysvars, the Rent sysvar's among them. */
const SYSVAR = "Sysvar1111111111111111111111111111111111111" as Address;
const LOADERS = [
  "NativeLoader1111111111111111111111111111111",
  "BPFLoader1111111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "BPFLoaderUpgradeab1e11111111111111111111111",
  "LoaderV411111111111111111111111111111111111",
] as Address[];

/** An account at the destination: a wallet holding `lamports` unless said otherwise. */
const at = (lamports: bigint, owner: Address = SYSTEM_PROGRAM) => ({
  owner,
  lamports,
});

/**
 * A withdrawal of 0.5 SOL from a wallet holding 1 SOL to another wallet
 * that holds 2: one that goes. A test changes what it is about.
 */
const attempt = (more: Partial<WithdrawalAttempt> = {}): WithdrawalAttempt => ({
  wallet: WALLET,
  walletLamports: SOL,
  destination: OTHER,
  destinationAccount: at(2n * SOL),
  amount: "0.5",
  walletMinimum: MIN,
  money: (lamports) => `${lamports} lamports`,
  ...more,
});
const refusal = (more: Partial<WithdrawalAttempt> = {}) =>
  withdrawalRefusal(attempt(more));
const code = (more: Partial<WithdrawalAttempt> = {}) =>
  refusal(more)?.code ?? null;

describe("parseSolAmount", () => {
  test("an amount of SOL, exactly, to the lamport", () => {
    expect(parseSolAmount("1")).toBe(SOL);
    expect(parseSolAmount("0.5")).toBe(500_000_000n);
    expect(parseSolAmount(".5")).toBe(500_000_000n);
    expect(parseSolAmount("1.")).toBe(SOL);
    expect(parseSolAmount("0.000000001")).toBe(1n);
    expect(parseSolAmount("2.25")).toBe(2_250_000_000n);
    expect(parseSolAmount("  2.25 \n")).toBe(2_250_000_000n);
    expect(parseSolAmount("007")).toBe(7n * SOL);
    expect(parseSolAmount("0")).toBe(0n);
    expect(parseSolAmount("0.000")).toBe(0n);
    // Amounts a float doesn't hold: a tenth, and whole SOL beyond 2^53.
    expect(parseSolAmount("0.1")).toBe(100_000_000n);
    expect(parseSolAmount("0.3")).toBe(300_000_000n);
    expect(parseSolAmount("9007199254740993")).toBe(
      9_007_199_254_740_993n * SOL
    );
    expect(parseSolAmount("123456789.123456789")).toBe(
      123_456_789_123_456_789n
    );
    // The most a wallet can hold.
    expect(parseSolAmount("18446744073.709551615")).toBe((1n << 64n) - 1n);
  });

  test("anything else is no amount: no digit, other signs, or less than a lamport", () => {
    for (const text of [
      "",
      "   ",
      ".",
      "1.0000000001",
      "0.0000000001",
      "1,5",
      "1,000",
      "-1",
      "+1",
      "1e3",
      "0x10",
      "1.2.3",
      "１",
      "1 000",
      "Infinity",
      "NaN",
      "$1",
      "1 SOL",
    ])
      expect(parseSolAmount(text)).toBeNull();
  });
});

describe("parseDestination", () => {
  test("a Solana address, without the spaces around it; null for anything else", () => {
    expect(parseDestination(OTHER)).toBe(OTHER);
    expect(parseDestination(` ${OTHER}\n`)).toBe(OTHER);
    expect(parseDestination("")).toBeNull();
    expect(
      parseDestination("0x52908400098527886E0F7030069857D2E4169EE7")
    ).toBeNull();
    expect(
      parseDestination(`${OTHER.slice(0, 10)} ${OTHER.slice(11)}`)
    ).toBeNull();
  });
});

describe("the fee and the most a wallet can send", () => {
  test("one signature at 5,000 lamports, as a trade's: both go out through sendTrade, which sets no priority fee", () => {
    expect(WITHDRAWAL_FEE_LAMPORTS).toBe(FEE);
    expect(WITHDRAWAL_FEE_LAMPORTS).toBe(TRADE_FEE_LAMPORTS);
  });

  test("everything but the fee; nothing where the fee is all there is", () => {
    expect(maxWithdrawal(SOL)).toBe(SOL - FEE);
    expect(maxWithdrawal(FEE + 1n)).toBe(1n);
    expect(maxWithdrawal(FEE)).toBe(0n);
    expect(maxWithdrawal(FEE - 1n)).toBe(0n);
    expect(maxWithdrawal(0n)).toBe(0n);
  });
});

describe("withdrawalRefusal", () => {
  test("a withdrawal that can go: none", () => {
    expect(refusal()).toBeNull();
    // The amount as typed or as lamports: the same.
    expect(refusal({ amount: 500_000_000n })).toBeNull();
  });

  test("a wallet with nothing in it, or too little to pay a fee from: nothing can be sent, not even everything", () => {
    expect(refusal({ walletLamports: 0n })).toEqual({
      code: "empty_wallet",
      message: "There's no SOL in your wallet to withdraw.",
    });
    // The fee is taken first, and only from a wallet that keeps its minimum
    // after it: one lamport short of both, and everything can't go.
    const short = refusal({
      walletLamports: MIN + FEE - 1n,
      amount: maxWithdrawal(MIN + FEE - 1n),
    });
    expect(short).toEqual({
      code: "too_little_to_send",
      message: `Your wallet holds too little to send anything: Solana takes a network fee only from a wallet that holds at least ${MIN + FEE} lamports.`,
    });
    expect(code({ walletLamports: 1n, amount: 1n })).toBe("too_little_to_send");
    // With that lamport, everything goes: the wallet ends at 0.
    expect(
      code({ walletLamports: MIN + FEE, amount: maxWithdrawal(MIN + FEE) })
    ).toBeNull();
  });

  test("an address that isn't one, or the member's own wallet", () => {
    for (const destination of ["", "   \t"])
      expect(refusal({ destination })).toEqual({
        code: "no_address",
        message: "Enter the address to send to.",
      });
    for (const destination of [
      "abc",
      // An Ethereum address.
      "0x52908400098527886E0F7030069857D2E4169EE7",
      // Base58, but 31 bytes.
      "1111111111111111111111111111111",
      // A "0", which base58 doesn't have.
      `0${OTHER.slice(1)}`,
      // One character too many.
      `${OTHER}1`,
      `${OTHER.slice(0, 10)} ${OTHER.slice(10)}`,
    ])
      expect(refusal({ destination })).toEqual({
        code: "not_an_address",
        message:
          "This isn't a Solana address. Withdrawals are SOL on Solana only.",
      });
    // Spaces around a pasted address don't count.
    expect(refusal({ destination: `  ${OTHER}\n` })).toBeNull();
    for (const destination of [WALLET, ` ${WALLET} `])
      expect(refusal({ destination })).toEqual({
        code: "own_wallet",
        message:
          "That's your own Bench wallet. Enter the address you want to send to.",
      });
  });

  test("an address that isn't a wallet's: a token's account, a program, any other account a program owns", () => {
    for (const owner of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS])
      expect(refusal({ destinationAccount: at(2_039_280n, owner) })).toEqual({
        code: "token_account",
        message:
          "This address is a token's account, not a wallet: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
      });
    for (const owner of LOADERS)
      expect(refusal({ destinationAccount: at(1n, owner) })).toEqual({
        code: "program",
        message:
          "This address belongs to a program, not a wallet: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
      });
    // Any other account a program owns: a pool program's, an account of
    // Bench's program, a stake account, a sysvar.
    for (const owner of [
      POOL_PROGRAM,
      BENCH_PROGRAM_ADDRESS,
      STAKE_PROGRAM,
      SYSVAR,
    ])
      expect(refusal({ destinationAccount: at(2n * SOL, owner) })).toEqual({
        code: "not_a_wallet",
        message:
          "This address is an account of a program, not a wallet: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
      });
    // A wallet, and an account of the System Program's that holds data: a
    // nonce account, whose authority can take the SOL out again.
    expect(refusal({ destinationAccount: at(2n * SOL) })).toBeNull();
    const nonce: TradeChainAccount = {
      owner: SYSTEM_PROGRAM,
      lamports: 1_056_640n,
      data: new Uint8Array(80),
    };
    expect(refusal({ destinationAccount: nonce })).toBeNull();
    // Not read yet: only what holds for any address is checked.
    expect(refusal({ destinationAccount: undefined })).toBeNull();
  });

  test("no amount, or text that isn't one", () => {
    for (const amount of ["", "  ", "0", "0.000", 0n, -1n])
      expect(refusal({ amount })).toEqual({
        code: "no_amount",
        message: "Enter an amount.",
      });
    for (const amount of ["abc", "1.0000000001", "-0.5"])
      expect(refusal({ amount })).toEqual({
        code: "not_an_amount",
        message:
          "Write the amount in SOL with digits and a point, like 0.25, and at most nine digits after the point.",
      });
    // A comma, with the reason (step 10).
    for (const amount of ["1,5", "1,000.5"])
      expect(refusal({ amount })).toEqual({
        code: "not_an_amount",
        message:
          "Type the amount without commas, with a dot before the decimals, like 0.25.",
      });
  });

  test("at most everything but the fee", () => {
    const most = SOL - FEE;
    expect(refusal({ amount: most })).toBeNull();
    expect(refusal({ amount: "0.999995" })).toBeNull();
    for (const amount of [most + 1n, "0.999995001", SOL, "5"])
      expect(refusal({ amount })).toEqual({
        code: "more_than_the_most",
        message: `You can withdraw ${most} lamports at the most: the network fee comes out of your wallet too.`,
      });
  });

  test("everything, or leave the wallet's minimum: nothing in between", () => {
    const most = SOL - FEE;
    // What stays behind: the minimum, or nothing.
    expect(code({ amount: most - MIN })).toBeNull();
    expect(code({ amount: most })).toBeNull();
    // A lamport less than the minimum, and a lamport.
    for (const amount of [most - MIN + 1n, most - 1n])
      expect(refusal({ amount })).toEqual({
        code: "leaves_too_little",
        message: `Withdraw everything, or at most ${most - MIN} lamports, which leaves ${MIN} lamports: a wallet on Solana holds at least that, or nothing.`,
      });
    // A wallet holding just the minimum and the fee can only send everything.
    expect(refusal({ walletLamports: MIN + FEE, amount: MIN - 1n })).toEqual({
      code: "leaves_too_little",
      message: `Withdraw everything: a wallet on Solana holds at least ${MIN} lamports, or nothing, and yours would hold less.`,
    });
    expect(code({ walletLamports: MIN + FEE, amount: MIN })).toBeNull();
    expect(code({ walletLamports: MIN + FEE, amount: 1n })).toBe(
      "leaves_too_little"
    );
  });

  test("an address nothing lives at is sent the minimum at least: it becomes a wallet with it", () => {
    expect(refusal({ destinationAccount: null, amount: MIN - 1n })).toEqual({
      code: "new_wallet_too_small",
      message: `This address has no SOL yet, and a new wallet on Solana needs at least ${MIN} lamports: send at least that.`,
    });
    expect(code({ destinationAccount: null, amount: MIN })).toBeNull();
    expect(code({ destinationAccount: null, amount: "0.00065024" })).toBeNull();
    expect(code({ destinationAccount: null, amount: "0.000650239" })).toBe(
      "new_wallet_too_small"
    );
    // An account with no lamports is nothing on Solana.
    expect(code({ destinationAccount: at(0n), amount: MIN - 1n })).toBe(
      "new_wallet_too_small"
    );
    // A wallet that exists takes any amount.
    expect(code({ destinationAccount: at(MIN), amount: 1n })).toBeNull();
    // Not read yet: said once it is, and by withdrawSol in any case.
    expect(code({ destinationAccount: undefined, amount: 1n })).toBeNull();
  });

  test("the first reason is said: the wallet, then the address, then what lives there, then the amount", () => {
    expect(code({ walletLamports: 0n, destination: "abc", amount: "x" })).toBe(
      "empty_wallet"
    );
    expect(
      code({
        walletLamports: MIN,
        destinationAccount: at(1n, TOKEN_PROGRAM_ADDRESS),
      })
    ).toBe("too_little_to_send");
    expect(code({ destination: "", amount: "" })).toBe("no_address");
    expect(code({ destination: "abc", amount: "1,5" })).toBe("not_an_address");
    expect(code({ destination: WALLET, amount: 0n })).toBe("own_wallet");
    expect(
      code({
        destinationAccount: at(1n, TOKEN_PROGRAM_ADDRESS),
        amount: "",
      })
    ).toBe("token_account");
    expect(
      code({ destinationAccount: at(1n, LOADERS[3]), amount: 5n * SOL })
    ).toBe("program");
    // Any other program's account: after the wallet and the address, before
    // the amount.
    expect(
      code({ walletLamports: 0n, destinationAccount: at(1n, POOL_PROGRAM) })
    ).toBe("empty_wallet");
    expect(
      code({ destination: WALLET, destinationAccount: at(1n, POOL_PROGRAM) })
    ).toBe("own_wallet");
    expect(code({ destinationAccount: at(1n, POOL_PROGRAM), amount: "" })).toBe(
      "not_a_wallet"
    );
    expect(
      code({ destinationAccount: at(1n, POOL_PROGRAM), amount: 5n * SOL })
    ).toBe("not_a_wallet");
    expect(code({ destinationAccount: null, amount: "1,5" })).toBe(
      "not_an_amount"
    );
    expect(code({ destinationAccount: null, amount: 5n * SOL })).toBe(
      "more_than_the_most"
    );
    // Too little for a new wallet, and too much to leave the minimum: what
    // the wallet keeps is said first.
    expect(
      code({
        walletLamports: 2n * MIN + FEE - 2n,
        destinationAccount: null,
        amount: MIN - 1n,
      })
    ).toBe("leaves_too_little");
  });
});

describe("an address no key can sign for", () => {
  test("nothing lives there and no key can sign for it (a token account not made yet): refused before the amount; the same address held by the System Program (a multisig's vault) is sent to", async () => {
    const [derived] = await getProgramDerivedAddress({
      programAddress: TOKEN_PROGRAM_ADDRESS,
      seeds: ["a token account not made yet"],
    });
    expect(refusal({ destination: derived, destinationAccount: null })).toEqual(
      {
        code: "no_key",
        message:
          "No key can sign for this address, so it isn't a wallet's: SOL sent to it wouldn't reach a wallet. Enter a wallet's address.",
      }
    );
    // Before the amount: what is wrong with the address is said first.
    expect(
      refusal({ destination: derived, destinationAccount: null, amount: "x" })
        ?.code
    ).toBe("no_key");
    // Lived at, by the System Program: a vault its program moves SOL from.
    expect(
      refusal({ destination: derived, destinationAccount: at(2n * SOL) })
    ).toBeNull();
    // Not read yet: only what holds for any address is checked.
    expect(
      refusal({ destination: derived, destinationAccount: undefined })
    ).toBeNull();
    // A key's address nothing lives at: a new wallet, sent to.
    expect(
      refusal({ destination: OTHER, destinationAccount: null })
    ).toBeNull();
  });
});
