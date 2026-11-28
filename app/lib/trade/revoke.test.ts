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
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
} from "@solana/kit";
import {
  BENCH_ERROR__DESTINATION_NOT_CLEAN,
  BENCH_ERROR__TOKENS_NOT_WAITING,
  BENCH_ERROR__WALLET_NOT_SYSTEM_OWNED,
  BENCH_PROGRAM_ADDRESS,
  CLAIM_TOKENS_DISCRIMINATOR,
  findGlobalPda,
  findTokenVaultPda,
  getGlobalEncoder,
  LAUNCH_SEED,
  PAYOUT_VAULT_SEED,
} from "../../generated/bench";
import { findTicketAddress } from "../trusted-sale/ticket";
import {
  findReceiveAccount,
  findSeededTokenAccount,
  receiveSeedOf,
} from "./instructions";
import {
  accountFixErrorMessage,
  claimTokensInstruction,
  openAccountInstruction,
  openTokenAccount,
  receiveInstructions,
  ReceiveRefusedError,
  receiveTokens,
  REVOKE_MOST_ACCOUNTS,
  revokeDelegates,
  revokeInstructions,
  WALLET_NOT_SYSTEM_TEXT,
  type ClaimAccounts,
  type ReceiveReader,
  type ReceiveRefusal,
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
/** Receive in a new account with the account to open, as one version 1 transaction with its limits set, in bytes. */
const RECEIVE_BYTES = 731;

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

describe("Receive in a new account (round 2 of the second review's H-04)", () => {
  const TOKEN_STATE = address("LzAzWJ7w3SDisopHxTmW9kPPWC8YhfDy4248eMs5zsK");
  const BENCH_PAYER = address("McVWnmamC2GbXyFM2m6nayyjWy6a9K14NXTx9MEcYMr");
  const accounts: ClaimAccounts = {
    programId: BENCH_PROGRAM_ADDRESS,
    mint: address(MINT),
    tokenState: TOKEN_STATE,
    benchPayer: BENCH_PAYER,
  };
  const RENT = 2_039_280n;
  const pda = async (seed: ReadonlyUint8Array) =>
    (
      await getProgramDerivedAddress({
        programAddress: BENCH_PROGRAM_ADDRESS,
        seeds: [seed, getAddressEncoder().encode(address(MINT))],
      })
    )[0];

  test("claim_tokens: its ten accounts in the interface's order, the depositor signing for another destination", async () => {
    const destination = await findReceiveAccount(
      address(WALLET),
      address(MINT)
    );
    const [global] = await findGlobalPda();
    const [tokenVault] = await findTokenVaultPda({ mint: address(MINT) });
    const ticket = await findTicketAddress(address(MINT), address(WALLET));
    const claim = await claimTokensInstruction(
      owner,
      accounts,
      destination,
      true
    );
    expect(plain(claim)).toEqual({
      program: BENCH_PROGRAM_ADDRESS,
      accounts: [
        [global, "reads"],
        [BENCH_PAYER, "writes"],
        [TOKEN_STATE, "reads"],
        [await pda(LAUNCH_SEED), "writes"],
        [await pda(PAYOUT_VAULT_SEED), "writes"],
        [tokenVault, "writes"],
        [ticket, "writes"],
        [WALLET, "signs"],
        [destination, "writes"],
        [TOKEN_PROGRAM, "reads"],
      ],
      data: Array.from(CLAIM_TOKENS_DISCRIMINATOR),
    });
    expect(claim.accounts?.[7]).toMatchObject({ signer: owner });
    // Into the associated account anyone may claim: the depositor only named.
    const unsigned = await claimTokensInstruction(
      owner,
      accounts,
      destination,
      false
    );
    expect(plain(unsigned).accounts[7]).toEqual([WALLET, "reads"]);
  });

  test("one transaction: the other account opened with the rent, then the claim into it; only the claim where it is open already", async () => {
    const destination = await findReceiveAccount(
      address(WALLET),
      address(MINT)
    );
    const built = await receiveInstructions({
      owner,
      accounts,
      opened: false,
      rent: RENT,
    });
    expect(built.map((one) => one.programAddress)).toEqual([
      address(SYSTEM_PROGRAM),
      address(SYSTEM_PROGRAM),
      address(TOKEN_PROGRAM),
      BENCH_PROGRAM_ADDRESS,
    ]);
    expect(plain(built[0])).toEqual({
      program: SYSTEM_PROGRAM,
      accounts: [
        [WALLET, "signs, writes"],
        [destination, "writes"],
      ],
      // Transfer, and the rent as a u64.
      data: [2, 0, 0, 0, 0xf0, 0x1d, 0x1f, 0, 0, 0, 0, 0],
    });
    // AllocateWithSeed with the mint's seed, InitializeAccount3 of the mint.
    expect(Array.from(built[1].data ?? []).slice(0, 4)).toEqual([9, 0, 0, 0]);
    expect(
      new TextDecoder().decode(
        Uint8Array.from(built[1].data ?? []).slice(44, 76)
      )
    ).toBe(receiveSeedOf(address(MINT)));
    expect(plain(built[2]).accounts).toEqual([
      [destination, "writes"],
      [MINT, "reads"],
    ]);
    expect(built[3].accounts?.[8].address).toBe(destination);
    const again = await receiveInstructions({
      owner,
      accounts,
      opened: true,
      rent: RENT,
    });
    expect(again).toHaveLength(1);
    expect(again[0].programAddress).toBe(BENCH_PROGRAM_ADDRESS);
  });

  test("fits one transaction, a legacy packet's 1,232 bytes too", async () => {
    const built = await receiveInstructions({
      owner,
      accounts,
      opened: false,
      rent: RENT,
    });
    const whole = compileTransaction(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(owner, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n },
            m
          ),
        (m) => appendTransactionMessageInstructions(built, m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      )
    );
    expect(getTransactionSize(whole)).toBeLessThanOrEqual(1_232);
    expect(getTransactionSize(whole)).toBe(RECEIVE_BYTES);
  });

  /** Bench's settings, with `benchPayer` set. */
  /** An account as the reader gives it. */
  type Read = { owner: Address; data: Uint8Array } | null;
  const settings = (benchPayer: Address = BENCH_PAYER): Read => ({
    owner: BENCH_PROGRAM_ADDRESS,
    data: Uint8Array.from(
      getGlobalEncoder().encode({
        admin: BENCH_PAYER,
        passkeyOriginLen: 0,
        passkeyOrigin: new Uint8Array(64),
        bump: 255,
        benchPayer,
        approvalSigner: BENCH_PAYER,
        launchesOpen: true,
        templateFrozen: true,
        retired: new Uint8Array(76),
        treasury: address(SYSTEM_PROGRAM),
        benchFeesBump: 254,
        pendingBenchPayer: address(SYSTEM_PROGRAM),
        pendingAdmin: address(SYSTEM_PROGRAM),
        retiredSwitch: 0,
        reserved: new Uint8Array(16),
      })
    ),
  });
  const plainWallet: Read = {
    owner: address(SYSTEM_PROGRAM),
    data: new Uint8Array(0),
  };
  /** A token account of `mint` held by `holder`, with what stands on it. */
  const tokenAccount = (
    holder: string,
    more: { mint?: string; closeAuthority?: string } = {}
  ) => {
    const data = new Uint8Array(165);
    data.set(getAddressEncoder().encode(address(more.mint ?? MINT)), 0);
    data.set(getAddressEncoder().encode(address(holder)), 32);
    data[108] = 1;
    if (more.closeAuthority) {
      data[129] = 1;
      data.set(getAddressEncoder().encode(address(more.closeAuthority)), 133);
    }
    return { owner: address(TOKEN_PROGRAM) as Address, data } as Read;
  };

  /** The seed a Receive draws where the receive address is taken. */
  const FRESH_SEED = "r0011223344556677";
  const receive = async (read: Read[], fresh: Read = null) => {
    const w = world();
    const asked: Address[][] = [];
    const reader: ReceiveReader = {
      async accounts(addresses) {
        asked.push([...addresses]);
        // The settings, the wallet and the receive address first; then,
        // where that was taken, the address drawn instead.
        return asked.length === 1 ? read : [fresh];
      },
    };
    const outcome = await receiveTokens(
      { ...w.deps, reader, receiveSeed: () => FRESH_SEED },
      {
        wallet: address(WALLET),
        programId: BENCH_PROGRAM_ADDRESS,
        mint: address(MINT),
        tokenState: TOKEN_STATE,
        rent: RENT,
      }
    ).then(
      (signature) => signature,
      (error: unknown) => error
    );
    return { w, asked, outcome };
  };

  test("reads Bench's settings, the wallet and the other account in one request, then one transaction the wallet signs and pays for", async () => {
    const { w, asked, outcome } = await receive([
      settings(),
      plainWallet,
      null,
    ]);
    expect(outcome).toBe(SIGNATURE);
    const [global] = await findGlobalPda();
    expect(asked).toEqual([
      [
        global,
        address(WALLET),
        await findReceiveAccount(address(WALLET), address(MINT)),
      ],
    ]);
    expect(w.asked).toEqual(["blockhash", "simulate", "sign", "send"]);
    const { payer, instructions } = w.sent();
    expect(payer).toBe(address(WALLET));
    expect(instructions).toHaveLength(4);
    // The claim names Bench's payer as the settings have it.
    expect(instructions[3].accounts?.[1].address).toBe(BENCH_PAYER);
  });

  test("lamports someone sent to the other account's address stop nothing: it is opened all the same", async () => {
    const { w, outcome } = await receive([
      settings(),
      plainWallet,
      { owner: address(SYSTEM_PROGRAM), data: new Uint8Array(0) },
    ]);
    expect(outcome).toBe(SIGNATURE);
    expect(w.sent().instructions).toHaveLength(4);
  });

  test("the other account open already, clean and the wallet's: only the claim", async () => {
    const { w, outcome } = await receive([
      settings(),
      plainWallet,
      tokenAccount(WALLET),
    ]);
    expect(outcome).toBe(SIGNATURE);
    expect(w.sent().instructions).toHaveLength(1);
  });

  test("the receive address held by something else: the account goes to an address drawn now, read first, opened and claimed into (R-H-04-V1)", async () => {
    const fresh = await findSeededTokenAccount(address(WALLET), FRESH_SEED);
    for (const taken of [
      tokenAccount(WALLET, {
        closeAuthority: "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B",
      }),
      tokenAccount("Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B"),
      tokenAccount(WALLET, {
        mint: "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B",
      }),
      // Given data, or to another program; a 0-byte account of the Token
      // program's, which nothing can ever change.
      { owner: address(SYSTEM_PROGRAM), data: new Uint8Array(1) },
      { owner: BENCH_PROGRAM_ADDRESS, data: new Uint8Array(0) },
      { owner: address(TOKEN_PROGRAM), data: new Uint8Array(0) },
    ]) {
      const { w, asked, outcome } = await receive([
        settings(),
        plainWallet,
        taken,
      ]);
      expect(outcome).toBe(SIGNATURE);
      expect(asked[1]).toEqual([fresh]);
      const { instructions } = w.sent();
      // Opened at the drawn address, then claimed into it.
      expect(instructions).toHaveLength(4);
      expect(instructions[1].accounts?.[0].address).toBe(fresh);
      expect(
        instructions[3].accounts?.some((one) => one.address === fresh)
      ).toBe(true);
      // The receive address itself is named nowhere.
      const receiveAt = await findReceiveAccount(
        address(WALLET),
        address(MINT)
      );
      for (const one of instructions)
        expect(
          one.accounts?.some((meta) => meta.address === receiveAt) ?? false
        ).toBe(false);
    }
  });

  test("refused before anything is built or signed: a wallet that isn't the System Program's, a drawn address something holds too, settings without a payer", async () => {
    const refused = async (
      read: Parameters<typeof receive>[0],
      reason: ReceiveRefusal
    ) => {
      const { w, outcome } = await receive(read);
      expect(outcome).toBeInstanceOf(ReceiveRefusedError);
      expect((outcome as ReceiveRefusedError).reason).toBe(reason);
      expect(w.asked).toEqual([]);
    };
    // A multisig of SPL Token's, as a copied session can make the wallet.
    await refused(
      [
        settings(),
        { owner: address(TOKEN_PROGRAM), data: new Uint8Array(355) },
        null,
      ],
      "wallet_not_system"
    );
    // The drawn address too: a guess can't hit it, but nothing is built.
    const { w, outcome } = await receive(
      [settings(), plainWallet, tokenAccount(WALLET, { mint: WALLET })],
      { owner: BENCH_PROGRAM_ADDRESS, data: new Uint8Array(0) }
    );
    expect((outcome as ReceiveRefusedError).reason).toBe("account_taken");
    expect(w.asked).toEqual([]);
    await refused([null, plainWallet, null], "not_ready");
    await refused(
      [settings(address(SYSTEM_PROGRAM)), plainWallet, null],
      "not_ready"
    );
  });

  test("what the member is told", () => {
    expect(WALLET_NOT_SYSTEM_TEXT).toBe(
      "Your wallet was changed into another kind of account, and Bench can't pay tokens into it while it is one."
    );
    expect(
      accountFixErrorMessage(
        new ReceiveRefusedError("wallet_not_system"),
        "receive"
      )
    ).toBe(`${WALLET_NOT_SYSTEM_TEXT} Nothing was sent.`);
    expect(
      accountFixErrorMessage(
        new ReceiveRefusedError("account_taken"),
        "receive"
      )
    ).toBe(
      "The new account for your tokens is taken by something else, so nothing was sent."
    );
    expect(
      accountFixErrorMessage(
        new TradeSendError("refused", BENCH_ERROR__WALLET_NOT_SYSTEM_OWNED),
        "receive"
      )
    ).toBe(
      `${WALLET_NOT_SYSTEM_TEXT} Nothing was signed, and nothing was paid.`
    );
    expect(
      accountFixErrorMessage(
        new TradeSendError("refused", BENCH_ERROR__TOKENS_NOT_WAITING),
        "receive"
      )
    ).toBe(
      "No tokens wait for you any more: they were paid already. Nothing was signed, and nothing was paid."
    );
    expect(
      accountFixErrorMessage(
        new TradeSendError("failed", BENCH_ERROR__DESTINATION_NOT_CLEAN),
        "receive"
      )
    ).toBe(
      "The new account for your tokens can't take them. Only the network fee was paid."
    );
    expect(
      accountFixErrorMessage(new TradeSendError("unknown"), "receive")
    ).toBe(
      "Receiving your tokens was sent, but it couldn't be followed from here. Look again in a minute: it may still land."
    );
  });
});
