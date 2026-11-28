/**
 * Before a devnet upgrade of Bench's program (docs/docs-index.md, steps 15,
 * 16 and 20): what must not straddle two builds. Reads only.
 *
 * - no sale between its close and its launch (`SalePhase.Closed`);
 * - no launched token with unpaid tickets (`LaunchRecord.unpaid_tickets`),
 *   and how many tokens wait in each payout vault (`parked_tokens`, since the
 *   second review's fixes; 0 on records made before them);
 * - no pending pull-key replacement (`PullKeys.recovery_started_at`).
 *
 *   node … scripts/checks/devnet/upgrade-precheck.ts
 *
 * The RPC comes from SOLANA_RPC_URL (devnet's, in .env.local) and is never
 * printed. Exit code 0 when nothing straddles, 1 otherwise.
 */
import {
  createSolanaRpc,
  getBase58Decoder,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  LAUNCH_RECORD_DISCRIMINATOR,
  getLaunchRecordDecoder,
} from "../../../app/generated/bench/accounts/launchRecord";
import {
  PULL_KEYS_DISCRIMINATOR,
  getPullKeysDecoder,
} from "../../../app/generated/bench/accounts/pullKeys";
import {
  TOKEN_STATE_DISCRIMINATOR,
  getTokenStateDecoder,
} from "../../../app/generated/bench/accounts/tokenState";
import { BENCH_PROGRAM_ADDRESS } from "../../../app/generated/bench/programs/bench";
import { SalePhase } from "../../../app/generated/bench/types/salePhase";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const url = process.env.SOLANA_RPC_URL;
if (!url) {
  console.error("SOLANA_RPC_URL isn't set.");
  process.exit(2);
}
const rpc = createSolanaRpc(url);

/** Every Bench account of one kind, by its discriminator. */
async function all(discriminator: ReadonlyUint8Array) {
  const found = await rpc
    .getProgramAccounts(BENCH_PROGRAM_ADDRESS, {
      encoding: "base64",
      filters: [
        {
          memcmp: {
            offset: 0n,
            bytes: getBase58Decoder().decode(discriminator) as never,
            encoding: "base58",
          },
        },
      ],
    })
    .send();
  return found.map(({ pubkey, account }) => ({
    pubkey,
    data: Buffer.from(account.data[0], "base64"),
  }));
}

async function main() {
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS_HASH) {
    console.error("Not devnet: stopping.");
    process.exit(2);
  }
  let straddles = 0;
  const states = (await all(TOKEN_STATE_DISCRIMINATOR)).map((a) =>
    getTokenStateDecoder().decode(a.data)
  );
  const phases = { open: 0, closed: 0, live: 0 };
  for (const state of states) {
    if (state.phase === SalePhase.Open) phases.open += 1;
    else if (state.phase === SalePhase.Closed) {
      phases.closed += 1;
      straddles += 1;
      console.log(`closed, not launched: ${state.mint}`);
    } else phases.live += 1;
  }
  console.log(
    `sales: ${phases.open} open, ${phases.closed} closed and not launched, ${phases.live} live`
  );

  let unpaid = 0;
  let parked = 0n;
  for (const { data } of await all(LAUNCH_RECORD_DISCRIMINATOR)) {
    const record = getLaunchRecordDecoder().decode(data);
    if (record.unpaidTickets > 0) {
      unpaid += record.unpaidTickets;
      straddles += 1;
      console.log(`unpaid tickets: ${record.unpaidTickets} of ${record.mint}`);
    }
    parked += record.parkedTokens;
  }
  console.log(
    `unpaid tickets: ${unpaid}; tokens waiting in payout vaults: ${parked}`
  );

  let pending = 0;
  const keys = await all(PULL_KEYS_DISCRIMINATOR);
  for (const { data } of keys) {
    const pullKeys = getPullKeysDecoder().decode(data);
    if (pullKeys.recoveryStartedAt !== 0n) {
      pending += 1;
      straddles += 1;
      console.log(`pending replacement: ${pullKeys.owner}`);
    }
  }
  console.log(
    `PullKeys: ${keys.length}, ${pending} with a pending replacement`
  );
  console.log(
    straddles === 0
      ? "nothing straddles: the upgrade can go ahead"
      : `${straddles} thing(s) straddle: wait`
  );
  process.exit(straddles === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(`stopped: ${error instanceof Error ? error.name : "error"}`);
  process.exit(1);
});
