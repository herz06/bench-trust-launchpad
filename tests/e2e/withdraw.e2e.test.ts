/**
 * Withdrawals end to end on a surfnet (build step 9, part 8): SOL from a
 * member's wallet to an outside address, made by the page's own code
 * (app/lib/withdraw/client.ts: the chain read once more, the checks of the
 * screen, one System Program transfer built as the browser builds it, the
 * simulation, the signature, the send and the following), through the
 * browser's reader and network (app/lib/trade/chain.ts, send.ts). The wallet
 * signs alone, with a local key, as the trades' test signs for a member, and
 * pays the fee. No Bench program and no Bench server: a funded wallet and
 * the System Program.
 *
 * - To an address nothing lives at, the rent-exempt minimum and more land:
 *   the address holds exactly what was sent, and the wallet paid that and
 *   the 5,000-lamport fee, nothing else, in a version 1 transaction with the
 *   one transfer.
 * - A withdrawal of everything (maxWithdrawal) leaves the wallet at 0, also
 *   from a wallet that holds just its minimum and the fee. One that leaves
 *   exactly the minimum lands too.
 * - What only the chain can show is refused before anything is simulated or
 *   signed: an address nothing lives at, sent a lamport less than the
 *   minimum; token accounts and a token's mint; programs of each loader on
 *   the surfnet, and a program's data; and any other account a program
 *   owns: one of DLMM Pro's the size of a pool's header, and the Rent
 *   sysvar.
 * - Sent past the page's checks (sendTrade with the same transfer), the chain
 *   refuses what the rent rules refuse, at the same edges, in the simulation:
 *   a new wallet a lamport short of its minimum, a wallet left with a lamport
 *   less than it, and a wallet a lamport short of its minimum and the fee,
 *   which the chain refuses before any program runs. SOL for a token account,
 *   a program or another program's account it would take: there the page's
 *   refusal is all that stands between the member and SOL no wallet can
 *   spend. The System Program can't even be named: that transfer can't be
 *   built.
 * - A balance that goes down between the read and the simulation: the
 *   simulation refuses the transfer, and nothing is signed or paid.
 *
 * Runs against the surfnet in WITHDRAW_E2E_RPC and skips without it. It funds
 * its wallets with Surfpool's cheatcode, so a surfnet only, never devnet
 * itself. Any surfnet will do: it needs no program of Bench's, and one the
 * other tests have run on works too.
 *
 *   WITHDRAW_E2E_RPC=http://127.0.0.1:8899 npm run test:e2e
 */
import "@/app/lib/server/test-env";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
} from "@solana-program/token";
import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import { DLMM_POOL_HEADER_SIZE } from "@/app/lib/dlmm/accounts";
import { DLMM_PRO_PROGRAM_ADDRESS } from "@/app/lib/dlmm/program";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "@/app/lib/launch-addresses";
import { formatSolExact } from "@/app/lib/money";
import {
  createTradeChainReader,
  type TradeChainReader,
} from "@/app/lib/trade/chain";
import { getTransferInstruction } from "@/app/lib/trade/instructions";
import {
  createTradeNetwork,
  sendTrade,
  TradeSendError,
  type TradeStage,
} from "@/app/lib/trade/send";
import {
  maxWithdrawal,
  WITHDRAWAL_FEE_LAMPORTS,
} from "@/app/lib/withdraw/amounts";
import {
  withdrawSol,
  WithdrawRefusedError,
  type WithdrawRequest,
} from "@/app/lib/withdraw/client";
import { withdrawalErrorMessage } from "@/app/lib/withdraw/errors";
import { writeAccount } from "../../scripts/lib/surfnet";

const RPC = process.env.WITHDRAW_E2E_RPC;
const TIMEOUT_MS = 120_000;
const SOL = 1_000_000_000n;
const FEE = WITHDRAWAL_FEE_LAMPORTS;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const COMPUTE_BUDGET_PROGRAM =
  "ComputeBudget111111111111111111111111111111" as Address;
const ASSOCIATED_TOKEN_PROGRAM =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address;
const UPGRADEABLE_LOADER =
  "BPFLoaderUpgradeab1e11111111111111111111111" as Address;
/** The two loaders a surfnet's programs belong to besides the upgradeable one. */
const OTHER_LOADERS = [
  "NativeLoader1111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
] as Address[];
/** A token account's size. */
const TOKEN_ACCOUNT_SIZE = 165;
/** The Rent sysvar: an account every surfnet has, owned by neither a loader nor a token program. */
const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111" as Address;

/** A value with its bigints as numbers, to compare what an RPC answered with plain JSON. */
const plain = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, one: unknown) =>
      typeof one === "bigint" ? Number(one) : one
    )
  );

const suite = RPC ? describe : describe.skip;

suite(
  "withdrawals end to end: one transfer built, signed and paid by the member's wallet alone, checked against the chain before it is signed (version 1)",
  () => {
    const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8899");
    const atConfirmed = { commitment: "confirmed" } as const;
    /** What a wallet must hold at this cluster's rent: 128 bytes' worth. */
    let walletMinimum = 0n;

    beforeAll(async () => {
      walletMinimum = BigInt(
        await rpc.getMinimumBalanceForRentExemption(0n).send()
      );
    });

    /** Gives `address` exactly `lamports`, as a wallet, with Surfpool's cheatcode. */
    const fund = (address: Address, lamports: bigint) =>
      writeAccount(RPC!, address, {
        owner: SYSTEM_PROGRAM,
        data: new Uint8Array(0),
        lamports,
      });

    /** A new wallet holding exactly `lamports`. */
    async function wallet(lamports: bigint): Promise<KeyPairSigner> {
      const signer = await generateKeyPairSigner();
      await fund(signer.address, lamports);
      return signer;
    }

    /** An address nothing lives at. */
    const fresh = async (): Promise<Address> =>
      (await generateKeyPairSigner()).address;

    /**
     * A new account of DLMM Pro's the size of a pool's header, written
     * with the cheatcode: an account a program owns, where no pool has to
     * exist.
     */
    async function poolSized(): Promise<Address> {
      const address = await fresh();
      await writeAccount(RPC!, address, {
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        data: new Uint8Array(DLMM_POOL_HEADER_SIZE),
      });
      return address;
    }

    const balance = async (address: Address): Promise<bigint> =>
      BigInt((await rpc.getBalance(address, atConfirmed).send()).value);

    /** An account's owner and data; null where nothing lives. */
    async function account(address: Address) {
      const { value } = await rpc
        .getAccountInfo(address, { ...atConfirmed, encoding: "base64" })
        .send();
      if (!value) return null;
      return {
        owner: value.owner,
        data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
      };
    }

    /**
     * Signs as Turnkey signs for the member: the wallet's own signature on
     * the message it was given, and nothing else changed. Keeps what it was
     * asked to sign.
     */
    function signer(member: KeyPairSigner, asked: Uint8Array[]) {
      return async (address: Address, bytes: Uint8Array) => {
        expect(address).toBe(member.address);
        asked.push(bytes);
        const transaction = getTransactionDecoder().decode(bytes);
        const signature = await signBytes(
          member.keyPair.privateKey,
          new Uint8Array(transaction.messageBytes)
        );
        return new Uint8Array(
          getTransactionEncoder().encode({
            ...transaction,
            signatures: { ...transaction.signatures, [address]: signature },
          })
        );
      };
    }

    /**
     * A withdrawal by the page's own code, through the browser's reader
     * (or `reader`) and network: its signature, or what it rejected with,
     * what the wallet was asked to sign, and the stages it went through.
     */
    async function withdraw(
      member: KeyPairSigner,
      request: Pick<WithdrawRequest, "destination" | "lamports">,
      reader: TradeChainReader = createTradeChainReader(RPC!)
    ) {
      const asked: Uint8Array[] = [];
      const stages: TradeStage[] = [];
      const outcome = await withdrawSol(
        {
          reader,
          network: createTradeNetwork(RPC!),
          sign: signer(member, asked),
          onStage: (stage) => stages.push(stage),
        },
        {
          wallet: member.address,
          walletMinimum,
          money: formatSolExact,
          ...request,
        }
      ).then(
        (signature) => ({ signature, error: null }),
        (error: unknown) => ({ signature: null, error })
      );
      return { ...outcome, asked, stages };
    }

    /** A withdrawal the page refuses, and its error: nothing was simulated or signed, and nothing was paid. */
    async function refused(
      member: KeyPairSigner,
      request: Pick<WithdrawRequest, "destination" | "lamports">
    ) {
      const before = await balance(member.address);
      const { error, asked, stages } = await withdraw(member, request);
      expect(error).toBeInstanceOf(WithdrawRefusedError);
      expect(asked).toEqual([]);
      expect(stages).toEqual([]);
      expect(await balance(member.address)).toBe(before);
      return error as WithdrawRefusedError;
    }

    /**
     * The same transfer sent past the page's checks, as sendTrade sends it.
     * With `stopAtSigning` the wallet declines to sign once it is asked:
     * being asked means the simulation passed, and nothing is sent.
     */
    async function pastTheChecks(
      member: KeyPairSigner,
      to: Address,
      lamports: bigint,
      stopAtSigning = false
    ) {
      const asked: Uint8Array[] = [];
      const sign = signer(member, asked);
      const outcome = await sendTrade(
        {
          network: createTradeNetwork(RPC!),
          sign: async (address, bytes) => {
            if (!stopAtSigning) return sign(address, bytes);
            asked.push(bytes);
            throw new Error("not this time");
          },
        },
        {
          wallet: member.address,
          instructions: async (from) => [
            getTransferInstruction({ from, to, lamports }),
          ],
        }
      ).then(
        (signature) => ({ signature, error: null }),
        (error: unknown) => ({ signature: null, error })
      );
      return { ...outcome, asked };
    }

    /**
     * What the chain says to the transfer in a simulation of its own: its
     * error and its logs. With room for any account it names: a program's
     * code counts towards the account data a transaction loads.
     */
    async function simulate(
      member: KeyPairSigner,
      to: Address,
      lamports: bigint
    ) {
      const { value: lifetime } = await rpc
        .getLatestBlockhash(atConfirmed)
        .send();
      const transaction = await signTransactionMessageWithSigners(
        pipe(
          createTransactionMessage({ version: 1 }),
          (m) => setTransactionMessageFeePayerSigner(member, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
          (m) =>
            appendTransactionMessageInstructions(
              [getTransferInstruction({ from: member, to, lamports })],
              m
            ),
          (m) =>
            setTransactionMessageConfig(
              {
                computeUnitLimit: 10_000,
                loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
              },
              m
            )
        )
      );
      const { value } = await rpc
        .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
          ...atConfirmed,
          encoding: "base64",
        })
        .send();
      return { err: plain(value.err), logs: value.logs ?? [] };
    }

    /** A landed transaction: its error, fee and version, its one instruction, and what each account held before and after. */
    async function landed(signature: Signature) {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const found = await rpc
          .getTransaction(signature, {
            ...atConfirmed,
            encoding: "json",
            maxSupportedTransactionVersion: 1,
          })
          .send();
        if (found?.meta) {
          const { accountKeys, instructions } = found.transaction.message;
          return {
            err: found.meta.err,
            fee: BigInt(found.meta.fee),
            version: found.version,
            instructions: instructions.map((one) => ({
              program: accountKeys[Number(one.programIdIndex)],
              accounts: one.accounts.map((index) => accountKeys[Number(index)]),
              data: Uint8Array.from(getBase58Encoder().encode(one.data)),
            })),
            balances: Object.fromEntries(
              accountKeys.map((key, index) => [
                key,
                {
                  before: BigInt(found.meta!.preBalances[index]),
                  after: BigInt(found.meta!.postBalances[index]),
                },
              ])
            ),
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`${signature} didn't land`);
    }

    /** The System Program's transfer (2) of `lamports`, as its 12 bytes. */
    const transferData = (lamports: bigint) => {
      const data = new Uint8Array(12);
      const view = new DataView(data.buffer);
      view.setUint32(0, 2, true);
      view.setBigUint64(4, lamports, true);
      return data;
    };

    test(
      "to an address nothing lives at, the minimum and more land: exactly that arrives, and the wallet paid it and the 5,000-lamport fee, nothing else",
      async () => {
        const member = await wallet(SOL);
        let expected = SOL;
        for (const lamports of [walletMinimum, 123_456_789n]) {
          const to = await fresh();
          const made = await withdraw(member, { destination: to, lamports });
          if (!made.signature) throw made.error;
          expect(made.asked).toHaveLength(1);
          expect(made.stages).toEqual([
            "simulating",
            "signing",
            "sending",
            "confirming",
          ]);
          const result = await landed(made.signature);
          expect(result.err).toBeNull();
          expect(result.version).toBe(1);
          expect(result.fee).toBe(FEE);
          expect(result.instructions).toEqual([
            {
              program: SYSTEM_PROGRAM,
              accounts: [member.address, to],
              data: transferData(lamports),
            },
          ]);
          expect(result.balances[member.address]).toEqual({
            before: expected,
            after: expected - lamports - FEE,
          });
          expect(result.balances[to]).toEqual({ before: 0n, after: lamports });
          expected -= lamports + FEE;
          expect(await balance(member.address)).toBe(expected);
          expect(await balance(to)).toBe(lamports);
        }
        console.log(
          `[e2e] a wallet's minimum is ${walletMinimum} lamports here: a withdrawal of it to a new address landed, and one of 123,456,789 lamports; each cost the wallet the amount and ${FEE} lamports`
        );
      },
      TIMEOUT_MS
    );

    test(
      "a withdrawal of everything leaves the wallet at 0, also from one that holds just its minimum and the fee; one that leaves exactly the minimum lands too",
      async () => {
        for (const held of [SOL / 3n + 7n, walletMinimum + FEE]) {
          const member = await wallet(held);
          const to = await fresh();
          const made = await withdraw(member, {
            destination: to,
            lamports: maxWithdrawal(held),
          });
          if (!made.signature) throw made.error;
          expect((await landed(made.signature)).fee).toBe(FEE);
          expect(await balance(member.address)).toBe(0n);
          expect(await account(member.address)).toBeNull();
          expect(await balance(to)).toBe(held - FEE);
        }
        const member = await wallet(SOL);
        const to = await fresh();
        const made = await withdraw(member, {
          destination: to,
          lamports: SOL - FEE - walletMinimum,
        });
        if (!made.signature) throw made.error;
        expect(await balance(member.address)).toBe(walletMinimum);
        expect(await balance(to)).toBe(SOL - FEE - walletMinimum);
      },
      TIMEOUT_MS
    );

    test(
      "what only the chain can show is refused before anything is simulated or signed: a new address sent less than the minimum, a token's account, a program, another program's account",
      async () => {
        const member = await wallet(SOL);

        // An address nothing lives at, a lamport short of the minimum.
        const short = await refused(member, {
          destination: await fresh(),
          lamports: walletMinimum - 1n,
        });
        expect(short.refusal.code).toBe("new_wallet_too_small");

        // A token account the Token program made (wrapped SOL's, of someone
        // else's wallet), wrapped SOL's mint, and an account of Token-2022's.
        const owner = await fresh();
        const [tokenAccount] = await findAssociatedTokenPda({
          owner,
          mint: WSOL_MINT_ADDRESS,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        });
        const payer = await wallet(SOL);
        const created = await sendTrade(
          {
            network: createTradeNetwork(RPC!),
            sign: signer(payer, []),
          },
          {
            wallet: payer.address,
            instructions: async (from) => [
              await getCreateAssociatedTokenIdempotentInstructionAsync({
                payer: from,
                owner,
                mint: WSOL_MINT_ADDRESS,
              }),
            ],
          }
        );
        await landed(created);
        expect((await account(tokenAccount))?.owner).toBe(
          TOKEN_PROGRAM_ADDRESS
        );
        const token2022Account = await fresh();
        await writeAccount(RPC!, token2022Account, {
          owner: TOKEN_2022_PROGRAM_ADDRESS,
          data: new Uint8Array(TOKEN_ACCOUNT_SIZE),
        });
        const before = await balance(member.address);
        for (const destination of [
          tokenAccount,
          WSOL_MINT_ADDRESS,
          token2022Account,
        ]) {
          const error = await refused(member, {
            destination,
            lamports: SOL / 10n,
          });
          expect(error.refusal.code).toBe("token_account");
        }

        // Programs: the System Program and another built-in, the token
        // programs and the associated token program, and a program's data.
        const tokenProgram = await account(TOKEN_PROGRAM_ADDRESS);
        if (!tokenProgram) throw new Error("no Token program on this surfnet");
        const programs = [
          SYSTEM_PROGRAM,
          COMPUTE_BUDGET_PROGRAM,
          TOKEN_PROGRAM_ADDRESS,
          TOKEN_2022_PROGRAM_ADDRESS,
          ASSOCIATED_TOKEN_PROGRAM,
        ];
        // An upgradeable program names its data account after a 4-byte tag.
        if (tokenProgram.owner === UPGRADEABLE_LOADER)
          programs.push(getAddressDecoder().decode(tokenProgram.data, 4));
        const owners = new Set<Address>();
        for (const destination of programs) {
          const found = await account(destination);
          if (!found) throw new Error(`${destination} isn't on this surfnet`);
          owners.add(found.owner);
          const error = await refused(member, {
            destination,
            lamports: SOL / 10n,
          });
          expect(error.refusal.code).toBe("program");
        }
        // Each of a surfnet's loaders was among them.
        for (const loader of [UPGRADEABLE_LOADER, ...OTHER_LOADERS])
          expect(owners.has(loader)).toBe(true);

        // Any other account a program owns: one of DLMM Pro's the size of
        // a pool's header, and the Rent sysvar.
        const others = [await poolSized(), RENT_SYSVAR];
        for (const destination of others) {
          const found = await account(destination);
          if (!found) throw new Error(`${destination} isn't on this surfnet`);
          expect(found.owner).not.toBe(SYSTEM_PROGRAM);
          const error = await refused(member, {
            destination,
            lamports: SOL / 10n,
          });
          expect(error.refusal.code).toBe("not_a_wallet");
        }
        expect(await balance(member.address)).toBe(before);
        console.log(
          `[e2e] refused before anything was signed: "${withdrawalErrorMessage(short)}" / "${short.refusal.code}", "token_account" for ${tokenAccount}, "program" for ${programs.length} accounts of programs, "not_a_wallet" for an account of DLMM Pro's and the Rent sysvar`
        );
      },
      TIMEOUT_MS
    );

    test(
      "past the page's checks, the chain refuses what the rent rules refuse, at the same edges, and would take SOL that no wallet could spend",
      async () => {
        const member = await wallet(SOL);
        const most = maxWithdrawal(SOL);

        // A new wallet a lamport short of its minimum: the address (account
        // 1) would be left below it.
        const newWallet = await simulate(
          member,
          await fresh(),
          walletMinimum - 1n
        );
        expect(newWallet.err).toEqual({
          InsufficientFundsForRent: { account_index: 1 },
        });
        // The wallet (account 0) left with a lamport less than its minimum.
        const leftShort = await simulate(
          member,
          await fresh(),
          most - walletMinimum + 1n
        );
        expect(leftShort.err).toEqual({
          InsufficientFundsForRent: { account_index: 0 },
        });
        // A wallet a lamport short of its minimum and the fee can't send
        // even everything: the fee is refused before any program runs.
        const poor = await wallet(walletMinimum + FEE - 1n);
        const feeShort = await simulate(
          poor,
          await fresh(),
          maxWithdrawal(walletMinimum + FEE - 1n)
        );
        expect(feeShort.err).toEqual({
          InsufficientFundsForRent: { account_index: 0 },
        });
        expect(feeShort.logs).toEqual([]);
        // Sent as a trade is, each fails in the simulation: nothing signed.
        for (const [from, lamports] of [
          [member, walletMinimum - 1n],
          [member, most - walletMinimum + 1n],
          [poor, maxWithdrawal(walletMinimum + FEE - 1n)],
        ] as const) {
          const sent = await pastTheChecks(from, await fresh(), lamports);
          expect(sent.error).toBeInstanceOf(TradeSendError);
          expect((sent.error as TradeSendError).failure).toBe("refused");
          expect(sent.asked).toEqual([]);
        }
        expect(await balance(member.address)).toBe(SOL);
        expect(await balance(poor.address)).toBe(walletMinimum + FEE - 1n);

        // A token's mint, a program and another program's account take SOL:
        // the simulation passes, and the wallet is asked to sign. (It
        // doesn't: nothing is sent.)
        for (const destination of [
          WSOL_MINT_ADDRESS,
          TOKEN_PROGRAM_ADDRESS,
          ASSOCIATED_TOKEN_PROGRAM,
          await poolSized(),
        ]) {
          expect((await simulate(member, destination, SOL / 10n)).err).toBe(
            null
          );
          const sent = await pastTheChecks(
            member,
            destination,
            SOL / 10n,
            true
          );
          expect((sent.error as TradeSendError).failure).toBe("not_signed");
          expect(sent.asked).toHaveLength(1);
        }
        // The System Program can't be a transfer's destination: it would be
        // both the program and an account it writes to. The transfer can't
        // be built, which sendTrade can only call unchecked.
        const system = await pastTheChecks(member, SYSTEM_PROGRAM, SOL / 10n);
        expect((system.error as TradeSendError).failure).toBe("unchecked");
        expect(system.asked).toEqual([]);
        expect(await balance(member.address)).toBe(SOL);
        console.log(
          `[e2e] past the page's checks: a new wallet short of ${walletMinimum} lamports → ${JSON.stringify(newWallet.err)}; a wallet left short → ${JSON.stringify(leftShort.err)}; a wallet short of the minimum and the fee → ${JSON.stringify(feeShort.err)} with ${feeShort.logs.length} log lines; a mint, programs and an account of DLMM Pro's pass the simulation; the System Program can't be built`
        );
      },
      TIMEOUT_MS
    );

    test(
      "a balance that goes down between the read and the simulation: the simulation refuses the transfer, and nothing is signed or paid",
      async () => {
        const said: string[] = [];
        for (const [after, programError] of [
          // Less than the transfer: the System Program's "not enough".
          [SOL / 4n, 1],
          // Enough, but a lamport would be left behind.
          [SOL / 2n + FEE + 1n, null],
          // Less than the minimum and the fee: no fee can be taken.
          [walletMinimum + FEE - 1n, null],
        ] as const) {
          const member = await wallet(SOL);
          const browser = createTradeChainReader(RPC!);
          // The read at the press sees 1 SOL; right after it, the wallet
          // holds `after`.
          const reader: TradeChainReader = {
            ...browser,
            async accounts(addresses) {
              const read = await browser.accounts(addresses);
              await fund(member.address, after);
              return read;
            },
          };
          const made = await withdraw(
            member,
            { destination: await fresh(), lamports: SOL / 2n },
            reader
          );
          expect(made.error).toBeInstanceOf(TradeSendError);
          const error = made.error as TradeSendError;
          expect([error.failure, error.programError]).toEqual([
            "refused",
            programError,
          ]);
          expect(made.asked).toEqual([]);
          expect(made.stages).toEqual(["simulating"]);
          expect(await balance(member.address)).toBe(after);
          said.push(withdrawalErrorMessage(error));
        }
        expect(said).toEqual([
          "Your wallet doesn't hold enough for this withdrawal any more. Nothing was signed, and nothing was paid.",
          "This withdrawal would fail, so it wasn't sent. Nothing was signed, and nothing was paid.",
          "This withdrawal would fail, so it wasn't sent. Nothing was signed, and nothing was paid.",
        ]);
        console.log(
          `[e2e] a balance that went down after the read: ${said.map((one) => `"${one}"`).join(" / ")}`
        );
      },
      TIMEOUT_MS
    );
  }
);
