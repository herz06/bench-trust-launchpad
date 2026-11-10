/**
 * 16-jito-private-path
 *
 * The pull's private submission (docs/creator-withdrawal-model.md, Pull
 * without warning, item 5), checked on mainnet: Jito runs only there and on
 * testnet. Nothing of Bench's is touched. The stand-in is a 1-lamport
 * transfer from the test wallet to itself, naming a `jitodontfront` account,
 * with the Jito tip in the same transaction, sent as a bundle of one.
 *
 * 1. Jito's tip accounts and the current tip floor.
 * 2. The stand-in as a version 1 transaction: does the RPC simulate it, does
 *    Jito's bundle endpoint take it, does it land?
 * 3. The same as a version 0 transaction, for comparison.
 * 4. A bundle that can't land (it moves more than the wallet holds): nothing
 *    of it reaches the chain.
 * 5. The leader schedule: which of the coming leaders run Jito, and which
 *    validator produced the slot each stand-in landed in.
 *
 * The RPC endpoint and the keypair come from the environment and are never
 * printed or written to the results.
 *
 * Run from the repository root (it uses the app's @solana/kit, which builds
 * version 1 transactions; the spike's web3.js can't):
 *   JITO_TEST_RPC_URL=<mainnet rpc> node --experimental-transform-types \
 *     spike/scripts/16-jito-private-path.ts [--only v1|v0|unlandable|leaders]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairFromBytes,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";

const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** Any address starting with `jitodontfront`; it needn't exist (Jito's docs). */
const DONT_FRONT = "jitodontfront111111111111111111111111111111" as Address;
const BLOCK_ENGINE = "https://mainnet.block-engine.jito.wtf";
const TIP_FLOOR_URL = "https://bundles.jito.wtf/api/v1/bundles/tip_floor";
const JITO_VALIDATORS_URL =
  "https://kobe.mainnet.jito.network/api/v1/validators";
/** The eight tip accounts in Jito's documentation (docs.jito.wtf, 2026-11-10). */
const DOCUMENTED_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];
/** Jito's minimum is 1,000 lamports; the cap keeps a wrong floor reading cheap. */
const MIN_TIP = 1_000n;
const MAX_TIP = 20_000n;
/**
 * A wallet without data must keep its rent minimum or hold nothing at all.
 * Mainnet's is 650,240 lamports (2026-11-10); the check ran with this higher
 * floor, which only asks for a little more in the test wallet.
 */
const RENT_MINIMUM = 890_880n;
const BASE_FEE = 5_000n;
/** Jito's default limit is one request a second per IP and region. */
const JITO_PAUSE_MS = 1_200;

const RPC_URL = process.env.JITO_TEST_RPC_URL;
const KEYPAIR_PATH =
  process.env.JITO_TEST_KEYPAIR ??
  path.join(os.homedir(), ".config/bench/mainnet-jito-test-keypair.json");
// Next to this script, however it is run (the spike's own type check is
// CommonJS, which has no import.meta).
const RESULTS_FILE = path.resolve(
  path.dirname(process.argv[1]),
  "../results/16-jito-private-path.json"
);

type Status = "PASS" | "FAIL" | "MEASURED" | "INFO";
const entries: {
  item: string;
  check: string;
  status: Status;
  detail: string;
  data?: unknown;
}[] = [];

/** Nothing printed or saved may carry the endpoint or its key. */
function redact(text: string): string {
  let out = text;
  if (RPC_URL) out = out.split(RPC_URL).join("<rpc>");
  return out
    .replace(/https?:\/\/[^\s"']*[?&](api[-_]?key|token)=[^\s"']*/gi, "<rpc>")
    .replace(/(api[-_]?key|token)=[^&\s"']+/gi, "$1=<redacted>");
}

function record(
  status: Status,
  item: string,
  check: string,
  detail: string,
  data?: unknown
): void {
  const entry = { item, check, status, detail: redact(detail), data };
  entries.push(entry);
  console.log(`${status.padEnd(8)} [${item}] ${check}: ${entry.detail}`);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

let lastJitoCall = 0;
async function jito(pathname: string, method: string, params: unknown[]) {
  const wait = lastJitoCall + JITO_PAUSE_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastJitoCall = Date.now();
  const response = await fetch(`${BLOCK_ENGINE}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  let body: { result?: unknown; error?: { code?: number; message?: string } };
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: { message: text.slice(0, 300) } };
  }
  return { http: response.status, ...body };
}

function transferInstruction(
  from: Address,
  to: Address,
  lamports: bigint,
  extra: Address[] = []
): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.WRITABLE },
      // Read-only, as Jito recommends for the marker.
      ...extra.map((address) => ({ address, role: AccountRole.READONLY })),
    ],
    data,
  };
}

/** Set once the run has reached mainnet with the test wallet: only then are its results worth saving. */
let started = false;

async function main(): Promise<void> {
  if (!RPC_URL) throw new Error("Set JITO_TEST_RPC_URL to a mainnet RPC");
  const only = process.argv.includes("--only")
    ? process.argv[process.argv.indexOf("--only") + 1]
    : undefined;
  const wants = (step: string) => only === undefined || only === step;

  const rpc = createSolanaRpc(RPC_URL);
  const genesis = await rpc.getGenesisHash().send();
  if (genesis !== MAINNET_GENESIS_HASH)
    throw new Error(`The RPC is not mainnet (genesis ${genesis})`);

  const secret = new Uint8Array(
    JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf8")) as number[]
  );
  const keyPair = await createKeyPairFromBytes(secret);
  const wallet = await getAddressFromPublicKey(keyPair.publicKey);
  started = true;
  const balance = async () =>
    (await rpc.getBalance(wallet, { commitment: "confirmed" }).send()).value;
  const startBalance = await balance();
  record(
    "INFO",
    "setup",
    "test wallet",
    `${wallet} holds ${startBalance} lamports`
  );

  // 1. Tip accounts and the tip floor.
  const tipAccounts = await jito(
    "/api/v1/getTipAccounts",
    "getTipAccounts",
    []
  );
  const listed = Array.isArray(tipAccounts.result)
    ? (tipAccounts.result as string[])
    : [];
  record(
    listed.length === 8 &&
      listed.every((a) => DOCUMENTED_TIP_ACCOUNTS.includes(a))
      ? "PASS"
      : "FAIL",
    "tip",
    "tip accounts",
    listed.length
      ? `${listed.length} from getTipAccounts, ${listed.filter((a) => DOCUMENTED_TIP_ACCOUNTS.includes(a)).length} of them the documented ones`
      : `getTipAccounts answered HTTP ${tipAccounts.http}: ${tipAccounts.error?.message ?? "no result"}`,
    listed
  );
  const tipAccount = (listed[0] ?? DOCUMENTED_TIP_ACCOUNTS[0]) as Address;

  let tip = 10_000n;
  try {
    const floor = (await (await fetch(TIP_FLOOR_URL)).json()) as Record<
      string,
      number
    >[];
    const row = floor[0] ?? {};
    const lamports = (sol: number | undefined) =>
      sol === undefined ? null : Math.round(sol * 1e9);
    const p50 = lamports(row.landed_tips_50th_percentile);
    const p75 = lamports(row.landed_tips_75th_percentile);
    record(
      "MEASURED",
      "tip",
      "tip floor",
      `landed tips: 25th ${lamports(row.landed_tips_25th_percentile)}, 50th ${p50}, 75th ${p75}, 95th ${lamports(row.landed_tips_95th_percentile)} lamports`,
      row
    );
    // The 95th percentile of landed tips: a stand-in that doesn't land says
    // nothing about the format.
    const p95 = lamports(row.landed_tips_95th_percentile);
    if (p95 !== null) tip = BigInt(p95);
  } catch (error) {
    record("INFO", "tip", "tip floor", `not read: ${String(error)}`);
  }
  if (tip < MIN_TIP) tip = MIN_TIP;
  if (tip > MAX_TIP) tip = MAX_TIP;
  record("INFO", "tip", "tip used", `${tip} lamports per stand-in`);

  /** Builds and signs the stand-in; `amount` is what it moves to itself. */
  async function standIn(version: 0 | 1, amount: bigint) {
    const { value: lifetime } = await rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    const instructions = [
      transferInstruction(wallet, wallet, amount, [DONT_FRONT]),
      transferInstruction(wallet, tipAccount, tip),
    ];
    const base = pipe(
      createTransactionMessage({ version }),
      (m) => setTransactionMessageFeePayerSigner(createNoopSigner(wallet), m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: lifetime.blockhash as Blockhash,
            lastValidBlockHeight: lifetime.lastValidBlockHeight,
          },
          m
        ),
      (m) => appendTransactionMessageInstructions(instructions, m)
    );
    // On version 1 the budget is part of the message; a version 0 stand-in
    // runs on the defaults.
    const message =
      version === 1
        ? setTransactionMessageConfig(
            { computeUnitLimit: 5_000, loadedAccountsDataSizeLimit: 65_536 },
            base as Parameters<typeof setTransactionMessageConfig>[1]
          )
        : base;
    const compiled = compileTransaction(
      message as Parameters<typeof compileTransaction>[0]
    );
    const signatures: Record<string, SignatureBytes | null> = {
      ...compiled.signatures,
    };
    signatures[wallet] = await signBytes(
      keyPair.privateKey,
      new Uint8Array(compiled.messageBytes)
    );
    const signed = { ...compiled, signatures } as Transaction;
    const wire = getBase64EncodedWireTransaction(signed);
    return {
      wire,
      signature: getSignatureFromTransaction(signed),
      bytes: Buffer.from(wire, "base64").length,
      lastValidBlockHeight: lifetime.lastValidBlockHeight,
    };
  }

  async function signatureStatus(signature: Signature) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    return value[0];
  }

  async function slotLeader(slot: bigint): Promise<string | null> {
    try {
      const leaders = await rpc.getSlotLeaders(slot, 1).send();
      return leaders[0] ?? null;
    } catch {
      return null;
    }
  }

  /** Sends one transaction as a bundle and follows it until it lands or its blockhash expires. */
  async function sendAndFollow(
    label: string,
    tx: Awaited<ReturnType<typeof standIn>>
  ) {
    const sent = await jito("/api/v1/bundles", "sendBundle", [
      [tx.wire],
      { encoding: "base64" },
    ]);
    const bundleId = typeof sent.result === "string" ? sent.result : null;
    if (!bundleId) {
      record(
        "INFO",
        label,
        "sendBundle",
        `refused: HTTP ${sent.http}, ${sent.error?.code ?? ""} ${sent.error?.message ?? "no result"}`,
        sent.error
      );
      return { accepted: false as const, landedSlot: null, error: sent.error };
    }
    record("INFO", label, "sendBundle", `accepted, bundle ${bundleId}`);

    let inflight: string | null = null;
    let landedSlot: bigint | null = null;
    for (;;) {
      await sleep(2_000);
      const status = await signatureStatus(tx.signature).catch(() => null);
      if (status) {
        landedSlot = status.slot;
        if (status.err)
          record(
            "FAIL",
            label,
            "landed with an error",
            JSON.stringify(status.err, (_, v) =>
              typeof v === "bigint" ? v.toString() : v
            )
          );
        break;
      }
      const state = await jito(
        "/api/v1/getInflightBundleStatuses",
        "getInflightBundleStatuses",
        [[bundleId]]
      );
      const value = (
        state.result as { value?: { status?: string }[] } | undefined
      )?.value?.[0];
      if (value?.status && value.status !== inflight) {
        inflight = value.status;
        record("INFO", label, "bundle status", inflight);
      }
      const height = await rpc
        .getBlockHeight({ commitment: "confirmed" })
        .send();
      if (height > tx.lastValidBlockHeight) break;
    }
    return { accepted: true as const, landedSlot, bundleId, inflight };
  }

  async function standInRun(version: 0 | 1): Promise<void> {
    const label = `v${version}`;
    const before = await balance();
    if (before < RENT_MINIMUM + BASE_FEE + tip) {
      record(
        "FAIL",
        label,
        "funds",
        `the wallet holds ${before} lamports; a stand-in needs ${RENT_MINIMUM + BASE_FEE + tip}`
      );
      return;
    }
    let tx: Awaited<ReturnType<typeof standIn>>;
    try {
      tx = await standIn(version, 1n);
    } catch (error) {
      record("FAIL", label, "build", String(error));
      return;
    }
    record(
      "MEASURED",
      label,
      "size",
      `${tx.bytes} bytes, signature ${tx.signature}`
    );
    try {
      const simulation = await rpc
        .simulateTransaction(tx.wire, {
          encoding: "base64",
          sigVerify: true,
          commitment: "confirmed",
        })
        .send();
      record(
        simulation.value.err ? "FAIL" : "PASS",
        label,
        "simulation on the RPC",
        simulation.value.err
          ? JSON.stringify(simulation.value.err, (_, v) =>
              typeof v === "bigint" ? v.toString() : v
            )
          : `ok, ${simulation.value.unitsConsumed} compute units`
      );
    } catch (error) {
      record("FAIL", label, "simulation on the RPC", String(error));
    }

    const outcome = await sendAndFollow(label, tx);
    if (!outcome.accepted) {
      record(
        "FAIL",
        label,
        "Jito takes this version",
        `sendBundle refused the version ${version} stand-in`
      );
      return;
    }
    record("PASS", label, "Jito takes this version", "sendBundle accepted it");
    if (outcome.landedSlot === null) {
      const after = await balance();
      record(
        after === before ? "INFO" : "FAIL",
        label,
        "landing",
        `not landed before its blockhash expired (last bundle status: ${outcome.inflight ?? "none"}); the balance is ${after === before ? "unchanged" : "changed"}`
      );
      return;
    }
    const leader = await slotLeader(outcome.landedSlot);
    const after = await balance();
    record(
      "PASS",
      label,
      "landing",
      `landed in slot ${outcome.landedSlot}, leader ${leader ?? "unknown"}; cost ${before - after} lamports (fee ${BASE_FEE}, tip ${tip})`,
      {
        signature: tx.signature,
        slot: outcome.landedSlot.toString(),
        leader,
        bundleId: outcome.bundleId,
      }
    );
    landedLeaders.push({ label, leader });
  }

  const landedLeaders: { label: string; leader: string | null }[] = [];
  if (wants("v1")) await standInRun(1);
  if (wants("v0")) await standInRun(0);

  // 4. A bundle that can't land.
  if (wants("unlandable")) {
    const before = await balance();
    const tx = await (async () => {
      // Moves more than the wallet holds: the transfer fails, so the bundle
      // can't be included.
      const { value: lifetime } = await rpc
        .getLatestBlockhash({ commitment: "confirmed" })
        .send();
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(createNoopSigner(wallet), m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: lifetime.blockhash as Blockhash,
              lastValidBlockHeight: lifetime.lastValidBlockHeight,
            },
            m
          ),
        (m) =>
          appendTransactionMessageInstructions(
            [
              transferInstruction(wallet, tipAccount, before + 1_000_000n, [
                DONT_FRONT,
              ]),
            ],
            m
          )
      );
      const compiled = compileTransaction(message);
      const signatures: Record<string, SignatureBytes | null> = {
        ...compiled.signatures,
      };
      signatures[wallet] = await signBytes(
        keyPair.privateKey,
        new Uint8Array(compiled.messageBytes)
      );
      const signed = { ...compiled, signatures } as Transaction;
      const wire = getBase64EncodedWireTransaction(signed);
      return {
        wire,
        signature: getSignatureFromTransaction(signed),
        bytes: Buffer.from(wire, "base64").length,
        lastValidBlockHeight: lifetime.lastValidBlockHeight,
      };
    })();
    const outcome = await sendAndFollow("unlandable", tx);
    const status = await signatureStatus(tx.signature).catch(() => null);
    const after = await balance();
    record(
      status === null && after === before ? "PASS" : "FAIL",
      "unlandable",
      "no trace on-chain",
      `${outcome.accepted ? `accepted by sendBundle, last status ${outcome.inflight ?? "none"}` : "refused by sendBundle"}; the signature is ${status === null ? "unknown to the chain" : "on-chain"}, the balance ${after === before ? "unchanged" : "changed"}`
    );
  }

  // 5. The leader schedule against Jito's validator list.
  if (wants("leaders")) {
    try {
      const slot = await rpc.getSlot({ commitment: "processed" }).send();
      const leaders = await rpc.getSlotLeaders(slot, 400).send();
      const jitoList = (await (await fetch(JITO_VALIDATORS_URL)).json()) as {
        validators?: { vote_account?: string; running_jito?: boolean }[];
      };
      const jitoVotes = new Set(
        (jitoList.validators ?? [])
          .filter((v) => v.running_jito)
          .map((v) => v.vote_account)
      );
      const voteAccounts = await rpc.getVoteAccounts().send();
      const jitoIdentities = new Set(
        voteAccounts.current
          .filter((v) => jitoVotes.has(v.votePubkey))
          .map((v) => v.nodePubkey as string)
      );
      const distinct = [...new Set(leaders as string[])];
      const jitoSlots = leaders.filter((l) => jitoIdentities.has(l)).length;
      // The longest wait for a Jito leader in this window, in slots.
      let longest = 0;
      let run = 0;
      for (const leader of leaders) {
        run = jitoIdentities.has(leader) ? 0 : run + 1;
        if (run > longest) longest = run;
      }
      record(
        "MEASURED",
        "leaders",
        "Jito's share of the coming slots",
        `${jitoSlots} of ${leaders.length} slots from slot ${slot} have a leader running Jito (${distinct.filter((l) => jitoIdentities.has(l)).length} of ${distinct.length} leaders); longest run without one: ${longest} slots; Jito lists ${jitoVotes.size} validators running it`
      );
      for (const landed of landedLeaders)
        record(
          landed.leader !== null && jitoIdentities.has(landed.leader)
            ? "PASS"
            : "FAIL",
          "leaders",
          `the ${landed.label} stand-in's block`,
          `leader ${landed.leader ?? "unknown"} ${landed.leader !== null && jitoIdentities.has(landed.leader) ? "runs" : "is not listed as running"} Jito`
        );
    } catch (error) {
      record("FAIL", "leaders", "leader schedule", String(error));
    }
  }

  const endBalance = await balance();
  record(
    "MEASURED",
    "setup",
    "spent",
    `${startBalance - endBalance} lamports in this run; ${endBalance} left`
  );
}

main()
  .catch((error) => {
    record("FAIL", "run", "script", String(error));
  })
  .finally(() => {
    const counts = entries.reduce<Record<string, number>>((acc, e) => {
      acc[e.status] = (acc[e.status] ?? 0) + 1;
      return acc;
    }, {});
    console.log(
      Object.entries(counts)
        .map(([s, n]) => `${n} ${s}`)
        .join(", ")
    );
    // A partial run (--only), or one that never got going (no endpoint, not
    // mainnet, no wallet), is printed, not saved over a full one.
    if (started && !process.argv.includes("--only")) {
      fs.writeFileSync(
        RESULTS_FILE,
        JSON.stringify(
          {
            script: "16-jito-private-path",
            cluster: "mainnet-beta",
            ranAt: new Date().toISOString(),
            counts,
            entries,
          },
          (_, v) => (typeof v === "bigint" ? v.toString() : v),
          2
        ) + "\n"
      );
      console.log("Saved spike/results/16-jito-private-path.json");
    }
    if (entries.some((e) => e.status === "FAIL")) process.exitCode = 1;
  });
