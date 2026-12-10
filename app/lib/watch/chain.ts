/**
 * What the watcher reads of the chain (deploy/watcher/worker.ts;
 * docs/docs-index.md, step 26): Bench's program and who may upgrade it, its
 * settings, the multisig that holds both, and every pull and pull-key change
 * that Bench's own payer didn't sign. Pure: bytes and JSON in, facts out. No
 * server-only code, so a Cloudflare Worker bundles it.
 */
import {
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  getDlmmSettingsDecoder,
  getDlmmSettingsSize,
  getGlobalDecoder,
  getGlobalSize,
  getPullKeysSize,
  PULL_KEYS_DISCRIMINATOR,
  REGISTER_PULL_KEY_DISCRIMINATOR,
  START_PULL_KEY_RECOVERY_DISCRIMINATOR,
} from "../../generated/bench";

/** The loader that owns every upgradeable program and its data account. */
export const UPGRADEABLE_LOADER =
  "BPFLoaderUpgradeab1e11111111111111111111111" as Address;
/** Squads v4, the program of Bench's multisig. */
export const SQUADS_PROGRAM =
  "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf" as Address;
/**
 * The DLMM Pro settings' config while none is set: 32 zero bytes, as
 * app/lib/dlmm/bench-settings.ts reads it (dlmmConfigOf). Written out here
 * because the Worker is made of the watch's own modules and the generated
 * client only (scripts/lib/watcher-worker.test.ts).
 */
const NO_DLMM_CONFIG = "11111111111111111111111111111111" as Address;

/** How much of each account one read asks for: more than the largest of the settings, the template and the multisig. */
export const WATCHED_BYTES = 512;

const addressOf = (bytes: Uint8Array) => getAddressDecoder().decode(bytes);
const view = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The account that holds a program's code, its last deploy's slot and its upgrade authority. */
export async function programDataAddress(program: Address): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: UPGRADEABLE_LOADER,
    seeds: [getAddressEncoder().encode(program)],
  });
  return found;
}

export type ProgramFacts = {
  /** The slot of the program's last deploy or upgrade. */
  deploySlot: string;
  /** Who may upgrade it; null once nobody can. */
  upgradeAuthority: string | null;
};

/**
 * A program data account's head: its kind (3), the slot it was last written
 * in, and its upgrade authority. Null for anything else.
 */
export function readProgramData(data: Uint8Array): ProgramFacts | null {
  if (data.length < 45 || view(data).getUint32(0, true) !== 3) return null;
  const deploySlot = view(data).getBigUint64(4, true).toString();
  if (data[12] === 0) return { deploySlot, upgradeAuthority: null };
  if (data[12] !== 1) return null;
  return { deploySlot, upgradeAuthority: addressOf(data.subarray(13, 45)) };
}

/** Every setting by its name, as text: addresses, numbers, yes and no. */
export type SettingFacts = Record<string, string>;

const yesNo = (value: boolean) => (value ? "yes" : "no");
const hexOf = (bytes: Iterable<number>) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The global settings (docs/creator-withdrawal-model.md, Settings): the
 * admin and whoever is named to become it, Bench's payer and whoever is
 * named to become it, the approval key, the treasury, the site's address
 * for passkeys, and the two switches. Null for bytes that aren't the
 * account.
 */
export function readGlobal(data: Uint8Array): SettingFacts | null {
  if (data.length < getGlobalSize()) return null;
  let global;
  try {
    global = getGlobalDecoder().decode(data.subarray(0, getGlobalSize()));
  } catch {
    return null;
  }
  return {
    admin: global.admin,
    "admin in waiting": global.pendingAdmin,
    "Bench's payer": global.benchPayer,
    "payer in waiting": global.pendingBenchPayer,
    "approval key": global.approvalSigner,
    treasury: global.treasury,
    "site address for passkeys": new TextDecoder().decode(
      global.passkeyOrigin.slice(0, global.passkeyOriginLen)
    ),
    "launches open": yesNo(global.launchesOpen),
    "template frozen": yesNo(global.templateFrozen),
    // What no instruction writes any more, or yet: watched all the same,
    // byte for byte, so that no part of the account can change unseen.
    "retired and reserved bytes": hexOf([
      ...global.retired,
      global.retiredSwitch,
      ...global.reserved,
    ]),
  };
}

/** What every one of the launch template's values is called by, before its field's name (the settings' own switch is "template frozen"). */
export const TEMPLATE_VALUE = "template's ";

/**
 * The launch template's values, each by its field's name, and Bench's config
 * on DLMM Pro, which the same account holds: every pool is created through
 * it, and the admin may set it anew after the freeze too (set_dlmm_config),
 * so a change is reported like any other. Null for bytes that aren't the
 * account.
 */
export function readTemplate(data: Uint8Array): SettingFacts | null {
  if (data.length < getDlmmSettingsSize()) return null;
  let template;
  try {
    template = getDlmmSettingsDecoder().decode(
      data.subarray(0, getDlmmSettingsSize())
    );
  } catch {
    return null;
  }
  const facts: SettingFacts = {};
  for (const [name, value] of Object.entries(template))
    if (typeof value === "bigint" || typeof value === "number")
      // The bump is the account's own, not a setting.
      if (name !== "bump") facts[`${TEMPLATE_VALUE}${name}`] = value.toString();
  facts["DLMM Pro config"] =
    template.poolConfig === NO_DLMM_CONFIG ? "none" : template.poolConfig;
  facts[`${TEMPLATE_VALUE}reserved bytes`] = hexOf(template.reserved);
  return facts;
}

export type MultisigFacts = {
  threshold: number;
  /** How many transactions the multisig has had: it rises with every new one. */
  transactions: string;
  members: string[];
  /** Who may change the multisig without its members; the system program's address for nobody. */
  configAuthority: string;
};

/** Anchor's discriminator of a Squads v4 multisig account. */
export const MULTISIG_DISCRIMINATOR = new Uint8Array([
  224, 116, 121, 186, 68, 161, 79, 236,
]);

/**
 * A Squads v4 multisig account as far as the watcher reads it (the layout
 * checked against Squads' SDK on Bench's own multisig, 2026-12-01): 8
 * discriminator, 32 create key, 32 config authority, u16 threshold, u32
 * time lock, u64 transaction index, u64 stale index, an optional rent
 * collector, a bump, then the members, each a key and a byte of rights.
 */
export function readMultisig(data: Uint8Array): MultisigFacts | null {
  if (data.length < 100) return null;
  for (let i = 0; i < 8; i++)
    if (data[i] !== MULTISIG_DISCRIMINATOR[i]) return null;
  const bytes = view(data);
  let at = 94;
  const collector = data[at];
  if (collector !== 0 && collector !== 1) return null;
  at += 1 + collector * 32 + 1;
  if (at + 4 > data.length) return null;
  const count = bytes.getUint32(at, true);
  at += 4;
  if (count > 64 || at + count * 33 > data.length) return null;
  return {
    threshold: bytes.getUint16(72, true),
    transactions: bytes.getBigUint64(78, true).toString(),
    members: Array.from({ length: count }, (_, i) =>
      addressOf(data.subarray(at + i * 33, at + i * 33 + 32))
    ).sort(),
    configAuthority: addressOf(data.subarray(40, 72)),
  };
}

/** `getProgramAccounts`' filters for every member's pull-key account. */
export function pullKeysFilters(encode: (bytes: Uint8Array) => string) {
  return [
    { dataSize: getPullKeysSize() },
    {
      memcmp: {
        offset: 0,
        bytes: encode(new Uint8Array(PULL_KEYS_DISCRIMINATOR)),
      },
    },
  ];
}

/** What Bench's relays send for a member, each with Bench's payer among its signers. */
const WATCHED_INSTRUCTIONS: [string, Uint8Array][] = [
  ["a pull", new Uint8Array(DLMM_WITHDRAW_ALL_DISCRIMINATOR)],
  ["a pull key registered", new Uint8Array(REGISTER_PULL_KEY_DISCRIMINATOR)],
  [
    "a pull key's replacement started",
    new Uint8Array(START_PULL_KEY_RECOVERY_DISCRIMINATOR),
  ],
  [
    "a pull key's replacement cancelled",
    new Uint8Array(CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR),
  ],
];

/** A transaction as `getTransaction` gives it with `encoding: "json"`, as far as it is read. */
export type RpcTransactionJson = {
  meta: {
    err: unknown;
    innerInstructions?:
      { instructions: { programIdIndex: number; data: string }[] }[] | null;
    loadedAddresses?: { writable?: string[]; readonly?: string[] } | null;
  } | null;
  transaction: {
    message: {
      accountKeys: string[];
      header: { numRequiredSignatures: number };
      instructions: { programIdIndex: number; data: string }[];
    };
  };
};

/**
 * What a landed transaction did with a member's pull key or pool through
 * Bench's program (each watched instruction once, top-level or called by
 * another program), and who signed it. Nothing for a failed transaction:
 * it changed nothing.
 */
export function watchedActions(
  found: RpcTransactionJson,
  program: string,
  decode: (base58: string) => Uint8Array
): { actions: string[]; signers: string[] } {
  const { message } = found.transaction;
  const signers = message.accountKeys.slice(
    0,
    message.header.numRequiredSignatures
  );
  if (!found.meta || found.meta.err) return { actions: [], signers };
  const keys = [
    ...message.accountKeys,
    ...(found.meta.loadedAddresses?.writable ?? []),
    ...(found.meta.loadedAddresses?.readonly ?? []),
  ];
  const actions = new Set<string>();
  const all = [
    ...message.instructions,
    ...(found.meta.innerInstructions ?? []).flatMap(
      (inner) => inner.instructions
    ),
  ];
  for (const instruction of all) {
    if (keys[instruction.programIdIndex] !== program) continue;
    let data: Uint8Array;
    try {
      data = decode(instruction.data);
    } catch {
      continue;
    }
    for (const [name, discriminator] of WATCHED_INSTRUCTIONS)
      if (
        data.length >= 8 &&
        discriminator.every((byte, i) => data[i] === byte)
      )
        actions.add(name);
  }
  return { actions: [...actions], signers };
}

/** Each setting whose value differs: its name, what it was and what it is. A setting that is new or gone counts. */
export function changedSettings(
  before: SettingFacts,
  after: SettingFacts
): { name: string; from: string; to: string }[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return names
    .filter((name) => before[name] !== after[name])
    .map((name) => ({
      name,
      from: before[name] ?? "(not there)",
      to: after[name] ?? "(not there)",
    }));
}
