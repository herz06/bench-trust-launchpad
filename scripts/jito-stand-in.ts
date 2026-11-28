/**
 * The pull's private path through the app's own code, on mainnet, with a
 * stand-in (docs/creator-withdrawal-model.md, Pull without warning 5).
 *
 * Not a pull: Bench's program isn't on mainnet yet. The stand-in is a
 * transfer of one lamport from a test wallet to itself, carrying Jito's tip
 * and marker exactly as a pull carries them (`getTipInstruction`,
 * app/lib/pull/jito.ts), as a version 1 transaction. It is handed to the
 * submitter a pull is handed to, wired as the app wires it for a cluster
 * with Jito (`createPullSubmitter("jito", …)`, app/lib/server/
 * pull-runtime.ts): Jito's block engine, the leader check, and the chain
 * read through the server's RPC wiring.
 *
 * What it shows:
 * 1. The app's block-engine client reaches Jito, and a bundle it sends lands.
 * 2. The submitter learns that from the chain, and never asks the RPC to
 *    send anything.
 * 3. The leader check reads mainnet's leader schedule: it holds a pull back
 *    while a listed validator leads one of the coming slots, and not
 *    otherwise. (Read-only; the app's own list is empty.)
 *
 * Costs the test wallet the fee (5,000 lamports) and the tip. Run it again
 * before the first real pull on mainnet.
 *
 *   JITO_TEST_RPC_URL=<mainnet rpc> [JITO_TEST_KEYPAIR=<file>] [JITO_TEST_TIP=<lamports>] \
 *     node --conditions=react-server --experimental-transform-types \
 *       --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *       --import ./scripts/resolve-ts.mjs scripts/jito-stand-in.ts
 *
 * The RPC URL may carry an API key: it is read from the environment only and
 * never printed. The keypair is a wallet used for nothing but these checks
 * (default: ~/.config/bench/mainnet-jito-test-keypair.json); it is read,
 * never printed.
 */
import os from "node:os";
import path from "node:path";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getU64Encoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  getTipInstruction,
  MAX_TIP_LAMPORTS,
  MIN_TIP_LAMPORTS,
  parseTipInstruction,
  pickTipAccount,
} from "../app/lib/pull/jito";
import { createLeaderFilter } from "../app/lib/server/leader-filter";
import {
  createPullRpc,
  createPullSubmitter,
} from "../app/lib/server/pull-runtime";
import { VALIDATOR_BLOCKLIST } from "../app/lib/server/validator-blocklist";
import { rpcArgumentRefusal } from "./lib/rpc-url";
import { readKeypairFileBytes } from "./lib/keypair-file";

const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** One signature. */
const FEE_LAMPORTS = 5_000n;
/** Two System Program transfers: 150 compute units each. */
const COMPUTE_UNIT_LIMIT = 5_000;
const LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 65_536;
/** What the stand-in tips unless JITO_TEST_TIP says otherwise: what landed the first check. */
const DEFAULT_TIP = 20_000n;

const say = (line: string) => console.log(`[jito-stand-in] ${line}`);
function refuse(message: string): never {
  console.error(`[jito-stand-in] ${message}`);
  process.exit(2);
}
/** An error's text without any URL: the RPC URL may carry an API key. */
const reasonOf = (error: unknown) =>
  !(error instanceof Error)
    ? "error"
    : /https?:\/\//i.test(error.message)
      ? error.name
      : `${error.name}: ${error.message}`;

const rpcUrl = process.env.JITO_TEST_RPC_URL;
if (!rpcUrl) refuse("set JITO_TEST_RPC_URL to a mainnet RPC");
{
  // https only: it signs with the mainnet test key (the second review's H-13).
  const refusal = rpcArgumentRefusal(rpcUrl);
  if (refusal) refuse(refusal);
}
const keypairPath =
  process.env.JITO_TEST_KEYPAIR ??
  path.join(os.homedir(), ".config/bench/mainnet-jito-test-keypair.json");
const tip = process.env.JITO_TEST_TIP
  ? BigInt(process.env.JITO_TEST_TIP)
  : DEFAULT_TIP;
if (tip < MIN_TIP_LAMPORTS || tip > MAX_TIP_LAMPORTS)
  refuse(
    `the tip must be between ${MIN_TIP_LAMPORTS} and ${MAX_TIP_LAMPORTS} lamports`
  );

try {
  const rpc = createSolanaRpc(rpcUrl);
  if ((await rpc.getGenesisHash().send()) !== MAINNET_GENESIS_HASH)
    refuse("this RPC isn't mainnet: Jito runs on mainnet");
  const wallet = await createKeyPairSignerFromBytes(
    readKeypairFileBytes(keypairPath)
  );
  const balance = async () =>
    (await rpc.getBalance(wallet.address, { commitment: "confirmed" }).send())
      .value;
  const before = await balance();
  const rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();
  say(`test wallet ${wallet.address}: ${before} lamports`);
  if (before < rentMinimum + FEE_LAMPORTS + tip)
    refuse(
      `the wallet needs ${rentMinimum + FEE_LAMPORTS + tip} lamports: its rent minimum, the fee and the tip`
    );

  // What a pull is handed to, as the app wires it where Jito runs. The RPC
  // must never be asked to send: that would broadcast a pull.
  const pullRpc = createPullRpc(rpcUrl);
  let rpcSends = 0;
  const watched: typeof pullRpc = {
    ...pullRpc,
    send: async () => {
      rpcSends += 1;
      throw new Error("the Jito path asked the RPC to send");
    },
  };
  const submitter = createPullSubmitter("jito", watched);
  say(
    `the app's list of validators to avoid has ${VALIDATOR_BLOCKLIST.length} entries`
  );

  // 3. The leader check against mainnet's leader schedule (read-only).
  const slot = await pullRpc.slot();
  const leaders = await pullRpc.slotLeaders(slot, 12);
  const coming = leaders[8];
  const listed = await createLeaderFilter({
    rpc: pullRpc,
    blocklist: [coming],
  }).clear();
  const unlisted = await createLeaderFilter({
    rpc: pullRpc,
    // An address that leads nothing: the System Program's.
    blocklist: [SYSTEM_PROGRAM],
  }).clear();
  say(
    `leader check: ${new Set(leaders).size} leaders in the 12 slots from ${slot}; with the leader of slot ${slot + 8n} listed it ${listed ? "would send (WRONG)" : "holds back"}, with an address that leads nothing listed it ${unlisted ? "sends" : "holds back (WRONG)"}`
  );
  if (listed || !unlisted) process.exitCode = 1;

  // The stand-in: one lamport to itself, and the tip as a pull carries it.
  const tipInstruction = getTipInstruction({
    payer: wallet.address,
    tipAccount: pickTipAccount(),
    lamports: tip,
  });
  if (!parseTipInstruction(tipInstruction))
    throw new Error("the relay's own check doesn't accept the tip");
  const selfTransfer: Instruction = {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: wallet.address, role: AccountRole.WRITABLE_SIGNER },
      { address: wallet.address, role: AccountRole.WRITABLE },
    ],
    data: new Uint8Array([2, 0, 0, 0, ...getU64Encoder().encode(1n)]),
  };
  const { value: lifetime } = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(wallet, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) =>
      appendTransactionMessageInstructions([selfTransfer, tipInstruction], m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        },
        m
      )
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(transaction);
  const wire = getBase64EncodedWireTransaction(transaction);
  say(
    `stand-in: version 1, ${getBase64Encoder().encode(wire).length} bytes, tip ${tip} lamports to ${tipInstruction.accounts?.[1].address}, signature ${signature}`
  );

  // 1 and 2. Through the app's submitter.
  const started = Date.now();
  const outcome = await submitter.submit({
    wire,
    signature,
    blockhash: lifetime.blockhash,
    lastValidBlockHeight: lifetime.lastValidBlockHeight,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  say(
    `the submitter's answer after ${seconds} s: ${outcome.status}${"reason" in outcome ? ` (${outcome.reason})` : ""}; the RPC was asked to send ${rpcSends} time(s)`
  );
  if (rpcSends > 0) process.exitCode = 1;

  // What the chain says, read apart from the submitter.
  const after = await balance();
  let landed: { slot: bigint; version: unknown; err: unknown } | null = null;
  for (let attempt = 0; attempt < 8 && !landed; attempt++) {
    const found = await rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    if (found)
      landed = {
        slot: found.slot,
        version: found.version,
        err: found.meta?.err ?? null,
      };
    else await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  if (outcome.status === "landed") {
    const paid = before - after;
    const leader = landed
      ? (await pullRpc.slotLeaders(landed.slot, 1))[0]
      : undefined;
    say(
      landed
        ? `on-chain: slot ${landed.slot}, version ${String(landed.version)}, ${landed.err ? "FAILED" : "ok"}; produced by ${leader ?? "an unknown leader"}`
        : "on-chain: the node doesn't serve the transaction yet"
    );
    say(
      `the wallet paid ${paid} lamports (the fee ${FEE_LAMPORTS} and the tip ${tip}); it holds ${after}`
    );
    if (paid !== FEE_LAMPORTS + tip || (landed && landed.err))
      process.exitCode = 1;
  } else {
    say(
      landed
        ? "the submitter says it didn't land, but the chain has the transaction (WRONG)"
        : `nothing landed, and nothing was spent: the wallet holds ${after} lamports`
    );
    process.exitCode = 1;
  }
  say(process.exitCode ? "FAILED" : "all checks passed");
} catch (error) {
  console.error(`[jito-stand-in] stopped: ${reasonOf(error)}`);
  process.exit(1);
}
