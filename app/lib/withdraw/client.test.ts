import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  decompileTransactionMessage,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import type { TradeChainAccount, TradeChainReader } from "../trade/chain";
import {
  TRADE_FOLLOW_MS,
  TRADE_POLL_MS,
  TradeSendError,
  type TradeNetwork,
  type TradeStage,
} from "../trade/send";
import { maxWithdrawal, withdrawalRefusal } from "./amounts";
import {
  loadWithdrawalState,
  withdrawSol,
  WithdrawRefusedError,
  type WithdrawRequest,
} from "./client";
import { withdrawalErrorMessage } from "./errors";

const SOL = 1_000_000_000n;
const FEE = 5_000n;
const MIN = 650_240n;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const UPGRADEABLE_LOADER =
  "BPFLoaderUpgradeab1e11111111111111111111111" as Address;
/** A program that owns pools. */
const POOL_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const DESTINATION = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as Blockhash;
const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;

/** An account holding `lamports`: a wallet unless said otherwise. */
const holding = (
  lamports: bigint,
  owner: Address = SYSTEM_PROGRAM
): TradeChainAccount => ({ owner, lamports, data: new Uint8Array(0) });

/** `transaction` with the wallet's signature on it. */
function signedBy(transaction: Uint8Array) {
  const decoded = getTransactionDecoder().decode(transaction);
  return new Uint8Array(
    getTransactionEncoder().encode({
      ...decoded,
      signatures: {
        ...decoded.signatures,
        [WALLET]: getBase58Encoder().encode(SIGNATURE) as SignatureBytes,
      },
    })
  );
}

/**
 * The chain and the network for one withdrawal: a wallet with 1 SOL, and a
 * destination that is a wallet with 2, and a transaction that is confirmed
 * at the first look. A test changes the accounts and reads what was asked.
 * Time is the test's own: what the withdrawal waits for passes at once.
 */
function world(more: Record<string, TradeChainAccount | null> = {}) {
  const accounts: Record<string, TradeChainAccount | null> = {
    [WALLET]: holding(SOL),
    [DESTINATION]: holding(2n * SOL),
    ...more,
  };
  const asked: string[] = [];
  const reads: Address[][] = [];
  const signed: Uint8Array[] = [];
  const stages: TradeStage[] = [];
  let simulation: unknown = null;
  let seen: { confirmed: boolean; err: unknown } | null = {
    confirmed: true,
    err: null,
  };
  let time = 0;
  const slept: number[] = [];
  const reader: TradeChainReader = {
    async accounts(addresses) {
      asked.push("read");
      reads.push([...addresses]);
      return addresses.map((address) => accounts[address] ?? null);
    },
    async latestBlockhash() {
      throw new Error("the network gives the blockhash");
    },
    async minimumBalance() {
      throw new Error("the page gives the minimum");
    },
  };
  const network: TradeNetwork = {
    async latestBlockhash() {
      asked.push("blockhash");
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n };
    },
    withLimits: (async (message: unknown) => {
      asked.push("simulate");
      if (simulation) throw simulation;
      return message;
    }) as TradeNetwork["withLimits"],
    async send() {
      asked.push("send");
    },
    async status() {
      return { slot: 5_000n, status: seen };
    },
    async head() {
      return { slot: 5_000n, blockHeight: 1_000n };
    },
    async simulateSigned() {
      return { err: null };
    },
  };
  const withdraw = (request: Partial<WithdrawRequest> = {}) =>
    withdrawSol(
      {
        reader,
        network,
        sign: async (wallet, transaction) => {
          expect(wallet).toBe(WALLET);
          asked.push("sign");
          signed.push(transaction);
          return signedBy(transaction);
        },
        onStage: (stage) => stages.push(stage),
        sleep: async (ms) => {
          slept.push(ms);
          time += ms;
          // A turn of the event loop, so that a test's own timeout can end
          // a wait that the test's clock doesn't.
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
        now: () => time,
      },
      {
        wallet: WALLET,
        destination: DESTINATION,
        lamports: SOL / 2n,
        walletMinimum: MIN,
        money: (lamports) => `${lamports} lamports`,
        ...request,
      }
    );
  /** The one transaction the wallet was asked to sign, taken apart. */
  const sent = () => {
    expect(signed).toHaveLength(1);
    const compiled = getCompiledTransactionMessageDecoder().decode(
      getTransactionDecoder().decode(signed[0]).messageBytes
    );
    const message = decompileTransactionMessage(compiled);
    const built: readonly Instruction[] = message.instructions;
    return {
      version: compiled.version,
      payer: message.feePayer.address,
      instructions: built.map((instruction) => ({
        program: instruction.programAddress,
        accounts: (instruction.accounts ?? []).map((account) => ({
          address: account.address,
          role: account.role,
        })),
        data: Uint8Array.from(instruction.data ?? []),
      })),
    };
  };
  /** The lamports of the one transfer the wallet signed. */
  const transferred = () => {
    const [transfer] = sent().instructions;
    return new DataView(transfer.data.buffer).getBigUint64(4, true);
  };
  return {
    accounts,
    withdraw,
    sent,
    transferred,
    asked,
    reads,
    stages,
    slept,
    failWith: (error: unknown) => (simulation = error),
    /** The transaction is sent, and never seen by the node asked after it. */
    neverSeen: () => (seen = null),
  };
}

/** What `promise` rejected with; null if it resolved. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (thrown: unknown) => thrown
  );

describe("a withdrawal from the press of the button to its confirmation", () => {
  test("the chain is read once, then one transfer is simulated, signed by the member's wallet and sent", async () => {
    const w = world();
    expect(await w.withdraw()).toBe(SIGNATURE);
    expect(w.asked).toEqual(["read", "blockhash", "simulate", "sign", "send"]);
    // The wallet and the destination, in one request.
    expect(w.reads).toEqual([[WALLET, DESTINATION]]);
    expect(w.stages).toEqual([
      "simulating",
      "signing",
      "sending",
      "confirming",
    ]);

    // A version 1 transaction, paid by the wallet, with one instruction:
    // the System Program's transfer (2) of exactly the amount, from the
    // wallet, which signs, to the destination.
    const { version, payer, instructions } = w.sent();
    expect(version).toBe(1);
    expect(payer).toBe(WALLET);
    expect(instructions).toEqual([
      {
        program: SYSTEM_PROGRAM,
        accounts: [
          { address: WALLET, role: AccountRole.WRITABLE_SIGNER },
          { address: DESTINATION, role: AccountRole.WRITABLE },
        ],
        // Instruction 2, then 500,000,000 as a little-endian u64.
        data: Uint8Array.from([2, 0, 0, 0, 0, 101, 205, 29, 0, 0, 0, 0]),
      },
    ]);
  });

  test("exactly the lamports the member saw reach the transfer: to the last one, and everything but the fee", async () => {
    for (const lamports of [123_456_789n, MIN, SOL - FEE - MIN]) {
      const w = world();
      await w.withdraw({ lamports });
      expect(w.transferred()).toBe(lamports);
    }
    // Everything: the wallet pays the fee from the rest, and ends at 0.
    const all = world({ [WALLET]: holding(1_234_567_891n) });
    await all.withdraw({ lamports: maxWithdrawal(1_234_567_891n) });
    expect(all.transferred()).toBe(1_234_567_891n - FEE);
    // To an address nothing lives at, the minimum is enough.
    const fresh = world({ [DESTINATION]: null });
    await fresh.withdraw({ lamports: MIN });
    expect(fresh.transferred()).toBe(MIN);
  });

  test("what the screen allowed and the chain's newest state refuses is neither simulated nor signed", async () => {
    const screen = {
      wallet: WALLET,
      walletLamports: SOL,
      destination: DESTINATION,
      destinationAccount: holding(2n * SOL),
      amount: SOL / 2n,
      walletMinimum: MIN,
      money: (lamports: bigint) => `${lamports} lamports`,
    };
    expect(withdrawalRefusal(screen)).toBeNull();
    const refused = async (
      chain: Record<string, TradeChainAccount | null>,
      request: Partial<WithdrawRequest> = {}
    ) => {
      const w = world(chain);
      const error = await rejection(w.withdraw(request));
      expect(error).toBeInstanceOf(WithdrawRefusedError);
      expect(w.asked).toEqual(["read"]);
      return (error as WithdrawRefusedError).refusal.code;
    };
    // The SOL isn't there any more, or not all of it.
    expect(await refused({ [WALLET]: null })).toBe("empty_wallet");
    expect(await refused({ [WALLET]: holding(MIN + FEE - 1n) })).toBe(
      "too_little_to_send"
    );
    expect(await refused({ [WALLET]: holding(SOL / 2n + FEE - 1n) })).toBe(
      "more_than_the_most"
    );
    expect(await refused({ [WALLET]: holding(SOL / 2n + FEE + 1n) })).toBe(
      "leaves_too_little"
    );
    // With what is left exactly the minimum, or nothing, it goes.
    const enough = world({ [WALLET]: holding(SOL / 2n + FEE + MIN) });
    expect(await enough.withdraw()).toBe(SIGNATURE);
    // The destination is no wallet any more, or nothing lives there now.
    expect(
      await refused({
        [DESTINATION]: holding(2_039_280n, TOKEN_PROGRAM_ADDRESS),
      })
    ).toBe("token_account");
    expect(
      await refused({ [DESTINATION]: holding(1n, UPGRADEABLE_LOADER) })
    ).toBe("program");
    expect(
      await refused({ [DESTINATION]: holding(8_630_400n, POOL_PROGRAM) })
    ).toBe("not_a_wallet");
    expect(await refused({ [DESTINATION]: null }, { lamports: MIN - 1n })).toBe(
      "new_wallet_too_small"
    );
    // The request itself: the member's own wallet, no amount.
    expect(await refused({}, { destination: WALLET })).toBe("own_wallet");
    expect(await refused({}, { lamports: 0n })).toBe("no_amount");
    // An account of the System Program's that holds data, a nonce
    // account, takes a withdrawal: its authority can take the SOL out.
    const nonce = world({
      [DESTINATION]: { ...holding(1_056_640n), data: new Uint8Array(80) },
    });
    expect(await nonce.withdraw()).toBe(SIGNATURE);
    expect(nonce.transferred()).toBe(SOL / 2n);
  });

  test("the words of a refusal are the page's, with its own way of writing money", async () => {
    const w = world({ [WALLET]: holding(SOL / 4n) });
    const error = await rejection(
      w.withdraw({ money: (lamports) => `$${lamports / 1_000_000n}` })
    );
    expect(withdrawalErrorMessage(error)).toBe(
      "You can withdraw $249 at the most: the network fee comes out of your wallet too. Nothing was signed, and nothing was paid."
    );
  });

  test("a withdrawal the chain refuses in the simulation isn't signed", async () => {
    const w = world();
    // The System Program's "not enough": the balance went down after the read.
    w.failWith({ InstructionError: [0, { Custom: 1 }] });
    const error = await rejection(w.withdraw());
    expect(error).toBeInstanceOf(TradeSendError);
    expect((error as TradeSendError).failure).toBe("refused");
    expect((error as TradeSendError).programError).toBe(1);
    expect(w.asked).toEqual(["read", "blockhash", "simulate"]);
    expect(withdrawalErrorMessage(error)).toBe(
      "Your wallet doesn't hold enough for this withdrawal any more. Nothing was signed, and nothing was paid."
    );
  });

  test("a withdrawal sent and never seen is followed as long as a trade, on the page's own clock, and then said to be unknown: it may still land", async () => {
    const w = world();
    w.neverSeen();
    const error = await rejection(w.withdraw());
    expect(error).toBeInstanceOf(TradeSendError);
    expect((error as TradeSendError).failure).toBe("unknown");
    expect((error as TradeSendError).signature).toBe(SIGNATURE);
    expect(w.slept).toEqual(
      Array(TRADE_FOLLOW_MS / TRADE_POLL_MS).fill(TRADE_POLL_MS)
    );
    expect(withdrawalErrorMessage(error)).toBe(
      "The withdrawal was sent, but it couldn't be followed from here. Look at your balance before you try again: it may still land."
    );
  });

  test("a chain that can't be read: nothing is built", async () => {
    const asked: string[] = [];
    const failing: TradeChainReader = {
      accounts: async () => {
        asked.push("read");
        throw new Error("fetch failed");
      },
      latestBlockhash: async () => {
        throw new Error("not asked for here");
      },
      minimumBalance: async () => {
        throw new Error("not asked for here");
      },
    };
    const error = await rejection(
      withdrawSol(
        {
          reader: failing,
          network: {} as TradeNetwork,
          sign: async () => {
            throw new Error("never asked");
          },
        },
        {
          wallet: WALLET,
          destination: DESTINATION,
          lamports: SOL / 2n,
          walletMinimum: MIN,
          money: () => "",
        }
      )
    );
    expect((error as Error).message).toBe("fetch failed");
    expect(asked).toEqual(["read"]);
    expect(withdrawalErrorMessage(error)).toBe(
      "The withdrawal couldn't be made. Nothing was sent."
    );
  });
});

describe("loadWithdrawalState", () => {
  test("the wallet's SOL and the destination's account, from one request", async () => {
    const w = world();
    const reader: TradeChainReader = {
      accounts: async (addresses) =>
        addresses.map((address) => w.accounts[address] ?? null),
      latestBlockhash: async () => {
        throw new Error("not asked for here");
      },
      minimumBalance: async () => {
        throw new Error("not asked for here");
      },
    };
    expect(
      await loadWithdrawalState(reader, {
        wallet: WALLET,
        destination: DESTINATION,
      })
    ).toEqual({
      walletLamports: SOL,
      destinationAccount: holding(2n * SOL),
    });
    // A wallet nothing lives at holds nothing; an address nothing lives at
    // has no account.
    w.accounts[WALLET] = null;
    w.accounts[DESTINATION] = null;
    expect(
      await loadWithdrawalState(reader, {
        wallet: WALLET,
        destination: DESTINATION,
      })
    ).toEqual({ walletLamports: 0n, destinationAccount: null });
  });

  test("an answer that doesn't match the question is no state", async () => {
    const reader: TradeChainReader = {
      accounts: async () => [holding(SOL)],
      latestBlockhash: async () => {
        throw new Error("not asked for here");
      },
      minimumBalance: async () => {
        throw new Error("not asked for here");
      },
    };
    await expect(
      loadWithdrawalState(reader, { wallet: WALLET, destination: DESTINATION })
    ).rejects.toThrow("The accounts read don't match the ones asked for");
  });
});
