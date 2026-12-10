/**
 * Reads Bench's settings back from a cluster and compares them with what
 * they should be (docs/docs-index.md, step 22, from the outside audit):
 * after the admin, or on mainnet its multisig, has changed them, and
 * before launches open. Reads only: nothing is signed or sent.
 *
 *   node … scripts/checks/settings.ts [--mainnet | --local]
 *     [--admin <address>] [--payer <address>] [--approval <address>]
 *     [--treasury <address>] [--origin <site address>]
 *     [--launches open|closed] [--frozen yes|no]
 *     [--template "<M0 in SOL> <tick spacing> [order lamports]"]
 *     [--config <address>]
 *
 * Each flag gives what a setting should be; a setting whose flag isn't
 * given isn't compared, and its line says so (`skip`) with what is stored.
 * `--template` takes what scripts/set-dlmm-template.ts takes, and every
 * stored value is compared with what that script works out from it.
 * `--config` is Bench's config on DLMM Pro, as scripts/set-dlmm-config.ts
 * takes it (DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2 on mainnet and
 * devnet). Always checked: no admin and no payer waiting to confirm, the
 * approval key not bench_payer, no published test key in any role
 * (app/lib/chain/public-test-keys.ts), the treasury the one the app pins
 * for the cluster (app/lib/server/treasury-pins.ts; not on a local chain),
 * `bench_fees` at its rent minimum, the treasury's wrapped-SOL account,
 * which the referral share of trades goes to, in place
 * (scripts/create-referral-account.ts), and a stored config one Bench's
 * pools can be created through, by the program's own check of it.
 *
 * The RPC comes from SOLANA_RPC_URL (devnet's, in .env.local), or with
 * `--mainnet` from MAINNET_RPC_URL. The cluster must be the one named
 * (its genesis hash is compared), and never an RPC on this machine: a
 * local copy of a cluster answers with that cluster's genesis hash. `--local`
 * is for a chain on this machine, a copy of a cluster included, with
 * SOLANA_RPC_URL pointing at it: its genesis hash is printed and not
 * compared, and no treasury pin applies. The URL is never printed: it may carry an API
 * key. Exit code 0 when every check made passed, 1 when one failed, 2 when
 * the script couldn't start.
 */
import { createSolanaRpc, getBase64Encoder } from "@solana/kit";
import { fetchMaybeDlmmSettings } from "../../app/generated/bench/accounts/dlmmSettings";
import { fetchMaybeGlobal } from "../../app/generated/bench/accounts/global";
import { findBenchFeesPda } from "../../app/generated/bench/pdas/benchFees";
import { findDlmmSettingsPda } from "../../app/generated/bench/pdas/dlmmSettings";
import { findGlobalPda } from "../../app/generated/bench/pdas/global";
import { CLUSTER_GENESIS_HASHES } from "../../app/lib/chain/cluster-genesis";
import { LOOPBACK_HOSTS } from "../../app/lib/chain/rpc-url";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import { dlmmConfigOf } from "../../app/lib/dlmm/bench-settings";
import { TREASURY_PINS } from "../../app/lib/server/treasury-pins";
import { findReferralAccount } from "../../app/lib/trade/referral";
import { rpcArgumentRefusal } from "../lib/rpc-url";
import {
  parseSettingsArguments,
  settingsChecks,
  type SettingsArguments,
} from "../lib/settings-check";

const ZERO_ADDRESS = "11111111111111111111111111111111";
const USAGE =
  'usage: node … scripts/checks/settings.ts [--mainnet | --local] [--admin <address>] [--payer <address>] [--approval <address>] [--treasury <address>] [--origin <site address>] [--launches open|closed] [--frozen yes|no] [--template "<M0 in SOL> <tick spacing> [order lamports]"] [--config <address>]';

let parsed: SettingsArguments;
try {
  parsed = parseSettingsArguments(process.argv.slice(2));
} catch (error) {
  // The parser's own words: they quote no argument.
  console.error(error instanceof Error ? error.message : "bad arguments");
  console.error(USAGE);
  process.exit(2);
}
const { cluster, expected } = parsed;
const variable = cluster === "mainnet" ? "MAINNET_RPC_URL" : "SOLANA_RPC_URL";
const url = process.env[variable];
if (!url) {
  console.error(`${variable} isn't set.`);
  process.exit(2);
}
// https, or http on this machine only: a check is worth what its answers
// are, and over plain http anyone on the way could give them.
const refusal = rpcArgumentRefusal(url);
if (refusal) {
  console.error(refusal);
  process.exit(2);
}
const onThisMachine = LOOPBACK_HOSTS.has(new URL(url).hostname);
if (cluster === "local" && !onThisMachine) {
  console.error("--local is for a chain on this machine.");
  process.exit(2);
}
// A copy of a cluster on this machine answers with that cluster's genesis
// hash (the rehearsal of 2026-11-30 ran on such a copy of mainnet), so the
// hash can't tell it from the cluster itself: only --local reads one.
if (cluster !== "local" && onThisMachine) {
  console.error(
    `An RPC on this machine isn't ${cluster}, whatever chain it copies: read it with --local.`
  );
  process.exit(2);
}
const rpc = createSolanaRpc(url);

async function main() {
  const genesis = await rpc.getGenesisHash().send();
  if (cluster === "local") {
    console.log(`cluster: local (genesis hash ${genesis})`);
  } else {
    if (genesis !== CLUSTER_GENESIS_HASHES[cluster]) {
      console.error(`Not ${cluster}: stopping.`);
      process.exit(2);
    }
    console.log(`cluster: ${cluster}`);
  }

  const [globalAddress] = await findGlobalPda();
  const [settingsAddress] = await findDlmmSettingsPda();
  const [benchFees] = await findBenchFeesPda();
  const global = await fetchMaybeGlobal(rpc, globalAddress);
  const settings = await fetchMaybeDlmmSettings(rpc, settingsAddress);
  const { value: benchFeesLamports } = await rpc.getBalance(benchFees).send();
  const rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();
  // The treasury's wrapped-SOL account, where a treasury is set.
  const referralAddress =
    global.exists && global.data.treasury !== ZERO_ADDRESS
      ? await findReferralAccount(global.data.treasury)
      : null;
  const referral = referralAddress
    ? (await rpc.getAccountInfo(referralAddress, { encoding: "base64" }).send())
        .value
    : null;
  // The config the DLMM Pro settings name, where they name one.
  const configAddress = dlmmConfigOf(settings.exists ? settings.data : null);
  const config = configAddress
    ? (await rpc.getAccountInfo(configAddress, { encoding: "base64" }).send())
        .value
    : null;
  const poolCreator = await findDlmmPoolCreatorAddress();
  console.log(`Global             ${globalAddress}`);
  console.log(`DLMM Pro settings  ${settingsAddress}`);
  console.log(`bench_fees         ${benchFees}`);
  console.log(`referral account   ${referralAddress ?? "none: no treasury"}`);
  console.log(`DLMM Pro config    ${configAddress ?? "none named"}`);
  console.log(`its pool creator   ${poolCreator} (the program's PDA)`);

  const pin = cluster === "local" ? "chain" : TREASURY_PINS[cluster];
  const pinnedTreasury = pin === "chain" ? null : pin;
  const lines = settingsChecks(
    {
      global: global.exists ? global.data : null,
      dlmmSettings: settings.exists ? settings.data : null,
      benchFeesLamports,
      rentMinimum,
      referralAccount: referral
        ? {
            owner: referral.owner,
            data: new Uint8Array(getBase64Encoder().encode(referral.data[0])),
          }
        : null,
      configAccount: config
        ? {
            owner: config.owner,
            data: new Uint8Array(getBase64Encoder().encode(config.data[0])),
          }
        : null,
      poolCreator,
      // What the app tells every browser on this cluster; a local chain's
      // is read from the chain.
      pinnedTreasury,
    },
    expected
  );
  for (const { result, name, detail } of lines)
    console.log(`${result.padEnd(4)}  ${name}${detail ? `: ${detail}` : ""}`);
  const failed = lines.filter(({ result }) => result === "FAIL").length;
  const skipped = lines.filter(({ result }) => result === "skip").length;
  console.log(
    failed > 0
      ? `${failed} check(s) failed`
      : skipped > 0
        ? `every check made passed; ${skipped} setting(s) not compared`
        : "every check passed"
  );
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  // The error's own text can carry the RPC URL: only its kind is printed.
  console.error(`stopped: ${error instanceof Error ? error.name : "error"}`);
  process.exit(1);
});
