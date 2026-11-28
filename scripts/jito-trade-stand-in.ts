/**
 * A large trade's private path through the app's own code, on mainnet, with
 * a stand-in (docs/creator-withdrawal-model.md, Fees: Large trades go
 * privately through Jito).
 *
 * Not a trade: Bench's pools aren't on mainnet yet. The stand-in is a
 * transfer of one lamport from a test wallet to itself, carrying the tip and
 * the marker exactly as a large trade carries them (`getTipInstruction`,
 * app/lib/jito/tip.ts), sent by the very code a member's browser runs:
 * `sendTrade` with `privately` (app/lib/trade/send.ts), which simulates and
 * signs it, offers it to Jito's block engines (app/lib/jito/block-engine.ts)
 * and follows it on the chain through the trade's RPC wiring.
 *
 * What it shows:
 * 1. The block-engine client reaches Jito with `sendTransaction` and
 *    `bundleOnly=true`, and the transaction lands as a bundle of one.
 * 2. The trade code learns that from the chain. The normal way (the RPC's
 *    send) is used only after the private window, which this run sets to
 *    20 seconds so that a landing says which way it went.
 *
 * Costs the test wallet the fee (5,000 lamports) and the tip (10,000 unless
 * JITO_TEST_TIP says otherwise, within the trade's limits). Run it again
 * before the first large trade on mainnet.
 *
 *   JITO_TEST_RPC_URL=<mainnet rpc> [JITO_TEST_KEYPAIR=<file>] [JITO_TEST_TIP=<lamports>] \
 *     node --conditions=react-server --experimental-transform-types \
 *       --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *       --import ./scripts/resolve-ts.mjs scripts/jito-trade-stand-in.ts
 *
 * The RPC URL may carry an API key: it is read from the environment only and
 * never printed. The keypair is a wallet used for nothing but these checks
 * (default: ~/.config/bench/mainnet-jito-test-keypair.json); it is read,
 * never printed.
 */
import os from "node:os";
import path from "node:path";
import {
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type Transaction,
} from "@solana/kit";
import {
  createBlockEngineClient,
  type BlockEngineAnswer,
  type BlockEngineClient,
} from "../app/lib/jito/block-engine";
import {
  getTipInstruction,
  pickTipAccount,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../app/lib/jito/tip";
import { getTransferInstruction } from "../app/lib/trade/instructions";
import {
  createTradeNetwork,
  sendTrade,
  type TradeNetwork,
} from "../app/lib/trade/send";
import { rpcArgumentRefusal } from "./lib/rpc-url";
import { readKeypairFileBytes } from "./lib/keypair-file";

const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
/** One signature. */
const FEE_LAMPORTS = 5_000n;
/** What the stand-in tips unless JITO_TEST_TIP says otherwise. */
const DEFAULT_TIP = 10_000n;
/** Long enough that a landing says which way it went. */
const WINDOW_MS = 20_000;

const say = (line: string) => console.log(`[jito-trade-stand-in] ${line}`);
function refuse(message: string): never {
  console.error(`[jito-trade-stand-in] ${message}`);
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
if (tip < TRADE_MIN_TIP_LAMPORTS || tip > TRADE_MAX_TIP_LAMPORTS)
  refuse(
    `the tip must be between ${TRADE_MIN_TIP_LAMPORTS} and ${TRADE_MAX_TIP_LAMPORTS} lamports`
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

  // The trade's network as a browser's page wires it, watched: the RPC's
  // send counts as the normal way.
  const plain = createTradeNetwork(rpcUrl);
  let rpcSends = 0;
  const network: TradeNetwork = {
    ...plain,
    send: async (wire) => {
      rpcSends += 1;
      return plain.send(wire);
    },
  };
  // Jito's block engines as a browser's page wires them, watched.
  const client = createBlockEngineClient();
  const offers: string[] = [];
  const engine: BlockEngineClient = {
    endpoints: client.endpoints,
    sendTransaction: async (endpoint, wire) => {
      const answer: BlockEngineAnswer = await client.sendTransaction(
        endpoint,
        wire
      );
      offers.push(`${new URL(endpoint).host.split(".")[0]}: ${answer}`);
      return answer;
    },
    sendBundle: client.sendBundle,
  };

  const tipAccount = pickTipAccount();
  const started = Date.now();
  const signature = await sendTrade(
    {
      network,
      sign: async (_wallet, transaction) => {
        const decoded = getTransactionDecoder().decode(transaction);
        const signed: Transaction = {
          ...decoded,
          signatures: {
            ...decoded.signatures,
            [wallet.address]: await signBytes(
              wallet.keyPair.privateKey,
              new Uint8Array(decoded.messageBytes)
            ),
          },
        };
        return new Uint8Array(getTransactionEncoder().encode(signed));
      },
      onStage: (stage) => say(`stage: ${stage}`),
    },
    {
      wallet: wallet.address,
      instructions: async (trader) => [
        getTransferInstruction({
          from: trader,
          to: wallet.address,
          lamports: 1n,
        }),
        getTipInstruction({
          payer: trader.address,
          tipAccount,
          lamports: tip,
        }),
      ],
      privately: { engine, windowMs: WINDOW_MS },
    }
  );
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const after = await balance();
  say(`landed: ${signature} after ${seconds} s`);
  say(`offers: ${offers.join(", ")}`);
  say(
    `the RPC was asked to send ${rpcSends} time(s): ${rpcSends === 0 ? "it went privately" : "the private window ran out first"}`
  );
  say(
    `the wallet paid ${before - after} lamports (fee ${FEE_LAMPORTS}, tip ${tip} to ${tipAccount})`
  );
} catch (error) {
  refuse(`failed: ${reasonOf(error)}`);
}
