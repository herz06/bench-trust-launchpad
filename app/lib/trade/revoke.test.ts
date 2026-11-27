/**
 * revoke.ts: Revoke and Open account, each one transaction the member's
 * wallet signs and pays for, made the way a trade is (send.ts), against the
 * Token and Associated Token programs' instructions written out by hand
 * (the second review's H-04). No network:
 *   bun test --conditions=react-server app/lib/trade/revoke.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  fillTransactionMessageProvisoryResourceLimits,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionSize,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
} from "@solana/kit";
import {
  accountFixErrorMessage,
  openAccountInstruction,
  openTokenAccount,
  REVOKE_MOST_ACCOUNTS,
  revokeDelegates,
  revokeInstructions,
} from "./revoke";
import { TradeSendError, type TradeFailure, type TradeNetwork } from "./send";

const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a";
const MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ACCOUNTS = [
  "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B",
  "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR",
].map((one) => address(one));
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as Blockhash;
const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;

const owner = createNoopSigner(address(WALLET));
/** The most one Revoke takes, as one version 1 transaction with its limits set, in bytes. */
const REVOKE_MOST_BYTES = 958;

const ROLES: Record<AccountRole, string> = {
  [AccountRole.READONLY]: "reads",
  [AccountRole.WRITABLE]: "writes",
  [AccountRole.READONLY_SIGNER]: "signs",
  [AccountRole.WRITABLE_SIGNER]: "signs, writes",
};
const plain = (instruction: Instruction) => ({
  program: instruction.programAddress as string,
  accounts: (instruction.accounts ?? []).map((account) => [
    account.address as string,
    ROLES[account.role],
  ]),
  data: Array.from(instruction.data ?? []),
});

/** A network that takes and confirms whatever it is sent, and the wallet that signs it. */
function world() {
  const asked: string[] = [];
  const signed: Uint8Array[] = [];
  const network: TradeNetwork = {
    async latestBlockhash() {
      asked.push("blockhash");
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n };
    },
    withLimits: (async (message: unknown) => {
      asked.push("simulate");
      return message;
    }) as TradeNetwork["withLimits"],
    async send() {
      asked.push("send");
    },
    async status() {
      return { slot: 5_000n, status: { confirmed: true, err: null } };
    },
    async head() {
      return { slot: 5_000n, blockHeight: 1_000n };
    },
    async simulateSigned() {
      return { err: null };
    },
  };
  const deps = {
    network,
    async sign(_wallet: Address, transaction: Uint8Array) {
      asked.push("sign");
      signed.push(transaction);
      const decoded = getTransactionDecoder().decode(transaction);
      return new Uint8Array(
        getTransactionEncoder().encode({
          ...decoded,
          signatures: {
            ...decoded.signatures,
            [address(WALLET)]: getBase58Encoder().encode(
              SIGNATURE
            ) as SignatureBytes,
          },
        })
      );
    },
  };
  const sent = () => {
    expect(signed).toHaveLength(1);
    const message = decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(
        getTransactionDecoder().decode(signed[0]).messageBytes
      )
    );
    return {
      payer: message.feePayer.address,
      instructions: message.instructions,
    };
  };
  return { deps, asked, sent };
}

describe("Revoke", () => {
  test("the Token program's Revoke (instruction 5) of each account, in order, signed by its holder", () => {
    expect(revokeInstructions(owner, ACCOUNTS).map(plain)).toEqual(
      ACCOUNTS.map((account) => ({
        program: TOKEN_PROGRAM,
        accounts: [
          [account, "writes"],
          [WALLET, "signs"],
        ],
        data: [5],
      }))
    );
  });

  test("none, more than one transaction takes, or an account twice: not built", () => {
    expect(() => revokeInstructions(owner, [])).toThrow(RangeError);
    expect(() => revokeInstructions(owner, [ACCOUNTS[0], ACCOUNTS[0]])).toThrow(
      RangeError
    );
    const many = Array.from({ length: REVOKE_MOST_ACCOUNTS + 1 }, (_, n) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(n + 1))
    );
    expect(() => revokeInstructions(owner, many)).toThrow(RangeError);
    expect(revokeInstructions(owner, many.slice(1))).toHaveLength(
      REVOKE_MOST_ACCOUNTS
    );
  });

  test("one transaction, simulated, signed by the wallet, which pays its fee, and sent: the revokes and nothing else", async () => {
    const w = world();
    expect(
      await revokeDelegates(w.deps, {
        wallet: address(WALLET),
        accounts: ACCOUNTS,
      })
    ).toBe(SIGNATURE);
    expect(w.asked).toEqual(["blockhash", "simulate", "sign", "send"]);
    const { payer, instructions } = w.sent();
    expect(payer).toBe(address(WALLET));
    // In the message the wallet is the fee payer as well: only the
    // programs, the accounts and the data are compared.
    const bare = (one: Instruction) => ({
      program: one.programAddress,
      accounts: (one.accounts ?? []).map((account) => account.address),
      data: Array.from(one.data ?? []),
    });
    expect(Array.from(instructions, bare)).toEqual(
      revokeInstructions(owner, ACCOUNTS).map(bare)
    );
    // Its first instruction isn't the System Program's: Bench's Turnkey
    // session signs it (it refuses only AdvanceNonceAccount first).
    expect(instructions[0].programAddress).not.toBe(address(SYSTEM_PROGRAM));
  });

  test("the most one Revoke takes fits one transaction, a legacy packet's 1,232 bytes too", () => {
    const most = Array.from({ length: REVOKE_MOST_ACCOUNTS }, (_, n) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(n + 1))
    );
    const transaction = compileTransaction(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(owner, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n },
            m
          ),
        (m) =>
          appendTransactionMessageInstructions(
            revokeInstructions(owner, most),
            m
          ),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      )
    );
    expect(getTransactionSize(transaction)).toBeLessThanOrEqual(1_232);
    expect(getTransactionSize(transaction)).toBe(REVOKE_MOST_BYTES);
  });

  test("a list one transaction doesn't take is refused before anything is asked", async () => {
    const w = world();
    await expect(
      revokeDelegates(w.deps, { wallet: address(WALLET), accounts: [] })
    ).rejects.toThrow(RangeError);
    expect(w.asked).toEqual([]);
  });
});

describe("Open account", () => {
  test("the Associated Token program's idempotent creation of the wallet's account, the rent the wallet's", async () => {
    const [ata] = await getProgramDerivedAddress({
      programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
      seeds: [WALLET, TOKEN_PROGRAM, MINT].map((part) =>
        getAddressEncoder().encode(address(part))
      ),
    });
    expect(plain(await openAccountInstruction(owner, address(MINT)))).toEqual({
      program: ASSOCIATED_TOKEN_PROGRAM,
      accounts: [
        [WALLET, "signs, writes"],
        [ata, "writes"],
        [WALLET, "reads"],
        [MINT, "reads"],
        [SYSTEM_PROGRAM, "reads"],
        [TOKEN_PROGRAM, "reads"],
      ],
      data: [1],
    });
    const w = world();
    expect(
      await openTokenAccount(w.deps, {
        wallet: address(WALLET),
        mint: address(MINT),
      })
    ).toBe(SIGNATURE);
    expect(w.sent().instructions).toHaveLength(1);
  });
});

describe("what the member is told when it doesn't go through", () => {
  test("in plain words, for each way it ends; never an error's own text", () => {
    const told = (failure: TradeFailure, action: "revoke" | "open") =>
      accountFixErrorMessage(new TradeSendError(failure), action);
    expect(told("refused", "revoke")).toBe(
      "The network would refuse this, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
    expect(told("failed", "open")).toBe(
      "Opening the account was refused on the chain. Only the network fee was paid."
    );
    expect(told("unknown", "revoke")).toBe(
      "The revoke was sent, but it couldn't be followed from here. Look again in a minute: it may still land."
    );
    expect(told("not_signed", "open")).toBe(
      "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was sent."
    );
    // A wallet that can't pay for it.
    expect(
      accountFixErrorMessage(new TradeSendError("refused", 1), "open")
    ).toBe(
      "Your wallet doesn't hold enough for it. Nothing was signed, and nothing was paid."
    );
    expect(
      accountFixErrorMessage(new Error("secret node text"), "revoke")
    ).toBe("The revoke couldn't be made. Nothing was sent.");
    for (const failure of [
      "unchecked",
      "refused",
      "not_signed",
      "not_sent",
      "failed",
      "expired",
      "unknown",
    ] as const)
      for (const action of ["revoke", "open"] as const)
        expect(told(failure, action).length).toBeGreaterThan(10);
  });
});
