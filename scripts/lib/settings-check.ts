/**
 * Bench's settings on a cluster, read back and compared with what they
 * should be (docs/docs-index.md, step 22, from the outside audit): the
 * admin and one waiting, Bench's payer and one waiting, the approval key,
 * the treasury and the site address each the intended one and none a
 * published test key (F-12, F-26, F-28), the stored template the one
 * the given starting market cap works out to, before launches open (F-10,
 * F-13: neither the freeze nor the launch switch can be undone), and
 * Bench's config on DLMM Pro the given one.
 *
 * A setting whose expected value isn't given isn't compared, and its line
 * says so. What needs no expected value is always checked: nobody waiting
 * to confirm, two different keys, no published test key, the treasury the
 * one the app pins for the cluster (where it pins one), the fee account at
 * its rent minimum, the referral account, and a stored config one Bench's
 * pools can be created through (the program's own check of it).
 *
 * Pure: accounts and expected values in, lines out.
 * scripts/checks/settings.ts reads the cluster and prints them. No
 * server-only code.
 */
import { isAddress, type Address } from "@solana/kit";
import type { DlmmSettings } from "../../app/generated/bench/accounts/dlmmSettings";
import type { Global } from "../../app/generated/bench/accounts/global";
import { PUBLIC_TEST_KEYS } from "../../app/lib/chain/public-test-keys";
import {
  dlmmConfigOf,
  dlmmConfigProblem,
  dlmmTemplateArguments,
  type DlmmTemplateArguments,
} from "../../app/lib/dlmm/bench-settings";
import { solToLamports } from "../../app/lib/launch-template";
import { isReferralAccount } from "../../app/lib/trade/referral";

const ZERO_ADDRESS = "11111111111111111111111111111111";

/**
 * One line of the read-back: a check that held ("ok") or didn't ("FAIL"),
 * or a setting that wasn't compared because its expected value wasn't
 * given ("skip"). `name` says what was asked, `detail` what was found.
 */
export type SettingsLine = {
  result: "ok" | "FAIL" | "skip";
  name: string;
  detail: string;
};

/** The names of the checks that didn't hold, in order. */
export const failedNames = (lines: readonly SettingsLine[]): string[] =>
  lines.filter(({ result }) => result === "FAIL").map(({ name }) => name);

/** The names of the settings that weren't compared, in order. */
export const skippedNames = (lines: readonly SettingsLine[]): string[] =>
  lines.filter(({ result }) => result === "skip").map(({ name }) => name);

/** A template as the admin gives it: its starting market cap M0 in lamports, the tick spacing, and a pull's order where it isn't the default. */
export type TemplateInput = {
  startingMarketCap: bigint;
  tickSpacing: number;
  orderLamports?: bigint;
};

/** What the settings should be. A value that isn't given isn't compared. */
export type SettingsExpected = {
  admin?: Address;
  payer?: Address;
  approval?: Address;
  treasury?: Address;
  /** Bench's site address, e.g. `https://bench.markets`. */
  origin?: string;
  launches?: "open" | "closed";
  frozen?: "yes" | "no";
  template?: TemplateInput;
  /** Bench's config on DLMM Pro, which every pool is created through. */
  config?: Address;
};

/** What scripts/checks/settings.ts read of the cluster. */
export type SettingsRead = {
  /** The global settings; null where the cluster has none. */
  global: Global | null;
  /** Bench's DLMM Pro settings, which hold the template; null until one is set. */
  dlmmSettings: DlmmSettings | null;
  /** What `["bench_fees"]` holds, where Bench's share of the fees collects. */
  benchFeesLamports: bigint;
  /** The rent minimum of an account without data, as `bench_fees` is. */
  rentMinimum: bigint;
  /** The account at the treasury's associated wrapped-SOL address; null where nothing is there, or no treasury is set. */
  referralAccount: { owner: Address; data: Uint8Array } | null;
  /** The account at the address of the config the DLMM Pro settings name; null where nothing is there, or they name none. */
  configAccount: { owner: Address; data: Uint8Array } | null;
  /** The program's PDA `["dlmm_pool_creator"]`: the only pool creator authority Bench's config may name. */
  poolCreator: Address;
  /**
   * The treasury the app pins for this cluster and hands to every browser
   * (app/lib/server/treasury-pins.ts); null or absent where the app reads
   * it from the chain, as on a local chain.
   */
  pinnedTreasury?: Address | null;
};

/**
 * The eleven values `set_dlmm_template` leaves in the settings for a
 * template: what the program must have stored, under the names the
 * account gives them. scripts/set-dlmm-template.ts compares them after it
 * has sent, and the read-back compares the same ones.
 */
export function storedTemplate(values: DlmmTemplateArguments) {
  const { template } = values;
  return {
    startingMarketCap: values.startingMarketCap,
    tickSpacing: template.tickSpacing,
    floorTick: template.floorTick,
    topTick: template.topTick,
    floorSqrtPrice: template.floorSqrtPrice,
    targetIncreaseBps: template.targetIncreaseBps,
    feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
    orderLamports: values.orderLamports,
    orderSaleTokens: values.orderSaleTokens,
    floorArrayIndex: template.floorTickArrayIndex,
    topArrayIndex: template.topTickArrayIndex,
  };
}

/** The site address in the settings, as text. */
export function storedOrigin(
  global: Pick<Global, "passkeyOrigin" | "passkeyOriginLen">
): string {
  return new TextDecoder().decode(
    global.passkeyOrigin.slice(0, global.passkeyOriginLen)
  );
}

/** An address as a line shows it: the all-zero one is a setting nobody has set. */
const shownAddress = (key: string) => (key === ZERO_ADDRESS ? "not set" : key);

/**
 * The read-back's lines, in the settings' order. Throws for an expected
 * template the program would refuse (`dlmmTemplateArguments`), which
 * `parseSettingsArguments` refuses first.
 */
export function settingsChecks(
  read: SettingsRead,
  expected: SettingsExpected
): SettingsLine[] {
  const { global } = read;
  if (!global)
    return [
      {
        result: "FAIL",
        name: "the global settings exist",
        detail: "the cluster has none: scripts/init-global.ts creates them",
      },
    ];

  const lines: SettingsLine[] = [];
  const check = (name: string, ok: boolean, detail = "") => {
    lines.push({ result: ok ? "ok" : "FAIL", name, detail });
  };
  /** A stored value against the expected one, or a line that says it wasn't compared. */
  const compare = (
    what: string,
    flag: string,
    stored: string,
    wanted: string | undefined,
    shown: (value: string) => string = (value) => value
  ) => {
    if (wanted === undefined)
      lines.push({
        result: "skip",
        name: `${what} isn't compared (no ${flag})`,
        detail: `stored: ${shown(stored)}`,
      });
    else
      check(
        `${what} is as expected`,
        stored === wanted,
        stored === wanted
          ? shown(stored)
          : `stored: ${shown(stored)}; expected: ${shown(wanted)}`
      );
  };
  const notTestKey = (what: string, key: Address) => {
    const published = PUBLIC_TEST_KEYS.get(key);
    check(
      `${what} isn't a published test key`,
      published === undefined,
      published === undefined ? "" : `it is ${published}: its secret is public`
    );
  };
  const noneWaiting = (what: string, pending: Address) =>
    check(
      `no ${what} is waiting to confirm`,
      pending === ZERO_ADDRESS,
      pending === ZERO_ADDRESS ? "" : `${pending} is named and hasn't confirmed`
    );

  check("the global settings exist", true);

  compare("the admin", "--admin", global.admin, expected.admin, shownAddress);
  noneWaiting("admin", global.pendingAdmin);
  notTestKey("the admin", global.admin);

  compare(
    "bench_payer",
    "--payer",
    global.benchPayer,
    expected.payer,
    shownAddress
  );
  noneWaiting("payer", global.pendingBenchPayer);
  notTestKey("bench_payer", global.benchPayer);

  compare(
    "the approval key",
    "--approval",
    global.approvalSigner,
    expected.approval,
    shownAddress
  );
  // One key in both roles is the fault. Two keys nobody has set yet aren't
  // one: whether each is set is for --payer and --approval to say.
  check(
    "the approval key isn't bench_payer",
    global.approvalSigner === ZERO_ADDRESS ||
      global.approvalSigner !== global.benchPayer
  );
  notTestKey("the approval key", global.approvalSigner);

  compare(
    "the treasury",
    "--treasury",
    global.treasury,
    expected.treasury,
    shownAddress
  );
  notTestKey("the treasury", global.treasury);
  // A trade names the pinned treasury's wrapped-SOL account, and the fees
  // are swept to the stored one: the two must be one address.
  if (read.pinnedTreasury)
    check(
      "the treasury is the one the app pins for this cluster",
      global.treasury === read.pinnedTreasury,
      global.treasury === read.pinnedTreasury
        ? ""
        : `stored: ${shownAddress(global.treasury)}; the app's pin: ${read.pinnedTreasury} (app/lib/server/treasury-pins.ts)`
    );
  check(
    "bench_fees holds its rent minimum",
    read.benchFeesLamports >= read.rentMinimum,
    `${read.benchFeesLamports} lamports; the minimum is ${read.rentMinimum}`
  );
  const treasurySet = global.treasury !== ZERO_ADDRESS;
  const referral =
    treasurySet && isReferralAccount(read.referralAccount, global.treasury);
  check(
    "the referral account is the treasury's wrapped-SOL account",
    referral,
    referral
      ? ""
      : !treasurySet
        ? "no treasury is set"
        : read.referralAccount
          ? "the account at its address isn't the treasury's wrapped-SOL account"
          : "it doesn't exist: scripts/create-referral-account.ts creates it"
  );

  compare(
    "the passkey origin",
    "--origin",
    storedOrigin(global),
    expected.origin
  );
  compare(
    "the launch switch",
    "--launches",
    global.launchesOpen ? "open" : "closed",
    expected.launches
  );
  compare(
    "the template's freeze",
    "--frozen",
    global.templateFrozen ? "yes" : "no",
    expected.frozen
  );

  const stored = read.dlmmSettings;
  if (!expected.template)
    lines.push({
      result: "skip",
      name: "the template isn't compared (no --template)",
      detail: stored
        ? `stored: M0 ${stored.startingMarketCap} lamports, tick spacing ${stored.tickSpacing}, order ${stored.orderLamports} lamports`
        : "stored: none",
    });
  else if (!stored)
    check(
      "the DLMM Pro settings exist",
      false,
      "the cluster has none: scripts/set-dlmm-template.ts sets the template"
    );
  else
    for (const [field, value] of Object.entries(
      storedTemplate(dlmmTemplateArguments(expected.template))
    )) {
      const got = stored[field as keyof ReturnType<typeof storedTemplate>];
      check(
        `the stored ${field} is the given template's`,
        got === value,
        got === value ? String(got) : `stored: ${got}; expected: ${value}`
      );
    }

  // Bench's config: launches wait while none is named (`DlmmConfigNotSet`).
  const config = dlmmConfigOf(stored);
  compare(
    "Bench's DLMM Pro config",
    "--config",
    config ?? ZERO_ADDRESS,
    expected.config,
    shownAddress
  );
  if (config) {
    const problem = dlmmConfigProblem(read.configAccount, read.poolCreator);
    check(
      "the stored config is one Bench's pools can be created through: DLMM Pro's, a dynamic config of the program's PDA, no permission, no partner share",
      problem === null,
      problem ?? ""
    );
  }
  return lines;
}

// ---------------------------------------------------------------- the script's arguments

/** The clusters the read-back knows: devnet unless a flag says otherwise. */
export type SettingsCluster = "devnet" | "mainnet" | "local";

export type SettingsArguments = {
  cluster: SettingsCluster;
  expected: SettingsExpected;
};

/** The flags that take an address, and the setting each one is the expected value of. */
const ADDRESS_FLAGS = new Map<
  string,
  "admin" | "payer" | "approval" | "treasury" | "config"
>([
  ["--admin", "admin"],
  ["--payer", "payer"],
  ["--approval", "approval"],
  ["--treasury", "treasury"],
  ["--config", "config"],
]);
const SWITCH_FLAGS: ReadonlySet<string> = new Set(["--mainnet", "--local"]);
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...ADDRESS_FLAGS.keys(),
  "--origin",
  "--launches",
  "--frozen",
  "--template",
]);

/** `--template`'s value: "<M0 in SOL> <tick spacing> [order lamports]". */
function parseTemplate(text: string): TemplateInput {
  const refusal = new Error(
    '--template takes "<M0 in SOL> <tick spacing> [order lamports]"'
  );
  const parts = text.trim().split(/\s+/);
  if (parts.length < 2 || parts.length > 3) throw refusal;
  const [sol, spacing, order] = parts;
  if (!/^[0-9]+$/.test(spacing) || !Number.isSafeInteger(Number(spacing)))
    throw refusal;
  if (order !== undefined && !/^[0-9]+$/.test(order)) throw refusal;
  let startingMarketCap: bigint;
  try {
    startingMarketCap = solToLamports(sol);
  } catch {
    throw refusal;
  }
  const template: TemplateInput = {
    startingMarketCap,
    tickSpacing: Number(spacing),
    ...(order === undefined ? {} : { orderLamports: BigInt(order) }),
  };
  // A template the program would refuse can't be the stored one: said here,
  // with the program's reason.
  try {
    dlmmTemplateArguments(template);
  } catch (error) {
    throw new Error(
      `--template isn't one the program accepts: ${error instanceof Error ? error.message : "refused"}`
    );
  }
  return template;
}

/**
 * The read-back's arguments. Throws, in fixed words, for anything that
 * isn't one of its flags with a value it can take: a mistyped flag would
 * otherwise be a setting silently not compared. No refusal quotes an
 * argument, since an RPC URL pasted here by habit may carry an API key.
 */
export function parseSettingsArguments(
  args: readonly string[]
): SettingsArguments {
  const expected: SettingsExpected = {};
  const seen = new Set<string>();
  for (let at = 0; at < args.length; at++) {
    const flag = args[at];
    if (!SWITCH_FLAGS.has(flag) && !VALUE_FLAGS.has(flag))
      throw new Error(
        "an argument isn't one of this script's flags (the RPC URL is never an argument: it comes from SOLANA_RPC_URL or MAINNET_RPC_URL)"
      );
    if (seen.has(flag)) throw new Error(`${flag} is given twice`);
    seen.add(flag);
    if (SWITCH_FLAGS.has(flag)) continue;

    const value = args[++at];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    const setting = ADDRESS_FLAGS.get(flag);
    if (setting) {
      if (!isAddress(value)) throw new Error(`${flag} takes a Solana address`);
      expected[setting] = value;
    } else if (flag === "--origin") {
      if (value === "") throw new Error("--origin takes a site address");
      expected.origin = value;
    } else if (flag === "--launches") {
      if (value !== "open" && value !== "closed")
        throw new Error("--launches takes open or closed");
      expected.launches = value;
    } else if (flag === "--frozen") {
      if (value !== "yes" && value !== "no")
        throw new Error("--frozen takes yes or no");
      expected.frozen = value;
    } else expected.template = parseTemplate(value);
  }
  if (seen.has("--mainnet") && seen.has("--local"))
    throw new Error("--mainnet and --local can't go together");
  return {
    cluster: seen.has("--mainnet")
      ? "mainnet"
      : seen.has("--local")
        ? "local"
        : "devnet",
    expected,
  };
}
