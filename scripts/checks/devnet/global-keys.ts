/**
 * Runnable checks D1 and D3 of the second security review (2026-11-27; the
 * plan's group E). Reads only: nothing is signed or sent.
 *
 * D1: the cluster's `Global` names an approval key that isn't the test
 * vectors' public key (`anchor/programs/bench/tests/fixtures/vectors.json`,
 * whose secret is in the repo) and isn't `bench_payer`; with `--approval` and
 * `--payer`, that they are exactly those keys. For H-25 and H-26.
 * D3: whether `move_precompile_verification_to_svm` is active, which decides
 * whether the cluster or only a relay's simulation stops a forged precompile
 * signature (H-35).
 *
 *   node … scripts/checks/devnet/global-keys.ts [--approval <key>] [--payer <key>]
 *
 * The RPC comes from SOLANA_RPC_URL (devnet's, in .env.local), or with
 * `--mainnet` from MAINNET_RPC_URL (D1 at go-live, and D3). The URL is never
 * printed: it may carry an API key. Exit code 0 when every check passed.
 */
import { createSolanaRpc, type Address } from "@solana/kit";
import { fetchMaybeGlobal } from "../../../app/generated/bench/accounts/global";
import { findGlobalPda } from "../../../app/generated/bench/pdas/global";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
/** The test vectors' approval key: its secret is public, so it must approve nothing. */
const VECTORS_APPROVAL_KEY = "4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2";
/** agave-feature-set 4.3.2, `move_precompile_verification_to_svm`. */
const PRECOMPILE_IN_SVM_FEATURE =
  "9ypxGLzkMxi89eDerRKXWDXe44UY2z4hBig4mDhNq5Dp" as Address;
/** The Feature program, which owns an activated feature's account. */
const FEATURE_PROGRAM = "Feature111111111111111111111111111111111111";

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const mainnet = args.includes("--mainnet");
const url = mainnet ? process.env.MAINNET_RPC_URL : process.env.SOLANA_RPC_URL;
if (!url) {
  console.error(
    mainnet ? "MAINNET_RPC_URL isn't set." : "SOLANA_RPC_URL isn't set."
  );
  process.exit(2);
}
const rpc = createSolanaRpc(url);
let failed = 0;
function check(ok: boolean, what: string) {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
  if (!ok) failed += 1;
}

async function main() {
  const genesis = await rpc.getGenesisHash().send();
  const expected = mainnet ? MAINNET_GENESIS_HASH : DEVNET_GENESIS_HASH;
  if (genesis !== expected) {
    console.error(`Not ${mainnet ? "mainnet" : "devnet"}: stopping.`);
    process.exit(2);
  }
  console.log(`cluster: ${mainnet ? "mainnet" : "devnet"}`);

  // D1.
  const [globalAddress] = await findGlobalPda();
  const global = await fetchMaybeGlobal(rpc, globalAddress);
  if (!global.exists) {
    console.log(`Global (${globalAddress}): not on this cluster`);
  } else {
    const { approvalSigner, benchPayer } = global.data;
    console.log(`Global ${globalAddress}`);
    console.log(`  bench_payer      ${benchPayer}`);
    console.log(`  approval_signer  ${approvalSigner}`);
    check(
      approvalSigner !== VECTORS_APPROVAL_KEY,
      "the approval key isn't the test vectors' public key"
    );
    check(approvalSigner !== benchPayer, "the approval key isn't bench_payer");
    const approval = option("--approval");
    if (approval)
      check(approvalSigner === approval, `the approval key is ${approval}`);
    const payer = option("--payer");
    if (payer) check(benchPayer === payer, `bench_payer is ${payer}`);
  }

  // D3.
  const feature = await rpc
    .getAccountInfo(PRECOMPILE_IN_SVM_FEATURE, { encoding: "base64" })
    .send();
  const active =
    feature.value !== null && feature.value.owner === FEATURE_PROGRAM;
  // A feature account's data is an Option<u64>: 1 then the activation slot
  // once active, 0 while only requested.
  const data = feature.value
    ? Buffer.from(feature.value.data[0], "base64")
    : Buffer.alloc(0);
  const slot =
    data.length >= 9 && data[0] === 1 ? data.readBigUInt64LE(1) : null;
  console.log(
    `move_precompile_verification_to_svm: ${
      !active
        ? "not active"
        : slot === null
          ? "requested, not active yet"
          : `active since slot ${slot}`
    }`
  );

  console.log(
    failed === 0 ? "every check passed" : `${failed} check(s) failed`
  );
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  // The error's own text can carry the RPC URL: only its kind is printed.
  console.error(`stopped: ${error instanceof Error ? error.name : "error"}`);
  process.exit(1);
});
