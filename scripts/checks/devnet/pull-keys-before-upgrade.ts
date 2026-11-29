/**
 * Runnable check D2 of the second security review (2026-11-27; the plan's
 * group E; for H-21). Reads only.
 *
 * Until the pre-audit review's fixes (step 16) a first pull key and a
 * replacement needed no approval from Bench. This lists every `PullKeys`
 * account on the cluster and, for each, the key changes sent before the
 * program's last deploy (`--before <slot>` names another slot): those keys
 * came in without Bench's approval. A key changed since, with an approval,
 * replaced them.
 *
 *   node … scripts/checks/devnet/pull-keys-before-upgrade.ts [--before <slot>]
 *
 * The RPC comes from SOLANA_RPC_URL (devnet's, in .env.local) and is never
 * printed. Exit code 0 when the listing is complete; it judges nothing, since
 * on devnet every member is a test member.
 */
import {
  createSolanaRpc,
  getBase58Decoder,
  getBase58Encoder,
  type Address,
  type ReadonlyUint8Array,
  type Signature,
} from "@solana/kit";
import {
  PULL_KEYS_DISCRIMINATOR,
  getPullKeysDecoder,
} from "../../../app/generated/bench/accounts/pullKeys";
import { REGISTER_PULL_KEY_DISCRIMINATOR } from "../../../app/generated/bench/instructions/registerPullKey";
import { START_PULL_KEY_RECOVERY_DISCRIMINATOR } from "../../../app/generated/bench/instructions/startPullKeyRecovery";
import { BENCH_PROGRAM_ADDRESS } from "../../../app/generated/bench/programs/bench";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const UPGRADEABLE_LOADER =
  "BPFLoaderUpgradeab1e11111111111111111111111" as Address;

const url = process.env.SOLANA_RPC_URL;
if (!url) {
  console.error("SOLANA_RPC_URL isn't set.");
  process.exit(2);
}
const rpc = createSolanaRpc(url);
const args = process.argv.slice(2);
const beforeArg = args.indexOf("--before");

/**
 * `add_pull_key`'s discriminator, `SHA-256("global:add_pull_key")[..8]`. The
 * instruction was removed from the program on 2026-11-28 (one pull key per
 * owner), and from the generated client with it, but transactions sent
 * before still carry it.
 */
const ADD_PULL_KEY_DISCRIMINATOR = new Uint8Array([
  5, 50, 116, 85, 246, 206, 180, 138,
]);

const CHANGES: Array<[string, ReadonlyUint8Array]> = [
  ["register_pull_key", REGISTER_PULL_KEY_DISCRIMINATOR],
  ["add_pull_key", ADD_PULL_KEY_DISCRIMINATOR],
  ["start_pull_key_recovery", START_PULL_KEY_RECOVERY_DISCRIMINATOR],
];
const same = (a: Uint8Array, b: ReadonlyUint8Array) =>
  a.length >= b.length && b.every((byte, i) => a[i] === byte);

/** The slot of the program's last deploy: its ProgramData account's own record. */
async function lastDeploySlot(): Promise<bigint> {
  const program = await rpc
    .getAccountInfo(BENCH_PROGRAM_ADDRESS, { encoding: "base64" })
    .send();
  if (!program.value || program.value.owner !== UPGRADEABLE_LOADER)
    throw new Error("not an upgradeable program");
  // Program: u32 tag 2, then the ProgramData address.
  const programData = getBase58Decoder().decode(
    Buffer.from(program.value.data[0], "base64").subarray(4, 36)
  ) as Address;
  const data = await rpc
    .getAccountInfo(programData, {
      encoding: "base64",
      dataSlice: { offset: 0, length: 12 },
    })
    .send();
  // ProgramData: u32 tag 3, then the u64 slot of the last deploy.
  return Buffer.from(data.value!.data[0], "base64").readBigUInt64LE(4);
}

/** Every signature that touched `account`, oldest first. */
async function history(account: Address) {
  const all: Array<{ signature: Signature; slot: bigint }> = [];
  let before: Signature | undefined;
  for (;;) {
    const page = await rpc
      .getSignaturesForAddress(account, { before, limit: 1000 })
      .send();
    for (const entry of page)
      all.push({ signature: entry.signature, slot: entry.slot });
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  return all.reverse();
}

/** The Bench key changes in one transaction, by their instruction tags. */
async function changesIn(signature: Signature): Promise<string[]> {
  const tx = await rpc
    // Bench's own transactions are version 1 (since step 12).
    .getTransaction(signature, {
      encoding: "json",
      maxSupportedTransactionVersion: 1 as 0,
    })
    .send();
  if (!tx || tx.meta?.err) return [];
  const keys = tx.transaction.message.accountKeys;
  const found: string[] = [];
  for (const ix of tx.transaction.message.instructions) {
    if (keys[ix.programIdIndex] !== BENCH_PROGRAM_ADDRESS) continue;
    const data = new Uint8Array(getBase58Encoder().encode(ix.data));
    for (const [name, tag] of CHANGES) if (same(data, tag)) found.push(name);
  }
  return found;
}

async function main() {
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS_HASH) {
    console.error("Not devnet: stopping.");
    process.exit(2);
  }
  const cut =
    beforeArg >= 0 ? BigInt(args[beforeArg + 1]) : await lastDeploySlot();
  console.log(
    `key changes before slot ${cut} (${beforeArg >= 0 ? "--before" : "the program's last deploy"})`
  );
  const accounts = await rpc
    .getProgramAccounts(BENCH_PROGRAM_ADDRESS, {
      encoding: "base64",
      filters: [
        {
          memcmp: {
            offset: 0n,
            bytes: getBase58Decoder().decode(PULL_KEYS_DISCRIMINATOR) as never,
            encoding: "base58",
          },
        },
      ],
    })
    .send();
  let withOld = 0;
  for (const { pubkey, account } of accounts) {
    const keys = getPullKeysDecoder().decode(
      Buffer.from(account.data[0], "base64")
    );
    const old: string[] = [];
    let lastChange = "none";
    for (const { signature, slot } of await history(pubkey)) {
      const changes = await changesIn(signature);
      if (changes.length === 0) continue;
      lastChange = slot < cut ? "before" : "after";
      if (slot < cut) old.push(`${changes.join("+")} @${slot}`);
    }
    if (old.length > 0) withOld += 1;
    console.log(
      `${keys.owner}  keys ${keys.keyCount}  ${
        old.length === 0
          ? "no change before the cut"
          : `${old.length} before the cut (${old.join(", ")}); last change ${lastChange} it`
      }`
    );
  }
  console.log(
    `${accounts.length} PullKeys accounts; ${withOld} with key changes before the cut`
  );
}

main().catch((error: unknown) => {
  console.error(
    `stopped: ${error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "<url>") : "error"}`
  );
  process.exit(1);
});
