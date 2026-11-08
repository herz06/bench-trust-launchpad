/**
 * 13-pull-passkey
 *
 * creator-withdrawal-model.md, Pull without warning, item 1 [VERIFY]: a real
 * passkey approval passes withdraw_all's on-chain check, and the pull still
 * fits one transaction. Runs through the devnet test program (spike/program),
 * upgraded with register_pull_key, close_pull_keys and pull_test (the pull as
 * one instruction behind the passkey check).
 *
 * The browser's clientDataJSON isn't sent: the program rebuilds it from the
 * challenge and Bench's origin, and the browser only sends a format code
 * (standard, standard + Chrome's extra member, or the raw bytes for anything
 * else). That keeps the pull inside one transaction whatever Chrome adds.
 *
 * 1. Precompile probe with a software P-256 key (simulated): the signature
 *    layout the secp256r1 precompile expects, low-S, and that it hashes the
 *    message itself.
 * 2. A config pool through launch_test, then a holder buy, so the position
 *    has SOL and fees.
 * 3. Checks with a software key registered (simulated): pull_test refuses each
 *    bad approval for its own reason; each format passes.
 * 4. The real passkey, on a local page (http://localhost:8787): created once,
 *    registered with a proof, then approving the pull, which lands.
 * 5. Replay refused; sizes (as sent, per format, and Bench's version); compute.
 *
 * PASSKEY=software runs step 4 with the software key (no browser).
 * Run: npx ts-node scripts/13-pull-passkey.ts
 */
import {
  AccountMeta,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  CollectFeeMode,
  CpAmm,
  derivePoolAuthority,
  getLiquidityDeltaFromAmountA,
  getUnClaimLpFee,
} from "@meteora-ag/cp-amm-sdk";
import {
  BENCH_DEVNET_CONFIG,
  BENCH_SPIKE_PROGRAM_ID,
  BENCH_TREASURY,
  DAMM_EVENT_AUTHORITY,
  buildLaunch,
  closePullKeysInstruction,
  consumedBy,
  fetchPullKeys,
  poolCreatorPda,
  programInfo,
  pullTestInstruction,
  registerPullKeyInstruction,
} from "../lib/benchSpike";
import {
  DAMM_V2_PROGRAM_ID,
  connectDevnet,
  loadWallets,
  solscanAccount,
  solscanTx,
} from "../lib/env";
import { tokenBalance } from "../lib/flows";
import { createTestToken, grindMint } from "../lib/mint";
import {
  Assertion,
  ClientData,
  SoftwarePasskey,
  clientDataFor,
  clientDataSuffix,
  flipS,
  pullChallenge,
  pullKeyChallenge,
  secp256r1Instruction,
  sha256,
  signedMessage,
} from "../lib/passkey";
import { PASSKEY_URL, PasskeyBridge } from "../lib/passkeyServer";
import { LiquidityChangeEvent, SwapEvent, chainTime, swap } from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  big,
  bn,
  fmtSol,
  fmtTokens,
  templateFor,
  tokensToReachMin,
} from "../lib/template";
import {
  Ctx,
  DEFAULT_CU_LIMIT,
  TX_SIZE_LIMIT,
  compileMessage,
  createLookupTable,
  findEvent,
  messageStats,
  sendIxs,
  simulateIxs,
  topUp,
} from "../lib/tx";

const PRESALE = 10_000_000n; // 0.01 SOL
/** A holder buy after the launch, so the position has SOL and fees to pull. */
const HOLDER_BUY = 50_000_000n; // 0.05 SOL
/** Stand-in for Jito's tip, paid by Bench's payer (the real tip account stays out of lookup tables). */
const TIP_LAMPORTS = 10_000;
/** The browser sets expires_at about 2 minutes ahead (the program allows at most 300 s). */
const APPROVAL_SECONDS = 120n;
/** How long the script waits for you at each passkey step on the page. */
const USER_TIMEOUT_MS = 30 * 60_000;
const V1_SIZE_LIMIT = 4096;
const ACCOUNT_LIMIT = 64;
/** pull_test's secp256r1 check sits at index 3: compute budget (2), WSOL account, then the check. */
const SECP_INDEX = 3;
/** A member no browser is known to add: only the Raw format covers it. */
const UNKNOWN_MEMBER = `,"topOrigin":"http://localhost:9999"`;
const UPGRADE_AUTHORITY = new PublicKey(
  "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B"
);
const PID = BENCH_SPIKE_PROGRAM_ID;

interface PullPlan {
  unclaimed: bigint;
  removeMinA: bigint;
  removeMinB: bigint;
  removedB: bigint;
  restartTokens: bigint;
  restartLiquidity: bigint;
}

/** Anchor's error name in simulation logs ("Error Code: <Name>"), else the raw error. */
function reasonOf(sim: { err: unknown; logs: string[] }): string {
  for (const l of sim.logs) {
    const m = l.match(/Error Code: (\w+)/);
    if (m) return m[1];
  }
  return JSON.stringify(sim.err);
}

const formatName = (c: ClientData) =>
  c.kind === "raw" ? `raw (${c.suffix.length} bytes)` : c.kind;

const writable = (pubkey: PublicKey): AccountMeta => ({
  pubkey,
  isSigner: false,
  isWritable: true,
});
const readonly = (pubkey: PublicKey): AccountMeta => ({
  pubkey,
  isSigner: false,
  isWritable: false,
});

run(async () => {
  const report = new Report("13-pull-passkey");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  const owner = w.owner.publicKey;
  const useBrowser = process.env.PASSKEY !== "software";
  await topUp(ctx, owner, 0.3 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.15 * LAMPORTS_PER_SOL, "fund holder");
  await topUp(
    ctx,
    w.outsider.publicKey,
    0.01 * LAMPORTS_PER_SOL,
    "fund the tip stand-in"
  );

  // ------------------------------------------------------------ setup
  const program = await programInfo(ctx, PID);
  report.check(
    "setup",
    "the upgraded test program is deployed",
    program.executable && program.authority?.equals(UPGRADE_AUTHORITY) === true,
    `${solscanAccount(PID)}: last deployed in slot ${program.slot}, upgrade authority ${program.authority?.toBase58() ?? "none"}`
  );
  // Placeholders for Bench's own fixed accounts, for the size estimate of its withdraw_all.
  const benchGlobal = Keypair.generate().publicKey;
  const positionAuthority = Keypair.generate().publicKey;
  const table = await createLookupTable(
    ctx,
    [
      DAMM_V2_PROGRAM_ID,
      derivePoolAuthority(),
      DAMM_EVENT_AUTHORITY,
      TOKEN_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SystemProgram.programId,
      NATIVE_MINT,
      BENCH_DEVNET_CONFIG,
      poolCreatorPda(),
      SYSVAR_INSTRUCTIONS_PUBKEY,
      BENCH_TREASURY,
      benchGlobal,
      positionAuthority,
    ],
    "shared table"
  );

  // ------------------------------------------------------ 1. precompile probe
  const sw = new SoftwarePasskey();
  const probeMessage = Buffer.from("bench secp256r1 probe");
  const probeSignature = sw.sign(probeMessage);
  const probe = (signature: Buffer, message: Buffer) =>
    simulateIxs(
      connection,
      [secp256r1Instruction({ publicKey: sw.publicKey, signature, message })],
      [ctx.payer]
    );
  const good = await probe(probeSignature, probeMessage);
  report.check(
    "precompile",
    "accepts r‖s (big-endian, low-S) over the message bytes",
    good.err === null,
    good.err === null
      ? "a software P-256 signature as 64 bytes r‖s, with the message as given"
      : `rejected: ${JSON.stringify(good.err)}`
  );
  const high = await probe(flipS(probeSignature), probeMessage);
  report.check(
    "precompile",
    "rejects the same signature with high S",
    high.err !== null,
    high.err !== null
      ? `rejected: ${JSON.stringify(high.err)}; the client must normalize WebAuthn signatures to low-S`
      : "ACCEPTED"
  );
  const digest = await probe(probeSignature, sha256(probeMessage));
  report.check(
    "precompile",
    "hashes the message itself (SHA-256)",
    digest.err !== null,
    digest.err !== null
      ? "with SHA-256(message) as the message, the same signature fails: the precompile hashes, so pass authenticatorData ‖ SHA-256(clientDataJSON) unhashed"
      : "ACCEPTED: the precompile does not hash"
  );
  if (good.err !== null) {
    report.finish();
    return;
  }

  // ------------------------------------------------------------- 2. pool
  const token = await createTestToken(ctx, {
    mint: grindMint().keypair,
    recipient: owner,
    supply: t.supply,
    label: "pool: create mint",
  });
  const mint = token.mint;
  const l = buildLaunch(ctx, w, t, mint, { presale: PRESALE, anchor: true });
  const launched = await sendIxs(
    ctx,
    l.ixs,
    [ctx.payer, w.owner, l.nft],
    "pool: launch through the config",
    { lookupTables: [table] }
  );
  const presale = findEvent(launched, "EvtSwap2") as SwapEvent;
  // The presale tokens belong to the depositors (not part of the restart).
  const holderAta = getAssociatedTokenAddressSync(mint, w.holder.publicKey);
  await sendIxs(
    ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.payer.publicKey,
        holderAta,
        w.holder.publicKey,
        mint
      ),
      createTransferInstruction(
        l.accounts.ownerTokenA,
        holderAta,
        owner,
        big(presale.swapResult.outputAmount)
      ),
    ],
    [ctx.payer, w.owner],
    "presale tokens to the depositors"
  );
  await swap(ctx, {
    pool: l.accounts.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(HOLDER_BUY),
    label: "holder buy",
  });
  report.info(
    "pull",
    "pool ready",
    `${solscanAccount(l.accounts.pool)}: launched through the config (${fmtSol(PRESALE)} presale, 1e-4 anchor), then a ${fmtSol(HOLDER_BUY)} holder buy`
  );

  // -------------------------------------------------------------- helpers
  const expiry = async () => BigInt(await chainTime(ctx)) + APPROVAL_SECONDS;
  const now = async () => BigInt(await chainTime(ctx));

  async function resetPullKeys() {
    if (await fetchPullKeys(ctx, owner)) {
      await sendIxs(
        ctx,
        [closePullKeysInstruction({ payer: ctx.payer.publicKey, owner })],
        [ctx.payer],
        "reset the owner's pull keys"
      );
    }
  }

  const registerIxs = (
    key: Buffer,
    proof: Assertion,
    expiresAt: bigint,
    challenge: Buffer
  ) => [
    secp256r1Instruction({
      publicKey: proof.publicKey,
      signature: proof.signature,
      message: signedMessage(proof),
    }),
    registerPullKeyInstruction({
      payer: ctx.payer.publicKey,
      owner,
      key,
      expiresAt,
      clientData: clientDataFor(proof.clientDataJSON, challenge),
    }),
  ];

  async function pullPlan(): Promise<PullPlan> {
    const s = await ctx.cpAmm.fetchPoolState(l.accounts.pool);
    const position = await ctx.cpAmm.fetchPositionState(l.accounts.position);
    const wq = ctx.cpAmm.getWithdrawQuote({
      liquidityDelta: position.unlockedLiquidity,
      minSqrtPrice: s.sqrtMinPrice,
      maxSqrtPrice: s.sqrtMaxPrice,
      sqrtPrice: s.sqrtPrice,
      collectFeeMode: s.collectFeeMode,
      tokenAAmount: s.tokenAAmount,
      tokenBAmount: s.tokenBAmount,
      liquidity: s.liquidity,
    });
    const needed = tokensToReachMin(l.anchor, t.sqrtMinPrice, big(s.sqrtPrice));
    const vaultAfterRemove =
      (await tokenBalance(ctx, l.accounts.ownerTokenA)) + big(wq.outAmountA);
    // The drop uses `needed` + 1 tokens; keep a small margin (as in script 10).
    const restartTokens = vaultAfterRemove - needed - 12n;
    return {
      unclaimed: big(getUnClaimLpFee(s, position).feeTokenB),
      removeMinA: (big(wq.outAmountA) * 99n) / 100n,
      removeMinB: (big(wq.outAmountB) * 99n) / 100n,
      removedB: big(wq.outAmountB),
      restartTokens,
      restartLiquidity: big(
        getLiquidityDeltaFromAmountA(
          bn(restartTokens),
          bn(t.sqrtMinPrice),
          bn(t.sqrtMaxPrice),
          CollectFeeMode.OnlyB
        )
      ),
    };
  }

  /** WSOL account, the secp256r1 check, pull_test, the tip stand-in. */
  function pullIxs(
    plan: PullPlan,
    approval: Assertion,
    expiresAt: bigint,
    clientData: ClientData,
    opts: {
      secp?: TransactionInstruction | null;
      between?: TransactionInstruction[];
      extraKeys?: AccountMeta[];
    } = {}
  ): TransactionInstruction[] {
    const pull = pullTestInstruction({
      payer: ctx.payer.publicKey,
      owner,
      mint,
      accounts: l.accounts,
      params: {
        expiresAt,
        clientData,
        removeMinA: plan.removeMinA,
        removeMinB: plan.removeMinB,
        restartLiquidity: plan.restartLiquidity,
        restartMaxA: plan.restartTokens,
      },
    });
    if (opts.extraKeys) pull.keys.push(...opts.extraKeys);
    const secp =
      opts.secp === undefined
        ? secp256r1Instruction({
            publicKey: approval.publicKey,
            signature: approval.signature,
            message: signedMessage(approval),
          })
        : opts.secp;
    return [
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        l.accounts.ownerWsol,
        owner,
        NATIVE_MINT
      ),
      ...(secp ? [secp] : []),
      ...(opts.between ?? []),
      pull,
      SystemProgram.transfer({
        fromPubkey: ctx.payer.publicKey,
        toPubkey: w.outsider.publicKey,
        lamports: TIP_LAMPORTS,
      }),
    ];
  }

  // ---------------------------------- 3. checks with a software key registered
  await resetPullKeys();
  {
    const other = new SoftwarePasskey();
    const expiresAt = await expiry();
    const challenge = pullKeyChallenge(PID, owner, sw.publicKey, expiresAt);
    const sim = await simulateIxs(
      connection,
      registerIxs(sw.publicKey, other.assert(challenge), expiresAt, challenge),
      [ctx.payer, w.owner],
      { lookupTables: [table] }
    );
    report.check(
      "pull passkey",
      "refused: registering a key with a proof by another key",
      sim.err !== null && reasonOf(sim) === "WrongPasskey",
      reasonOf(sim)
    );
  }
  {
    const expiresAt = await expiry();
    const challenge = pullKeyChallenge(PID, owner, sw.publicKey, expiresAt);
    await sendIxs(
      ctx,
      registerIxs(sw.publicKey, sw.assert(challenge), expiresAt, challenge),
      [ctx.payer, w.owner],
      "register the software key",
      { lookupTables: [table] }
    );
  }
  const plan0 = await pullPlan();
  /** A software approval of pull `counter` and the format code for it. */
  const approve = (
    counter: bigint,
    expiresAt: bigint,
    opts: {
      signer?: SoftwarePasskey;
      flags?: number;
      mint?: PublicKey;
      extraMember?: boolean;
      extra?: string;
    } = {}
  ) => {
    const challenge = pullChallenge(PID, opts.mint ?? mint, counter, expiresAt);
    const a = (opts.signer ?? sw).assert(challenge, {
      flags: opts.flags,
      extraMember: opts.extraMember,
      extra: opts.extra,
    });
    return {
      a,
      challenge,
      clientData: clientDataFor(a.clientDataJSON, challenge),
    };
  };
  const negatives: {
    name: string;
    expect: string;
    build: () => Promise<TransactionInstruction[]>;
  }[] = [
    {
      name: "an approval for the next pull (counter + 1)",
      expect: "WrongPasskeyChallenge",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(1n, e);
        return pullIxs(plan0, a, e, clientData);
      },
    },
    {
      name: "an approval for another token",
      expect: "WrongPasskeyChallenge",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e, {
          mint: Keypair.generate().publicKey,
        });
        return pullIxs(plan0, a, e, clientData);
      },
    },
    {
      name: "a format code that doesn't match what was signed",
      expect: "WrongPasskeyChallenge",
      build: async () => {
        const e = await expiry();
        const { a } = approve(0n, e, { extraMember: true });
        return pullIxs(plan0, a, e, { kind: "standard" });
      },
    },
    {
      name: "client data from another site",
      expect: "WrongClientData",
      build: async () => {
        const e = await expiry();
        const challenge = pullChallenge(PID, mint, 0n, e);
        const a = sw.assert(challenge, { origin: "https://evil.test" });
        return pullIxs(plan0, a, e, {
          kind: "raw",
          suffix: clientDataSuffix(a.clientDataJSON, challenge),
        });
      },
    },
    {
      name: "an expired approval",
      expect: "ApprovalExpired",
      build: async () => {
        const e = (await now()) - 30n;
        const { a, clientData } = approve(0n, e);
        return pullIxs(plan0, a, e, clientData);
      },
    },
    {
      name: "an approval valid for 10 minutes",
      expect: "ApprovalTooLong",
      build: async () => {
        const e = (await now()) + 600n;
        const { a, clientData } = approve(0n, e);
        return pullIxs(plan0, a, e, clientData);
      },
    },
    {
      name: "no user verification (UV flag missing)",
      expect: "PasskeyNotVerified",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e, { flags: 0x01 });
        return pullIxs(plan0, a, e, clientData);
      },
    },
    {
      name: "an unregistered passkey",
      expect: "UnknownPasskey",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e, {
          signer: new SoftwarePasskey(),
        });
        return pullIxs(plan0, a, e, clientData);
      },
    },
    {
      name: "the check not directly before pull_test",
      expect: "MissingPasskeySignature",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e);
        return pullIxs(plan0, a, e, clientData, {
          between: [
            SystemProgram.transfer({
              fromPubkey: ctx.payer.publicKey,
              toPubkey: owner,
              lamports: 1,
            }),
          ],
        });
      },
    },
    {
      name: "no secp256r1 check at all",
      expect: "MissingPasskeySignature",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e);
        return pullIxs(plan0, a, e, clientData, { secp: null });
      },
    },
    {
      name: "two signatures in the check",
      expect: "BadPasskeySignature",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e);
        return pullIxs(plan0, a, e, clientData, {
          secp: secp256r1Instruction(
            {
              publicKey: a.publicKey,
              signature: a.signature,
              message: signedMessage(a),
            },
            { signatures: 2 }
          ),
        });
      },
    },
    {
      name: "offsets pointing at the check by index instead of 0xFFFF",
      expect: "BadPasskeySignature",
      build: async () => {
        const e = await expiry();
        const { a, clientData } = approve(0n, e);
        return pullIxs(plan0, a, e, clientData, {
          secp: secp256r1Instruction(
            {
              publicKey: a.publicKey,
              signature: a.signature,
              message: signedMessage(a),
            },
            { instructionIndex: SECP_INDEX }
          ),
        });
      },
    },
  ];
  for (const n of negatives) {
    const sim = await simulateIxs(
      connection,
      await n.build(),
      [ctx.payer, w.owner],
      { lookupTables: [table] }
    );
    const reason = reasonOf(sim);
    report.check(
      "pull passkey",
      `refused: ${n.name}`,
      sim.err !== null && reason === n.expect,
      sim.err === null
        ? "ACCEPTED"
        : reason === n.expect
          ? reason
          : `${reason} (expected ${n.expect})`
    );
  }
  {
    const e = await expiry();
    const { a, clientData } = approve(0n, e);
    const sim = await simulateIxs(
      connection,
      pullIxs(plan0, a, e, clientData, {
        secp: secp256r1Instruction({
          publicKey: a.publicKey,
          signature: flipS(a.signature),
          message: signedMessage(a),
        }),
      }),
      [ctx.payer, w.owner],
      { lookupTables: [table] }
    );
    report.check(
      "pull passkey",
      "refused: a high-S signature (by the precompile itself)",
      sim.err !== null && JSON.stringify(sim.err).includes(`[${SECP_INDEX},`),
      JSON.stringify(sim.err)
    );
  }
  // Each format passes, and the whole pull runs (simulated).
  const formats = [
    { name: "standard", opts: {} },
    { name: "Chrome's extra member", opts: { extraMember: true } },
    { name: "an unknown member", opts: { extra: UNKNOWN_MEMBER } },
  ];
  for (const f of formats) {
    const e = await expiry();
    const { a, clientData } = approve(0n, e, f.opts);
    const sim = await simulateIxs(
      connection,
      pullIxs(plan0, a, e, clientData),
      [ctx.payer, w.owner],
      { lookupTables: [table] }
    );
    report.check(
      "pull passkey",
      `passes: ${f.name}, sent as ${formatName(clientData)}`,
      sim.err === null,
      sim.err === null
        ? `the whole pull runs (simulated): ${sim.unitsConsumed} CU, ${sim.sizeBytes} bytes`
        : `${reasonOf(sim)}: ${sim.logs.slice(-6).join(" | ")}`
    );
    if (sim.err !== null) {
      report.finish();
      return;
    }
  }

  // ------------------------------------------------- 4. the real passkey
  const bridge = useBrowser ? new PasskeyBridge() : null;
  try {
    let key = sw.publicKey;
    let signer: (make: () => Promise<Buffer>) => Promise<Assertion> = async (
      make
    ) => sw.assert(await make());
    if (bridge) {
      await bridge.start();
      bridge.open();
      if (!bridge.credential) {
        console.log("Waiting for you to create the passkey on the page…");
        await bridge.createCredential(USER_TIMEOUT_MS);
        report.info(
          "pull passkey",
          "passkey created",
          "a new ES256 passkey for localhost (its public data is in spike/.keys/passkey.json)"
        );
      }
      key = Buffer.from(bridge.credential!.publicKey, "hex");
      signer = (make) => bridge.approve("pull", make, USER_TIMEOUT_MS);
      await resetPullKeys();
      let regExpires = 0n;
      let regChallenge: Buffer = Buffer.alloc(0);
      console.log(
        `Waiting for you to approve the registration on ${PASSKEY_URL}…`
      );
      const proof = await bridge.approve(
        "registration",
        async () => {
          regExpires = await expiry();
          regChallenge = pullKeyChallenge(PID, owner, key, regExpires);
          return regChallenge;
        },
        USER_TIMEOUT_MS
      );
      console.log(`registration clientDataJSON: ${proof.clientDataJSON}`);
      const registered = await sendIxs(
        ctx,
        registerIxs(key, proof, regExpires, regChallenge),
        [ctx.payer, w.owner],
        "register the real passkey",
        { lookupTables: [table] }
      );
      const keys = await fetchPullKeys(ctx, owner);
      report.check(
        "pull passkey",
        "the real passkey registers with its proof",
        keys?.keys.length === 1 &&
          keys.keys[0].equals(key) &&
          keys.pullCounter === 0n,
        `${solscanTx(registered.signature)}: authenticator data ${proof.authenticatorData.length} bytes, flags 0x${proof.authenticatorData[32].toString(16).padStart(2, "0")}, clientDataJSON ${proof.clientDataJSON.length} bytes, sent as ${formatName(clientDataFor(proof.clientDataJSON, regChallenge))}`
      );
    } else {
      report.info(
        "pull passkey",
        "software mode",
        "PASSKEY=software: the pull below is approved by the software key, not a real passkey"
      );
    }

    // The pull, approved with the passkey.
    const plan = await pullPlan();
    const counter = (await fetchPullKeys(ctx, owner))!.pullCounter;
    let expiresAt = 0n;
    let challenge: Buffer = Buffer.alloc(0);
    if (bridge)
      console.log(`Waiting for you to approve the pull on ${PASSKEY_URL}…`);
    const approval = await signer(async () => {
      expiresAt = await expiry();
      challenge = pullChallenge(PID, mint, counter, expiresAt);
      return challenge;
    });
    console.log(`pull clientDataJSON: ${approval.clientDataJSON}`);
    const clientData = clientDataFor(approval.clientDataJSON, challenge);
    const ixs = pullIxs(plan, approval, expiresAt, clientData);
    const sizes = {
      withTable: messageStats(
        compileMessage(ctx.payer.publicKey, ixs, { lookupTables: [table] })
      ),
      inline: messageStats(compileMessage(ctx.payer.publicKey, ixs)),
    };
    const ownerBefore = await connection.getBalance(owner, "confirmed");
    const benchBefore = await connection.getBalance(
      BENCH_TREASURY,
      "confirmed"
    );
    const sent = await sendIxs(
      ctx,
      ixs,
      [ctx.payer, w.owner],
      `the pull, approved with the ${bridge ? "real" : "software"} passkey`,
      { lookupTables: [table] }
    );
    const ownerAfter = await connection.getBalance(owner, "confirmed");
    const benchAfter = await connection.getBalance(BENCH_TREASURY, "confirmed");
    const claimEv = findEvent(sent, "EvtClaimPositionFee");
    const [removed, added] = sent.events
      .filter((e) => e.name.toLowerCase() === "evtliquiditychange")
      .map((e) => e.data as LiquidityChangeEvent);
    const drop = (findEvent(sent, "EvtSwap2") as SwapEvent).swapResult;
    const after = await ctx.cpAmm.fetchPoolState(l.accounts.pool);
    const pos = await ctx.cpAmm.fetchPositionState(l.accounts.position);
    const keysAfter = await fetchPullKeys(ctx, owner);
    const claimed = big(claimEv.feeBClaimed);
    const benchShare = claimed - claimed / 2n;
    report.check(
      "pull passkey",
      `a ${bridge ? "real" : "software"} passkey approval passes the on-chain check, and the pull lands`,
      keysAfter?.pullCounter === counter + 1n,
      `${solscanTx(sent.signature)}: sent as ${formatName(clientData)}; the pull counter moved from ${counter} to ${keysAfter?.pullCounter}`
    );
    report.check(
      "pull",
      "fees, removal, drop to P_min and restart in one instruction",
      claimed === plan.unclaimed &&
        claimEv.feeAClaimed.isZero() &&
        big(removed.tokenBAmount) === plan.removedB &&
        big(after.sqrtPrice) === t.sqrtMinPrice &&
        added.tokenBAmount.isZero() &&
        big(pos.unlockedLiquidity) === plan.restartLiquidity &&
        big(pos.permanentLockedLiquidity) === l.anchor,
      `claimed ${fmtSol(claimed)}, removed ${fmtSol(removed.tokenBAmount)} + ${fmtTokens(removed.tokenAAmount)}, the drop sold ${fmtTokens(drop.includedFeeInputAmount)} for ${fmtSol(drop.outputAmount)} and reached P_min, the restart put ${fmtTokens(added.tokenAAmount)} back token-only; the 1e-4 anchor stayed`
    );
    report.check(
      "pull",
      "the owner gets native SOL, Bench half the fees",
      BigInt(ownerAfter - ownerBefore) ===
        big(removed.tokenBAmount) + big(drop.outputAmount) + claimed / 2n &&
        BigInt(benchAfter - benchBefore) === benchShare,
      `owner +${fmtSol(ownerAfter - ownerBefore)} (position SOL + drop SOL + half the fees), Bench +${fmtSol(benchAfter - benchBefore)}`
    );

    // ------------------------------------------ 5. replay, sizes, compute
    const replay = await simulateIxs(connection, ixs, [ctx.payer, w.owner], {
      lookupTables: [table],
    });
    report.check(
      "pull passkey",
      "refused: the same approval again (replay)",
      replay.err !== null && reasonOf(replay) === "WrongPasskeyChallenge",
      reasonOf(replay)
    );

    // Sizes per format: the same pull with each kind of client data.
    const sizeOf = (c: ClientData, extraKeys?: AccountMeta[]) =>
      messageStats(
        compileMessage(
          ctx.payer.publicKey,
          pullIxs(plan, approval, expiresAt, c, { extraKeys }),
          { lookupTables: [table] }
        )
      );
    // Bench's withdraw_all also takes its token state (own address) and two fixed accounts (in the table).
    const benchExtra = [
      writable(Keypair.generate().publicKey),
      readonly(benchGlobal),
      readonly(positionAuthority),
    ];
    const coded = sizeOf({ kind: "standard" });
    const codedChrome = sizeOf({ kind: "chromeExtra" });
    const benchCoded = sizeOf({ kind: "standard" }, benchExtra);
    const rawChrome = approve(0n, expiresAt, { extraMember: true });
    const rawChromeSize = sizeOf(
      {
        kind: "raw",
        suffix: clientDataSuffix(
          rawChrome.a.clientDataJSON,
          rawChrome.challenge
        ),
      },
      benchExtra
    );
    report.measure(
      "pull",
      "size of the pull with the passkey check",
      `sent: ${sent.sizeBytes} bytes as v0 with the shared table (${sizes.withTable.totalAccounts} accounts, ${sizes.withTable.signatures} signatures), ${sizes.inline.sizeBytes} all inline. The ${bridge ? "browser's" : "software"} clientDataJSON: ${approval.clientDataJSON.length} bytes, sent as ${formatName(clientData)}; authenticator data ${approval.authenticatorData.length} bytes`
    );
    report.check(
      "pull",
      "fits one v0 transaction as sent",
      sent.sizeBytes <= TX_SIZE_LIMIT &&
        sizes.withTable.totalAccounts <= ACCOUNT_LIMIT,
      `${sent.sizeBytes} of ${TX_SIZE_LIMIT} bytes`
    );
    report.check(
      "pull",
      "with a format code, Chrome's extra member costs no bytes",
      coded.sizeBytes === codedChrome.sizeBytes &&
        coded.sizeBytes <= TX_SIZE_LIMIT,
      `${coded.sizeBytes} bytes for standard and for Chrome's variant alike, of ${TX_SIZE_LIMIT}`
    );
    report.check(
      "pull",
      "Bench's withdraw_all with the passkey check fits (estimate)",
      benchCoded.sizeBytes <= TX_SIZE_LIMIT &&
        benchCoded.totalAccounts <= ACCOUNT_LIMIT,
      `${benchCoded.sizeBytes} of ${TX_SIZE_LIMIT} bytes, ${TX_SIZE_LIMIT - benchCoded.sizeBytes} to spare (pull_test's accounts plus Bench's token state, global settings and position authority); v1 would allow ${V1_SIZE_LIMIT}`
    );
    report.measure(
      "pull",
      "the raw fallback",
      `a format no code covers is sent in full: Chrome's member sent that way would make Bench's version ${rawChromeSize.sizeBytes} bytes. An unknown format fits only if it's short; otherwise the browser asks for the approval again`
    );
    report.measure(
      "pull",
      "compute",
      `pull_test: ${consumedBy(sent, PID).toLocaleString("en-US")} CU (passkey check, 4 DAMM v2 CPIs, unwrap, fee split); whole transaction ${sent.computeUnits.toLocaleString("en-US")} of ${DEFAULT_CU_LIMIT.toLocaleString("en-US")}`
    );

    report.finish({
      pool: l.accounts.pool,
      mint,
      table: table.key,
      passkey: { real: Boolean(bridge), publicKey: key.toString("hex") },
      approval: {
        authenticatorData: approval.authenticatorData.toString("hex"),
        clientDataJSON: approval.clientDataJSON.toString(),
        format: formatName(clientData),
      },
      pull: {
        signature: sent.signature,
        sizeBytes: sent.sizeBytes,
        sizes,
        coded,
        codedChrome,
        benchCoded,
        rawChromeSize,
        computeUnits: {
          pullTest: consumedBy(sent, PID),
          transaction: sent.computeUnits,
        },
      },
    });
  } finally {
    bridge?.stop();
  }
});
