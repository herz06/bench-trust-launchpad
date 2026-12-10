/**
 * Stand-in accounts and answers for the watcher's tests: Bench's settings,
 * template and pull-key accounts as the generated client encodes them, a
 * program data account's head and a Squads multisig by their layouts.
 */
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
} from "@solana/kit";
import {
  getDlmmSettingsEncoder,
  getGlobalEncoder,
  getPullKeysEncoder,
} from "../../generated/bench";
import { MULTISIG_DISCRIMINATOR } from "./chain";

/** A distinct, valid address: every byte `seed`, the first `index`. */
export function testAddress(seed: number, index = 0): Address {
  const bytes = new Uint8Array(32).fill(seed);
  bytes[0] = index;
  return getAddressDecoder().decode(bytes);
}

export type TestGlobal = {
  admin: Address;
  pendingAdmin: Address;
  benchPayer: Address;
  pendingBenchPayer: Address;
  approvalSigner: Address;
  treasury: Address;
  passkeyOrigin: string;
  launchesOpen: boolean;
  templateFrozen: boolean;
  /** One of the retired bytes, to change what no field names. */
  retiredByte?: number;
};

export const NOBODY = "11111111111111111111111111111111" as Address;

export const GLOBAL: TestGlobal = {
  admin: testAddress(1),
  pendingAdmin: NOBODY,
  benchPayer: testAddress(2),
  pendingBenchPayer: NOBODY,
  approvalSigner: testAddress(3),
  treasury: testAddress(4),
  passkeyOrigin: "https://bench.markets",
  launchesOpen: false,
  templateFrozen: false,
};

export function globalBytes(of: Partial<TestGlobal> = {}): Uint8Array {
  const global = { ...GLOBAL, ...of };
  const origin = new TextEncoder().encode(global.passkeyOrigin);
  const padded = new Uint8Array(64);
  padded.set(origin);
  const retired = new Uint8Array(76);
  retired[10] = global.retiredByte ?? 0;
  return new Uint8Array(
    getGlobalEncoder().encode({
      admin: global.admin,
      passkeyOriginLen: origin.length,
      passkeyOrigin: padded,
      bump: 254,
      benchPayer: global.benchPayer,
      approvalSigner: global.approvalSigner,
      launchesOpen: global.launchesOpen,
      templateFrozen: global.templateFrozen,
      retired,
      treasury: global.treasury,
      benchFeesBump: 253,
      pendingBenchPayer: global.pendingBenchPayer,
      pendingAdmin: global.pendingAdmin,
      retiredSwitch: 0,
      reserved: new Uint8Array(16),
    })
  );
}

export const TEMPLATE = {
  startingMarketCap: 100_000_000_000n,
  tickSpacing: 32,
  floorTick: -23_040,
  topTick: 443_616,
  floorSqrtPrice: 5_832_000_000_000_000_000n,
  targetIncreaseBps: 2_500n,
  feeSqrtPriceStepBps: 15_968,
  orderLamports: 1_000_000n,
  orderSaleTokens: 10_000_000n,
  floorArrayIndex: -9,
  topArrayIndex: 168,
};

/** Bench's config on DLMM Pro, which the same account names beside the template. */
export const POOL_CONFIG = address(
  "DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2"
);

export function templateBytes(
  of: Partial<typeof TEMPLATE> = {},
  poolConfig: Address = POOL_CONFIG
): Uint8Array {
  return new Uint8Array(
    getDlmmSettingsEncoder().encode({
      ...TEMPLATE,
      ...of,
      bump: 252,
      poolConfig,
      reserved: new Uint8Array(32),
    })
  );
}

/** A member's pull-key account: its owner, how many keys it holds and its counter. */
export function pullKeysBytes(
  owner: Address,
  counter: bigint,
  keyCount = 1
): Uint8Array {
  const key = (fill: number) => new Uint8Array(33).fill(fill);
  return new Uint8Array(
    getPullKeysEncoder().encode({
      owner,
      keys: [
        key(keyCount > 0 ? 7 : 0),
        key(keyCount > 1 ? 8 : 0),
        key(0),
        key(0),
      ],
      keyCount,
      counter,
      recoveryKey: key(0),
      recoveryStartedAt: 0n,
      bump: 251,
    })
  );
}

/** A program data account's head: deployed in `slot`, upgradeable by `authority` (null: by nobody), then some of its code. */
export function programDataBytes(
  slot: bigint,
  authority: Address | null
): Uint8Array {
  const bytes = new Uint8Array(45 + 20);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 3, true);
  view.setBigUint64(4, slot, true);
  if (authority) {
    bytes[12] = 1;
    bytes.set(getAddressEncoder().encode(authority), 13);
  }
  return bytes;
}

/** A Squads v4 multisig account, by its layout (chain.ts: readMultisig). */
export function multisigBytes(of: {
  threshold: number;
  transactions: bigint;
  members: Address[];
  configAuthority?: Address;
  rentCollector?: Address;
}): Uint8Array {
  const collector = of.rentCollector ? 33 : 1;
  const bytes = new Uint8Array(94 + collector + 1 + 4 + of.members.length * 33);
  const view = new DataView(bytes.buffer);
  bytes.set(MULTISIG_DISCRIMINATOR, 0);
  bytes.set(getAddressEncoder().encode(testAddress(9)), 8);
  bytes.set(getAddressEncoder().encode(of.configAuthority ?? NOBODY), 40);
  view.setUint16(72, of.threshold, true);
  view.setBigUint64(78, of.transactions, true);
  // The stale index beside it is another number: reading the wrong one shows.
  view.setBigUint64(86, of.transactions > 3n ? of.transactions - 3n : 0n, true);
  let at = 94;
  if (of.rentCollector) {
    bytes[at] = 1;
    bytes.set(getAddressEncoder().encode(of.rentCollector), at + 1);
  }
  at += collector;
  bytes[at] = 255;
  at += 1;
  view.setUint32(at, of.members.length, true);
  at += 4;
  of.members.forEach((member, i) => {
    bytes.set(getAddressEncoder().encode(member), at + i * 33);
    bytes[at + i * 33 + 32] = 7;
  });
  return bytes;
}
