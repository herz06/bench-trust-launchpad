/**
 * 14-reset-pull-keys
 *
 * Closes the spike owner's pull_keys account (the spike's 182-byte layout)
 * through the spike program's close_pull_keys: the same reset script 13 runs
 * before each test, on its own. Needed once before devnet's program is
 * upgraded from the spike to Bench's program, which uses the same address and
 * seeds but a different layout. The spike payer signs and gets the rent back.
 *
 * RPC_URL picks the chain: devnet, or a Surfpool fork of devnet for a
 * rehearsal. Like every spike script, it refuses anything whose genesis isn't
 * devnet's.
 *
 * Run: RPC_URL=<url> npx ts-node scripts/14-reset-pull-keys.ts
 */
import { Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { closePullKeysInstruction, pullKeysPda } from "../lib/benchSpike";
import { RPC_URL, connectDevnet, loadKeypair } from "../lib/env";

async function main() {
  const connection = await connectDevnet();
  const payer = loadKeypair("payer");
  const owner = loadKeypair("owner").publicKey;
  const account = pullKeysPda(owner);

  // The host only: an RPC URL may carry an API key.
  console.log(`chain: devnet genesis, via ${new URL(RPC_URL).host}`);
  const before = await connection.getAccountInfo(account);
  if (!before) {
    console.log(`pull_keys ${account.toBase58()}: none, nothing to close`);
    return;
  }
  console.log(
    `pull_keys ${account.toBase58()}: ${before.data.length} bytes, owned by ${before.owner.toBase58()}`
  );
  const signature = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      closePullKeysInstruction({ payer: payer.publicKey, owner })
    ),
    [payer]
  );
  const after = await connection.getAccountInfo(account);
  console.log(`closed: ${after === null} (${signature})`);
  if (after !== null) process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
