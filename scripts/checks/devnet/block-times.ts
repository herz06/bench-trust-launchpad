/**
 * The timed payout of the second security review's verification (2026-11-27;
 * the plan's Verification: a sale of about 40 depositors on devnet, after the
 * upgrade): for each signature given, the slot and block time it landed in,
 * and how long after the first one. Reads only.
 *
 *   node … scripts/checks/devnet/block-times.ts <signature> [<signature> …]
 *   node … scripts/checks/devnet/block-times.ts --address <address>
 *       the same for the last 100 transactions that name <address> (a
 *       token's mint: its launch and payouts), oldest first. The settle job
 *       prints no signature, so this is how its run is timed.
 *
 * The RPC comes from SOLANA_RPC_URL (devnet's, in .env.local) and is never
 * printed.
 */
import {
  address,
  createSolanaRpc,
  signature as toSignature,
  type Signature,
} from "@solana/kit";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const url = process.env.SOLANA_RPC_URL;
if (!url) {
  console.error("SOLANA_RPC_URL isn't set.");
  process.exit(2);
}
const rpc = createSolanaRpc(url);

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || (args[0] === "--address" && args.length !== 2)) {
    console.error(
      "usage: node … scripts/checks/devnet/block-times.ts <signature> [<signature> …] | --address <address>"
    );
    process.exit(2);
  }
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS_HASH) {
    console.error("Not devnet: stopping.");
    process.exit(2);
  }
  const signatures: Signature[] =
    args[0] === "--address"
      ? (
          await rpc
            .getSignaturesForAddress(address(args[1]), {
              commitment: "confirmed",
              limit: 100,
            })
            .send()
        )
          .map((each) => each.signature)
          .reverse()
      : args.map((text) => toSignature(text));
  let first: { slot: bigint; time: bigint } | undefined;
  for (const each of signatures) {
    const found = await rpc
      .getTransaction(each, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 1,
        encoding: "json",
      })
      .send();
    if (!found) {
      console.log(`${each}: not found`);
      continue;
    }
    const time = found.blockTime ?? 0n;
    first ??= { slot: found.slot, time };
    console.log(
      `${each}: slot ${found.slot} (+${found.slot - first.slot}), block time ${new Date(Number(time) * 1000).toISOString()} (+${time - first.time} s)${found.meta?.err ? ", failed" : ""}`
    );
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(
      `stopped: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
);
