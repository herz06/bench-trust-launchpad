/**
 * Sets Bench's treasury in the global settings (`set_treasury`, signed by the
 * admin): the address `sweep_treasury` forwards Bench's share of the fees to
 * (docs/creator-withdrawal-model.md, Fees). The same instruction brings
 * `["bench_fees"]`, the program's own account that share collects in, up to
 * its rent minimum from the admin's wallet, so a pull never pays into an
 * empty account. The admin can run it again to change the treasury.
 *
 *   bun scripts/set-treasury.ts <rpc-url> <admin-keypair.json> <treasury address>
 *   bun scripts/set-treasury.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json \
 *     "$(solana-keygen pubkey anchor/keys/bench-local-treasury-keypair.json)"
 *   bun scripts/set-treasury.ts <rpc-url> --squads <vault address> <treasury address>
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee and, the first time, the rent minimum of `bench_fees` (0.00065024
 * SOL at devnet's and mainnet's rent on 2026-11-10). Only the treasury's
 * address goes on-chain: it can be a wallet or a multisig's vault. Until a
 * treasury is set, pulls work and Bench's share waits in `bench_fees`; only
 * the sweep is refused.
 *
 * With `--squads` the admin is a multisig's vault. The script makes the same
 * checks with the vault in the admin's place, reads no key file and sends
 * nothing: it simulates the instruction and prints it as a transaction for
 * the Squads app (scripts/lib/squads-export.ts). It refuses first if the
 * vault holds too little for what `bench_fees` lacks of its rent minimum,
 * which the instruction takes from the vault. Afterwards
 * scripts/checks/settings.ts reads the treasury back.
 */
import { createSolanaRpc, isAddress } from "@solana/kit";
import {
  findBenchFeesPda,
  getSetTreasuryInstructionAsync,
} from "../app/generated/bench";
import {
  loadAdmin,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
  ZERO_ADDRESS,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import {
  printForSquads,
  rentShortfall,
  requireAdminArgument,
} from "./lib/squads-export";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
const treasury = who?.rest[0];
if (!rpcUrl || !who || !treasury) {
  console.error(
    "usage: bun scripts/set-treasury.ts <rpc-url> <admin-keypair.json> <treasury address>\n" +
      "       bun scripts/set-treasury.ts <rpc-url> --squads <vault address> <treasury address>"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
if (!isAddress(treasury) || treasury === ZERO_ADDRESS) {
  console.error("the treasury must be a Solana address, not the all-zero key");
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
const before = await readGlobalAsAdmin(rpc, admin.signer.address, admin.label);
const [benchFees] = await findBenchFeesPda();

// The same check the program makes, for a clear message up front.
if (treasury === benchFees)
  throw new Error(
    "the treasury can't be bench_fees itself: that is where the share collects before the sweep"
  );
// A program's own account is never where SOL should collect: a mistyped
// address more likely than a plan.
const { value: found } = await rpc
  .getAccountInfo(treasury, {
    encoding: "base64",
    dataSlice: { offset: 0, length: 0 },
  })
  .send();
if (found?.executable)
  throw new Error(
    "the treasury is a program: name a wallet or a multisig's vault"
  );

const instruction = await getSetTreasuryInstructionAsync({
  admin: admin.signer,
  treasury,
});

if (admin.mode === "squads") {
  await printForSquads(rpc, {
    action: "set_treasury",
    vault: admin.vault,
    instructions: [instruction],
    // What `bench_fees` lacks of its rent minimum comes out of the vault.
    takes: {
      lamports: await rentShortfall(rpc, benchFees, 0),
      purpose: "the rent minimum of bench_fees",
    },
  });
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);

  const after = await readGlobal(rpc);
  const rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();
  const { value: collected } = await rpc.getBalance(benchFees).send();
  const { value: treasuryLamports } = await rpc.getBalance(treasury).send();
  console.log(
    JSON.stringify(
      {
        action: "set_treasury",
        signature,
        global: before.address,
        treasury: after.treasury,
        previousTreasury:
          before.data.treasury === ZERO_ADDRESS ? null : before.data.treasury,
        benchFees,
        // What a sweep would forward now: everything above the rent minimum.
        benchFeesLamports: collected.toString(),
        sweepableLamports: (collected > rentMinimum
          ? collected - rentMinimum
          : 0n
        ).toString(),
        treasuryLamports: treasuryLamports.toString(),
        // An empty treasury takes a sweep only if it ends at or above the
        // rent minimum: the settle job's threshold is far above it.
        treasuryIsEmpty: treasuryLamports === 0n,
      },
      null,
      2
    )
  );
}
