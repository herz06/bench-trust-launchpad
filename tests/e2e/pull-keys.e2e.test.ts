/**
 * Pull keys end to end: the three key changes as version 1 transactions,
 * built by the dev page's builders, approved by software passkeys, signed by
 * the member as in production (signTurnkeySolanaTransaction, with a stand-in
 * Turnkey holding the member's test key), and sent through the relay's own
 * code (checks, signatures, simulation, confirmation) with no member signer
 * on the server: a first key, a replacement and its cancel (one pull key
 * per owner since 2026-11-28: adding and removing keys were removed). Then
 * the program's refusals of a stale approval, of a replacement's own
 * approval before its 7 days, and of the removed instructions. And the same
 * three changes once more as the Settings page makes them: through its
 * client (app/lib/pull-keys/client.ts) with a software device that can't
 * create a passkey in the browser's place, the member's sign-in passkey as
 * the key (the client's `existing`), and through the relay's route handler.
 *
 * Runs against the chain in PULL_KEYS_E2E_RPC and skips without it:
 * - a fresh surfnet: set PULL_KEYS_E2E_PROGRAM_SO to the built program, which
 *   the test loads with Surfpool's cheatcode before creating the global
 *   settings with its own authority, and the payer gets an airdrop;
 * - a chain with Bench's program and global settings (a devnet fork, or
 *   devnet): the origin comes from the settings, and PULL_KEYS_E2E_PAYER_KEYPAIR
 *   names a funded bench_payer keypair file.
 * Bench's approval of a first key and a replacement (since 2026-11-26) is
 * signed with an approval key the test names in the settings: as their
 * admin on a fresh surfnet, or in the admin's place (Surfpool's cheatcode) on
 * a surfnet that has them. Elsewhere PULL_KEYS_E2E_APPROVAL_KEYPAIR names the
 * approval key the settings name, and the settings stay as they are.
 * Each run registers keys for a new random wallet.
 *
 *   PULL_KEYS_E2E_RPC=http://127.0.0.1:8899 \
 *   PULL_KEYS_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairFromBytes,
  createNoopSigner,
  createSignerFromKeyPair,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchMaybeGlobal,
  fetchMaybePullKeys,
  findGlobalPda,
  findPullKeysPda,
  getAcceptBenchPayerInstruction,
  getInitializeGlobalInstructionAsync,
  getSetApprovalSignerInstruction,
  getSetBenchPayerInstruction,
} from "@/app/generated/bench";
import { createPullChainReader, readPullKeysState } from "@/app/lib/pull/chain";
import {
  cancelReplacement,
  setUpPasskey,
  startReplacement,
  type PasskeyClientDeps,
  type PasskeyDevice,
} from "@/app/lib/pull-keys/client";
import {
  approvalExpiry,
  base64url,
  bytesToHex,
  hexToBytes,
  KEY_APPROVAL_LIFETIME,
  KeyApprovalStep,
  KeyChangeAction,
  keyChangeChallenge,
  pullKeyChallenge,
} from "@/app/lib/pull-keys/encoding";
import {
  createSoftwarePasskey,
  type SoftwarePasskey,
} from "@/app/lib/pull-keys/software-passkey.dev";
import {
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  TransactionSimulationError,
  type BenchKeyApproval,
  type PullKeyTransactionContext,
} from "@/app/lib/pull-keys/transactions";
import {
  approvalInstruction,
  signKeyApproval,
} from "@/app/lib/server/approval-signer";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import { relayPullKeyTransaction } from "@/app/lib/server/pull-key-relay";
import { handleRelayRequest } from "@/app/lib/server/relay-handler";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import {
  signTurnkeySolanaTransaction,
  type TurnkeySigningClient,
} from "@/app/lib/turnkey/signer";
import {
  enlargeProgram,
  surfnetCall,
  writeProgram,
} from "../../scripts/lib/surfnet";

/** The Clock sysvar, whose `unix_timestamp` is at byte 32. */
const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const INSTRUCTIONS_SYSVAR = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const RPC = process.env.PULL_KEYS_E2E_RPC;
const PROGRAM_SO = process.env.PULL_KEYS_E2E_PROGRAM_SO;
const PAYER_KEYPAIR = process.env.PULL_KEYS_E2E_PAYER_KEYPAIR;
const APPROVAL_KEYPAIR = process.env.PULL_KEYS_E2E_APPROVAL_KEYPAIR;
/** The origin the test's global settings name on a fresh surfnet. */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 180_000;

const suite = RPC ? describe : describe.skip;

suite("pull keys end to end (version 1, through the relay)", () => {
  const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8899");
  let origin: string;
  let payer: MessageSigner;
  /** Bench's approval key on this surfnet, set by the test (since 2026-11-26 a first key and a replacement carry its approval). */
  let approvalKey: MessageSigner;
  let memberKeys: CryptoKeyPair;
  let member: Address;
  let pullKeys: Address;

  async function confirmed(signature: Signature) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const {
        value: [status],
      } = await rpc.getSignatureStatuses([signature]).send();
      if (status?.err)
        throw new Error(`${signature}: ${JSON.stringify(status.err)}`);
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${signature} wasn't confirmed`);
  }

  async function airdrop(to: Address) {
    await confirmed(
      await rpc.requestAirdrop(to, lamports(10_000_000_000n)).send()
    );
  }

  /** One instruction in a version 1 transaction, budget measured by simulation. */
  async function send(signer: KeyPairSigner, instruction: Instruction) {
    const { value: lifetime } = await rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    const message = await estimateAndSetResourceLimitsFactory(
      estimateResourceLimitsFactory({ rpc })
    )(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstruction(instruction, m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      )
    );
    const transaction = await signTransactionMessageWithSigners(message);
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
      })
      .send();
    await confirmed(getSignatureFromTransaction(transaction));
  }

  beforeAll(async () => {
    // The program: loaded by the test on a fresh surfnet, otherwise already there.
    let authority: KeyPairSigner | undefined;
    const program = await rpc
      .getAccountInfo(BENCH_PROGRAM_ADDRESS, { encoding: "base64" })
      .send();
    if (!program.value) {
      if (!PROGRAM_SO)
        throw new Error(
          "Bench's program isn't on this chain: on a fresh surfnet, set PULL_KEYS_E2E_PROGRAM_SO"
        );
      authority = await generateKeyPairSigner();
      await writeProgram(
        RPC!,
        BENCH_PROGRAM_ADDRESS,
        readFileSync(PROGRAM_SO),
        authority.address
      );
      await enlargeProgram(RPC!, BENCH_PROGRAM_ADDRESS, authority.address);
      await airdrop(authority.address);
    }

    // bench_payer: a funded keypair file, or a new key with an airdrop.
    const payerKeys = PAYER_KEYPAIR
      ? await createKeyPairFromBytes(
          new Uint8Array(JSON.parse(readFileSync(PAYER_KEYPAIR, "utf8")))
        )
      : await generateKeyPair();
    payer = {
      address: await getAddressFromPublicKey(payerKeys.publicKey),
      sign: (message) => signBytes(payerKeys.privateKey, message),
    };
    if (!PAYER_KEYPAIR) await airdrop(payer.address);

    // The global settings, whose origin the passkeys must sign for.
    const [global] = await findGlobalPda();
    let settings = await fetchMaybeGlobal(rpc, global);
    if (!settings.exists) {
      if (!authority)
        throw new Error(
          "No global settings on this chain, and the test didn't load the program"
        );
      await send(
        authority,
        await getInitializeGlobalInstructionAsync({
          authority,
          passkeyOrigin: new TextEncoder().encode(FRESH_ORIGIN),
        })
      );
      settings = await fetchMaybeGlobal(rpc, global);
      if (!settings.exists)
        throw new Error("The global settings weren't created");
    }
    origin = new TextDecoder().decode(
      settings.data.passkeyOrigin.slice(0, settings.data.passkeyOriginLen)
    );

    // Bench's approval key: the one the settings name, from a keypair file,
    // or a new one the admin names.
    if (APPROVAL_KEYPAIR) {
      const keys = await createKeyPairFromBytes(
        new Uint8Array(JSON.parse(readFileSync(APPROVAL_KEYPAIR, "utf8")))
      );
      approvalKey = {
        address: await getAddressFromPublicKey(keys.publicKey),
        sign: (message) => signBytes(keys.privateKey, message),
      };
      if (settings.data.approvalSigner !== approvalKey.address)
        throw new Error(
          "PULL_KEYS_E2E_APPROVAL_KEYPAIR isn't the approval key this chain's settings name"
        );
      // The browser pins every payer to the one the settings name (the
      // second review's H-37), so the test's must be it.
      if (settings.data.benchPayer !== payer.address)
        throw new Error(
          "PULL_KEYS_E2E_PAYER_KEYPAIR isn't the bench_payer this chain's settings name"
        );
    } else {
      let admin = authority;
      if (!admin) {
        // Set up by another test, on a surfnet: the test takes the admin's
        // place (Global's admin sits at byte 8).
        admin = await generateKeyPairSigner();
        await airdrop(admin.address);
        const existing = await rpc
          .getAccountInfo(global, { encoding: "base64" })
          .send();
        if (!existing.value) throw new Error("The global settings are gone");
        const data = Buffer.from(existing.value.data[0], "base64");
        data.set(getAddressEncoder().encode(admin.address), 8);
        await surfnetCall(RPC!, "surfnet_setAccount", [
          global,
          {
            lamports: Number(existing.value.lamports),
            data: data.toString("hex"),
            owner: existing.value.owner,
            executable: false,
          },
        ]);
      }
      const approvalKeys = await generateKeyPair();
      approvalKey = {
        address: await getAddressFromPublicKey(approvalKeys.publicKey),
        sign: (message) => signBytes(approvalKeys.privateKey, message),
      };
      await send(
        admin,
        getSetApprovalSignerInstruction({
          admin,
          global,
          approvalSigner: approvalKey.address,
        })
      );
      // The browser pins every payer to the one the settings name (the
      // second review's H-37): the admin names the test's, which confirms
      // with its own key (step 10).
      await send(
        admin,
        getSetBenchPayerInstruction({
          admin,
          global,
          benchPayer: payer.address,
        })
      );
      const payerSigner = await createSignerFromKeyPair(payerKeys);
      await send(
        payerSigner,
        getAcceptBenchPayerInstruction({ benchPayer: payerSigner, global })
      );
      const named = await fetchMaybeGlobal(rpc, global);
      if (!named.exists || named.data.benchPayer !== payer.address)
        throw new Error("bench_payer wasn't set in the global settings");
    }

    // A new member wallet each run: it signs, but never pays.
    memberKeys = await generateKeyPair();
    member = await getAddressFromPublicKey(memberKeys.publicKey);
    [pullKeys] = await findPullKeysPda({ owner: member });
  }, TIMEOUT_MS);

  const context = async (): Promise<PullKeyTransactionContext> => ({
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer: payer.address,
    owner: member,
    lifetime: (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send())
      .value,
    estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
  });

  /** A stand-in Turnkey: the member's session holds their test key and adds only its signature. */
  const turnkey: TurnkeySigningClient = {
    getSession: async () => ({
      organizationId: "e2e-sub-organization",
      expiry: Math.floor(Date.now() / 1000) + 3600,
    }),
    fetchWallets: async () => [
      {
        accounts: [{ address: member, addressFormat: "ADDRESS_FORMAT_SOLANA" }],
      },
    ],
    signTransaction: async ({ unsignedTransaction }) => {
      const transaction = getTransactionDecoder().decode(
        hexToBytes(unsignedTransaction)
      );
      const signature = await signBytes(
        memberKeys.privateKey,
        transaction.messageBytes
      );
      return bytesToHex(
        new Uint8Array(
          getTransactionEncoder().encode({
            ...transaction,
            signatures: { ...transaction.signatures, [member]: signature },
          })
        )
      );
    },
  };

  /**
   * The member signs in "their browser" (signer.ts), then the relay's own code
   * checks, signs for bench_payer and sends. It has no member signer.
   * Cancelling a recovery needs no wallet signature.
   */
  const relay = async (transaction: string, { ownerSigns = true } = {}) => {
    const wire = ownerSigns
      ? getBase64Decoder().decode(
          await signTurnkeySolanaTransaction(turnkey, {
            expectedAddress: member,
            transaction: getBase64Encoder().encode(transaction),
          })
        )
      : transaction;
    const { signature } = await relayPullKeyTransaction(
      { memberId: "e2e-member", transaction: wire },
      {
        memberWallet: async () => member,
        benchPayer: payer,
        rpc: createRelayRpc(RPC!),
        allow: () => true,
        approvalSigner: async () => approvalKey.address,
        chainTime: chainNow,
      }
    );
    const landed = await rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    expect(landed?.version).toBe(1);
    expect(landed?.meta?.err).toBeNull();
  };

  const hex = (key: ArrayLike<number>) => bytesToHex(Uint8Array.from(key));

  async function state() {
    const account = await fetchMaybePullKeys(rpc, pullKeys);
    if (!account.exists) throw new Error("No pull keys for the member");
    const { keys, keyCount, counter, recoveryKey, recoveryStartedAt } =
      account.data;
    return {
      keys: keys.slice(0, keyCount).map(hex),
      counter,
      recovery: recoveryStartedAt === 0n ? null : hex(recoveryKey),
    };
  }

  /** The surfnet's clock (unix seconds): approvals follow it, not the device's. */
  async function chainNow(): Promise<bigint> {
    const { value } = await rpc
      .getAccountInfo(CLOCK_SYSVAR, { encoding: "base64" })
      .send();
    if (!value) throw new Error("The chain's clock can't be read");
    return Buffer.from(value.data[0], "base64").readBigInt64LE(32);
  }

  /**
   * Bench's approval of `key` as `owner`'s first key or replacement, signed
   * with the surfnet's approval key, as Bench's route answers it
   * (app/lib/server/pull-key-approval.ts, whose checks of the member's
   * sign-in passkeys its own tests hold).
   */
  async function signedApproval(
    owner: Address,
    key: Uint8Array,
    step: KeyApprovalStep
  ) {
    return signKeyApproval(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        owner,
        key,
        step,
        expiresAt: (await chainNow()) + BigInt(KEY_APPROVAL_LIFETIME),
      },
      approvalKey
    );
  }

  /** The same, as the builders take it. */
  async function benchApproval(
    owner: Address,
    key: Uint8Array,
    step: KeyApprovalStep
  ): Promise<BenchKeyApproval> {
    const approval = await signedApproval(owner, key, step);
    return {
      instructionData: Uint8Array.from(approvalInstruction(approval).data!),
    };
  }

  /**
   * A stand-in for `POST /api/pull-keys/approval` for `wallet`, whose sign-in
   * passkeys are `signInKeys()`: Bench's answer for one of them, its refusal
   * for any other key.
   */
  function approvalRoute(wallet: Address, signInKeys: () => Uint8Array[]) {
    return async (body: string): Promise<Response> => {
      const asked = JSON.parse(body) as {
        step: "first_key" | "replacement";
        key: string;
      };
      if (!signInKeys().some((key) => bytesToHex(key) === asked.key))
        return Response.json(
          {
            error: {
              code: "not_sign_in_passkey",
              message: "Bench approves only your sign-in passkey for pulls",
            },
          },
          { status: 409 }
        );
      const approval = await signedApproval(
        wallet,
        hexToBytes(asked.key),
        asked.step === "first_key"
          ? KeyApprovalStep.FirstKey
          : KeyApprovalStep.Replacement
      );
      return Response.json({
        instructionData: getBase64Decoder().decode(
          approvalInstruction(approval).data!
        ),
        expiresAt: Number(approval.expiresAt),
        signer: approval.signer,
      });
    };
  }

  /** The new key's proof: it signs for itself. */
  async function proof(key: SoftwarePasskey) {
    const expiresAt = approvalExpiry(await chainNow());
    return key.approve(
      pullKeyChallenge(BENCH_PROGRAM_ADDRESS, member, key.publicKey, expiresAt),
      expiresAt
    );
  }

  /** A registered key's approval of one key change, at the current counter unless given. */
  async function approval(
    by: SoftwarePasskey,
    action: KeyChangeAction,
    key: Uint8Array,
    counter?: bigint
  ) {
    const expiresAt = approvalExpiry(await chainNow());
    return by.approve(
      keyChangeChallenge(
        BENCH_PROGRAM_ADDRESS,
        member,
        action,
        key,
        counter ?? (await state()).counter,
        expiresAt
      ),
      expiresAt
    );
  }

  let first: SoftwarePasskey;

  test(
    "register, start recovery and cancel it",
    async () => {
      first = await createSoftwarePasskey(origin);
      const replacement = await createSoftwarePasskey(origin);

      await relay(
        await buildRegisterPullKeyTransaction(await context(), {
          key: first.publicKey,
          proof: await proof(first),
          benchApproval: await benchApproval(
            member,
            first.publicKey,
            KeyApprovalStep.FirstKey
          ),
        })
      );
      expect(await state()).toEqual({
        keys: [hex(first.publicKey)],
        counter: 0n,
        recovery: null,
      });

      await relay(
        await buildStartPullKeyRecoveryTransaction(await context(), {
          newKey: replacement.publicKey,
          proof: await proof(replacement),
          benchApproval: await benchApproval(
            member,
            replacement.publicKey,
            KeyApprovalStep.Replacement
          ),
        })
      );
      expect(await state()).toEqual({
        keys: [hex(first.publicKey)],
        counter: 1n,
        recovery: hex(replacement.publicKey),
      });

      await relay(
        await buildCancelPullKeyRecoveryTransaction(await context(), {
          approval: await approval(
            first,
            KeyChangeAction.CancelRecovery,
            replacement.publicKey
          ),
        }),
        { ownerSigns: false }
      );
      expect(await state()).toEqual({
        keys: [hex(first.publicKey)],
        counter: 2n,
        recovery: null,
      });
    },
    TIMEOUT_MS
  );

  test(
    "the program refuses a stale approval, the replacement's own approval before its 7 days, and the removed add_pull_key and remove_pull_key",
    async () => {
      // A replacement waits, so that a cancel can be approved.
      const another = await createSoftwarePasskey(origin);
      await relay(
        await buildStartPullKeyRecoveryTransaction(await context(), {
          newKey: another.publicKey,
          proof: await proof(another),
          benchApproval: await benchApproval(
            member,
            another.publicKey,
            KeyApprovalStep.Replacement
          ),
        })
      );
      const refusal = async (approvalOf: () => ReturnType<typeof approval>) => {
        const error = await buildCancelPullKeyRecoveryTransaction(
          await context(),
          { approval: await approvalOf() }
        ).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(TransactionSimulationError);
        return (error as TransactionSimulationError).logs.join("\n");
      };

      // Signed for the counter before the last change: each approval works once.
      const { counter } = await state();
      expect(
        await refusal(() =>
          approval(
            first,
            KeyChangeAction.CancelRecovery,
            another.publicKey,
            counter - 1n
          )
        )
      ).toContain("WrongPasskeyChallenge");

      // The replacement isn't the key until its 7 days have passed.
      expect(
        await refusal(() =>
          approval(another, KeyChangeAction.CancelRecovery, another.publicKey)
        )
      ).toContain("UnknownPasskey");

      // One pull key per owner since 2026-11-28: the program has neither
      // add_pull_key nor remove_pull_key.
      const [global] = await findGlobalPda();
      for (const discriminator of [
        [5, 50, 116, 85, 246, 206, 180, 138],
        [173, 191, 128, 223, 75, 95, 63, 149],
      ]) {
        const removed: Instruction = {
          programAddress: BENCH_PROGRAM_ADDRESS,
          accounts: [
            { address: member, role: AccountRole.READONLY_SIGNER },
            { address: global, role: AccountRole.READONLY },
            { address: pullKeys, role: AccountRole.WRITABLE },
            { address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY },
          ],
          data: new Uint8Array([...discriminator, ...new Uint8Array(64)]),
        };
        const { value: lifetime } = await rpc
          .getLatestBlockhash({ commitment: "confirmed" })
          .send();
        const error = await estimateResourceLimitsFactory({ rpc })(
          pipe(
            createTransactionMessage({ version: 1 }),
            (m) =>
              setTransactionMessageFeePayerSigner(
                createNoopSigner(payer.address),
                m
              ),
            (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
            (m) => appendTransactionMessageInstruction(removed, m),
            (m) => fillTransactionMessageProvisoryResourceLimits(m)
          )
        ).catch((caught: unknown) => caught);
        expect(
          String(
            (error as { context?: { logs?: string[] } })?.context?.logs ?? error
          )
        ).toContain("InstructionFallbackNotFound");
      }

      expect((await state()).counter).toBe(counter);
      // Stopped, as the next test of this wallet finds nothing waiting.
      await relay(
        await buildCancelPullKeyRecoveryTransaction(await context(), {
          approval: await approval(
            first,
            KeyChangeAction.CancelRecovery,
            another.publicKey
          ),
        }),
        { ownerSigns: false }
      );
      expect((await state()).recovery).toBeNull();
    },
    TIMEOUT_MS
  );

  test(
    "the same three changes as the Settings page makes them, with the member's sign-in passkey as the key on a device that can't create one: through its client and the relay's route",
    async () => {
      // A member of their own: nobody has set up a key for this wallet.
      const keys = await generateKeyPair();
      const wallet = await getAddressFromPublicKey(keys.publicKey);
      const session: TurnkeySigningClient = {
        getSession: async () => ({
          organizationId: "e2e-sub-organization-2",
          expiry: Math.floor(Date.now() / 1000) + 3600,
        }),
        fetchWallets: async () => [
          {
            accounts: [
              { address: wallet, addressFormat: "ADDRESS_FORMAT_SOLANA" },
            ],
          },
        ],
        signTransaction: async ({ unsignedTransaction }) => {
          const transaction = getTransactionDecoder().decode(
            hexToBytes(unsignedTransaction)
          );
          return bytesToHex(
            new Uint8Array(
              getTransactionEncoder().encode({
                ...transaction,
                signatures: {
                  ...transaction.signatures,
                  [wallet]: await signBytes(
                    keys.privateKey,
                    transaction.messageBytes
                  ),
                },
              })
            )
          );
        },
      };

      // The device: software passkeys for the settings' origin, made by the
      // test as sign-in passkeys are made at sign-in. It can't create one.
      // A prompt that names credentials signs with the first of them it
      // holds; one that names none signs with the first the device has.
      type Held = { id: Uint8Array<ArrayBuffer>; passkey: SoftwarePasskey };
      const held: Held[] = [];
      const signInPasskey = async () => {
        const made = {
          id: crypto.getRandomValues(new Uint8Array(16)),
          passkey: await createSoftwarePasskey(origin),
        };
        held.push(made);
        return made;
      };
      const offered: string[][] = [];
      const device: PasskeyDevice = {
        async approve({ challenge, allowCredentialIds }) {
          const allowed = allowCredentialIds?.map((id) => base64url(id));
          offered.push(allowed ?? []);
          const by = allowed
            ? held.find((entry) => allowed.includes(base64url(entry.id)))
            : held[0];
          if (!by) throw new Error("The device holds no such passkey");
          return {
            ...(await by.passkey.assert(challenge)),
            credentialId: by.id,
          };
        },
      };
      const existing = (entry: Held) => ({
        credentialId: entry.id,
        publicKey: entry.passkey.publicKey,
      });
      const stages: string[] = [];
      /** The members Bench's route would mail that a replacement started. */
      const told: string[] = [];
      /** The replacements Bench's route would follow after its answer: none, since each lands in the relay's time here. */
      const followed: string[] = [];
      const deps: PasskeyClientDeps = {
        device,
        onStage: (stage) => stages.push(stage),
        // The member's own browser: their Turnkey session signs.
        signTransaction: async (wire, expectedAddress) =>
          getBase64Decoder().decode(
            await signTurnkeySolanaTransaction(session, {
              expectedAddress,
              transaction: getBase64Encoder().encode(wire),
            })
          ),
        // Bench's routes, in this process: the relay's handler and its relay,
        // with no member signer on the server; and a stand-in for its
        // approval of the sign-in passkey (since 2026-11-26).
        fetch: (path, init) => {
          if (path === "/api/pull-keys/approval")
            return approvalRoute(wallet, () =>
              held.map((entry) => entry.passkey.publicKey)
            )(String(init.body));
          expect(path).toBe("/api/pull-keys/relay");
          return handleRelayRequest(
            new Request(`${origin}${path}`, {
              method: "POST",
              headers: { "content-type": "application/json", origin },
              body: String(init.body),
            }),
            {
              sameOrigin: () => true,
              // Signed up, with the terms accepted: a first key is theirs
              // to set up.
              sessionUser: async () => ({
                id: "e2e-member-2",
                xUserId: "x2",
                onboardedAt: new Date(),
              }),
              acceptedTerms: async () => true,
              isNetworkMember: async () => true,
              allow: () => true,
              devMembers: async () => null,
              replacementStarted: (memberId) => void told.push(memberId),
              replacementUnconfirmed: (memberId) =>
                void followed.push(memberId),
              relay: async () => ({
                memberWallet: async () => wallet,
                benchPayer: payer,
                rpc: createRelayRpc(RPC!),
                approvalSigner: async () => approvalKey.address,
                chainTime: chainNow,
              }),
            }
          );
        },
      };
      const config = {
        rpcUrl: RPC!,
        programId: BENCH_PROGRAM_ADDRESS,
        benchPayer: payer.address,
        rpId: new URL(origin).hostname,
        origin,
      };
      /** What the page reads before each change: the keys as the chain has them, and the sign-in passkeys as Bench lists them. */
      const reader = createPullChainReader(RPC!);
      const input = async () => ({
        config,
        wallet,
        state: await readPullKeysState(reader, BENCH_PROGRAM_ADDRESS, wallet),
        knownPasskeys: held.map(existing),
      });
      const keysNow = async () => {
        const now = (await input()).state;
        return now
          ? {
              keys: now.keys.map(hex),
              counter: now.counter,
              recovery:
                now.recoveryStartedAt === 0n ? null : hex(now.recoveryKey),
            }
          : null;
      };
      const landed = async ({ signature }: { signature: string }) => {
        const transaction = await rpc
          .getTransaction(signature as Signature, {
            commitment: "confirmed",
            encoding: "base64",
            maxSupportedTransactionVersion: 1,
          })
          .send();
        expect(transaction?.version).toBe(1);
        expect(transaction?.meta?.err).toBeNull();
      };

      expect(await keysNow()).toBeNull();
      // A change of keys before any is set up is refused here, unsent.
      await expect(
        cancelReplacement(await input(), deps)
      ).rejects.toMatchObject({ code: "not_set_up" });

      // The first key is the member's sign-in passkey (since 2026-11-26
      // Bench approves no other for it), proved in a prompt that offers it
      // alone.
      const signIn = await signInPasskey();
      await landed(
        await setUpPasskey(
          { ...(await input()), existing: existing(signIn) },
          deps
        )
      );
      expect(await keysNow()).toEqual({
        keys: [hex(signIn.passkey.publicKey)],
        counter: 0n,
        recovery: null,
      });
      expect(offered).toEqual([[base64url(signIn.id)]]);
      expect(stages).toEqual(["preparing", "signing", "confirming"]);

      // Nothing so far was a replacement.
      expect(told).toEqual([]);
      // A new sign-in passkey, as a member who lost their phone gets one,
      // replaces the key.
      const signedInAgain = await signInPasskey();
      await landed(
        await startReplacement(
          { ...(await input()), existing: existing(signedInAgain) },
          deps
        )
      );
      // Once it has landed, the route has the member told, once.
      expect(told).toEqual(["e2e-member-2"]);
      expect(await keysNow()).toEqual({
        keys: [hex(signIn.passkey.publicKey)],
        counter: 1n,
        recovery: hex(signedInAgain.passkey.publicKey),
      });

      // Stopped with the key still registered, and without the wallet: the
      // session is never asked. The prompt offers that key by name.
      stages.length = 0;
      offered.length = 0;
      await landed(
        await cancelReplacement(await input(), {
          ...deps,
          signTransaction: async () => {
            throw new Error("The wallet was asked to sign a cancellation");
          },
        })
      );
      expect(offered).toEqual([[base64url(signIn.id)]]);
      expect(stages).toEqual(["preparing", "confirming"]);
      expect(await keysNow()).toEqual({
        keys: [hex(signIn.passkey.publicKey)],
        counter: 2n,
        recovery: null,
      });
      expect(told).toEqual(["e2e-member-2"]);
      // Every change landed in the relay's time: nothing was left to follow.
      expect(followed).toEqual([]);
    },
    TIMEOUT_MS
  );
});
