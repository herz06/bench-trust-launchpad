/**
 * The settings' read-back (settings-check.ts): on settings as they should
 * be every line is "ok"; each setting that isn't, taken one at a time,
 * fails exactly its own check; a setting whose expected value isn't given
 * is a "skip" line and no check; and the script's arguments. No network:
 *   bun test --conditions=react-server scripts/lib/settings-check.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  getAddressDecoder,
  getAddressEncoder,
  type Address,
} from "@solana/kit";
import {
  getDlmmSettingsDecoder,
  getDlmmSettingsEncoder,
  getGlobalDecoder,
  getGlobalEncoder,
  type DlmmSettings,
  type Global,
} from "../../app/generated/bench";
import { PUBLIC_TEST_KEYS } from "../../app/lib/chain/public-test-keys";
import { DLMM_DYNAMIC_CONFIG_SIZE } from "../../app/lib/dlmm/accounts";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  DYNAMIC_CONFIG_DISCRIMINATOR,
} from "../../app/lib/dlmm/program";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import {
  failedNames,
  parseSettingsArguments,
  settingsChecks,
  skippedNames,
  storedOrigin,
  storedTemplate,
  type SettingsExpected,
  type SettingsRead,
} from "./settings-check";

const ZERO = "11111111111111111111111111111111" as Address;
/** An address that is nobody's: 32 times the same byte. */
const addressOf = (byte: number) =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));
const ADMIN = "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83" as Address;
const PAYER = addressOf(2);
const APPROVAL = addressOf(3);
const TREASURY = addressOf(4);
const STRANGER = addressOf(5);
const ORIGIN = "https://bench.markets";
const RENT_MINIMUM = 650_240n;
const TEMPLATE = { startingMarketCap: 100_000_000_000n, tickSpacing: 32 };

/** The global settings as the program stores them, with `fields` in the place of a finished setup's. */
function globalWith(
  fields: Partial<
    Pick<
      Global,
      | "admin"
      | "benchPayer"
      | "approvalSigner"
      | "treasury"
      | "pendingAdmin"
      | "pendingBenchPayer"
      | "launchesOpen"
      | "templateFrozen"
    >
  > & { origin?: string } = {}
): Global {
  const origin = new TextEncoder().encode(fields.origin ?? ORIGIN);
  const passkeyOrigin = new Uint8Array(64);
  passkeyOrigin.set(origin);
  return getGlobalDecoder().decode(
    getGlobalEncoder().encode({
      admin: ADMIN,
      passkeyOriginLen: origin.length,
      passkeyOrigin,
      bump: 255,
      benchPayer: PAYER,
      approvalSigner: APPROVAL,
      launchesOpen: false,
      templateFrozen: true,
      retired: new Uint8Array(76),
      treasury: TREASURY,
      benchFeesBump: 254,
      pendingBenchPayer: ZERO,
      pendingAdmin: ZERO,
      retiredSwitch: 0,
      reserved: new Uint8Array(16),
      ...fields,
    })
  );
}

/** What the settings hold where they name no config: 32 zero bytes. */
const NO_CONFIG = "11111111111111111111111111111111" as Address;
/** Bench's config, and the program's PDA that is its only pool creator authority. */
const CONFIG = "DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2" as Address;
const PDA = "DSkkQD2ZyLwz39Ek36CRHrjsnQxBR95BUN6q41ME3Kj6" as Address;

/** A dynamic config of DLMM Pro's for `authority`, as DLMM Pro lays it out, with `change` made to its bytes. */
function configAccount(
  authority: Address = PDA,
  change: (data: Uint8Array) => void = () => {}
) {
  const data = new Uint8Array(DLMM_DYNAMIC_CONFIG_SIZE);
  data.set(DYNAMIC_CONFIG_DISCRIMINATOR, 0);
  data.set(getAddressEncoder().encode(authority), 24);
  change(data);
  return { owner: DLMM_PRO_PROGRAM_ADDRESS, data };
}

/** The DLMM Pro settings as `set_dlmm_template` leaves them for 100 SOL at tick spacing 32, with `fields` changed. */
function settingsWith(fields: Partial<DlmmSettings> = {}): DlmmSettings {
  const values = dlmmTemplateArguments(TEMPLATE);
  return getDlmmSettingsDecoder().decode(
    getDlmmSettingsEncoder().encode({
      startingMarketCap: values.startingMarketCap,
      tickSpacing: values.tickSpacing,
      floorTick: values.floorTick,
      topTick: values.template.topTick,
      floorSqrtPrice: values.template.floorSqrtPrice,
      targetIncreaseBps: values.template.targetIncreaseBps,
      feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
      orderLamports: values.orderLamports,
      orderSaleTokens: values.orderSaleTokens,
      floorArrayIndex: values.template.floorTickArrayIndex,
      topArrayIndex: values.template.topTickArrayIndex,
      bump: 255,
      // Set by `set_dlmm_config`, on its own.
      poolConfig: CONFIG,
      reserved: new Uint8Array(32),
      ...fields,
    })
  );
}

/** A wrapped-SOL account of `owner`'s as the Token program keeps it, with `change` made to its bytes. */
function wrappedSolAccount(
  owner: Address,
  change: (data: Uint8Array) => void = () => {}
) {
  const data = new Uint8Array(165);
  data.set(getAddressEncoder().encode(WSOL_MINT_ADDRESS), 0);
  data.set(getAddressEncoder().encode(owner), 32);
  data[108] = 1;
  change(data);
  return { owner: TOKEN_PROGRAM_ADDRESS, data };
}

/** What the script read of a finished setup, with `change` in the place of some of it. */
const readWith = (change: Partial<SettingsRead> = {}): SettingsRead => ({
  global: globalWith(),
  dlmmSettings: settingsWith(),
  benchFeesLamports: RENT_MINIMUM,
  rentMinimum: RENT_MINIMUM,
  referralAccount: wrappedSolAccount(TREASURY),
  configAccount: configAccount(),
  poolCreator: PDA,
  ...change,
});

/** Every expected value, for the finished setup. */
const EXPECTED: SettingsExpected = {
  admin: ADMIN,
  payer: PAYER,
  approval: APPROVAL,
  treasury: TREASURY,
  origin: ORIGIN,
  launches: "closed",
  frozen: "yes",
  template: TEMPLATE,
  config: CONFIG,
};

const CONFIG_USABLE =
  "the stored config is one Bench's pools can be created through: DLMM Pro's, a dynamic config of the program's PDA, no permission, no partner share";

const failing = (
  change: Partial<SettingsRead>,
  expected: SettingsExpected = EXPECTED
) => failedNames(settingsChecks(readWith(change), expected));

const TEMPLATE_FIELDS = [
  "startingMarketCap",
  "tickSpacing",
  "floorTick",
  "topTick",
  "floorSqrtPrice",
  "targetIncreaseBps",
  "feeSqrtPriceStepBps",
  "orderLamports",
  "orderSaleTokens",
  "floorArrayIndex",
  "topArrayIndex",
] as const;

describe("settings as they should be", () => {
  test("every line is ok, and with every expected value given nothing is left uncompared", () => {
    const lines = settingsChecks(readWith(), EXPECTED);
    expect(lines.map(({ result }) => result)).toEqual(
      new Array(lines.length).fill("ok")
    );
    expect(lines.map(({ name }) => name)).toEqual([
      "the global settings exist",
      "the admin is as expected",
      "no admin is waiting to confirm",
      "the admin isn't a published test key",
      "bench_payer is as expected",
      "no payer is waiting to confirm",
      "bench_payer isn't a published test key",
      "the approval key is as expected",
      "the approval key isn't bench_payer",
      "the approval key isn't a published test key",
      "the treasury is as expected",
      "the treasury isn't a published test key",
      "bench_fees holds its rent minimum",
      "the referral account is the treasury's wrapped-SOL account",
      "the passkey origin is as expected",
      "the launch switch is as expected",
      "the template's freeze is as expected",
      ...TEMPLATE_FIELDS.map(
        (field) => `the stored ${field} is the given template's`
      ),
      "Bench's DLMM Pro config is as expected",
      CONFIG_USABLE,
    ]);
    // What was found stands beside each comparison.
    const detail = Object.fromEntries(
      lines.map(({ name, detail }) => [name, detail])
    );
    expect(detail["the admin is as expected"]).toBe(ADMIN);
    expect(detail["the passkey origin is as expected"]).toBe(ORIGIN);
    expect(detail["the launch switch is as expected"]).toBe("closed");
    expect(detail["the template's freeze is as expected"]).toBe("yes");
    expect(detail["bench_fees holds its rent minimum"]).toBe(
      "650240 lamports; the minimum is 650240"
    );
    expect(detail["the stored floorTick is the given template's"]).toBe(
      "-53472"
    );
  });

  test("the template's eleven stored values, for 100 SOL at tick spacing 32 with the default order", () => {
    expect(storedTemplate(dlmmTemplateArguments(TEMPLATE))).toEqual({
      startingMarketCap: 100_000_000_000n,
      tickSpacing: 32,
      floorTick: -53_472,
      topTick: 443_616,
      floorSqrtPrice: 1_273_057_583_493_198_633n,
      // The program's own tests launch with it (anchor/programs/bench/tests/common/dlmm.rs: TARGET_BPS).
      targetIncreaseBps: 621_711_786_060_421n,
      feeSqrtPriceStepBps: 15_968,
      orderLamports: 1_000_000n,
      orderSaleTokens: 104_981_639n,
      floorArrayIndex: -14,
      topArrayIndex: 108,
    });
    expect(
      Object.keys(storedTemplate(dlmmTemplateArguments(TEMPLATE)))
    ).toEqual([...TEMPLATE_FIELDS]);
    // An order given is the order compared.
    expect(
      failing({}, { template: { ...TEMPLATE, orderLamports: 1_000_000n } })
    ).toEqual([]);
  });

  test("launches open, and a template not frozen yet, where that is what is expected", () => {
    expect(
      failing(
        { global: globalWith({ launchesOpen: true }) },
        { ...EXPECTED, launches: "open" }
      )
    ).toEqual([]);
    expect(
      failing(
        { global: globalWith({ templateFrozen: false }) },
        { ...EXPECTED, frozen: "no" }
      )
    ).toEqual([]);
  });

  test("more in bench_fees than its minimum is fees waiting for the sweep", () => {
    expect(failing({ benchFeesLamports: RENT_MINIMUM + 5_000_000n })).toEqual(
      []
    );
  });
});

describe("a setting whose expected value isn't given", () => {
  test("isn't compared, and its line says so with what is stored", () => {
    const lines = settingsChecks(readWith(), {});
    expect(failedNames(lines)).toEqual([]);
    expect(
      lines
        .filter(({ result }) => result === "skip")
        .map(({ name, detail }) => `${name}: ${detail}`)
    ).toEqual([
      `the admin isn't compared (no --admin): stored: ${ADMIN}`,
      `bench_payer isn't compared (no --payer): stored: ${PAYER}`,
      `the approval key isn't compared (no --approval): stored: ${APPROVAL}`,
      `the treasury isn't compared (no --treasury): stored: ${TREASURY}`,
      `the passkey origin isn't compared (no --origin): stored: ${ORIGIN}`,
      "the launch switch isn't compared (no --launches): stored: closed",
      "the template's freeze isn't compared (no --frozen): stored: yes",
      "the template isn't compared (no --template): stored: M0 100000000000 lamports, tick spacing 32, order 1000000 lamports",
      `Bench's DLMM Pro config isn't compared (no --config): stored: ${CONFIG}`,
    ]);
    // What needs no expected value is checked all the same.
    expect(
      lines.filter(({ result }) => result === "ok").map(({ name }) => name)
    ).toEqual([
      "the global settings exist",
      "no admin is waiting to confirm",
      "the admin isn't a published test key",
      "no payer is waiting to confirm",
      "bench_payer isn't a published test key",
      "the approval key isn't bench_payer",
      "the approval key isn't a published test key",
      "the treasury isn't a published test key",
      "bench_fees holds its rent minimum",
      "the referral account is the treasury's wrapped-SOL account",
      CONFIG_USABLE,
    ]);
  });

  test("one flag given compares that setting alone: a wrong value elsewhere goes unnoticed, and is listed as not compared", () => {
    const wrongElsewhere = readWith({
      global: globalWith({
        treasury: STRANGER,
        origin: "https://elsewhere.example",
      }),
      referralAccount: wrappedSolAccount(STRANGER),
      dlmmSettings: settingsWith({ floorTick: 0 }),
    });
    const lines = settingsChecks(wrongElsewhere, { admin: ADMIN });
    expect(failedNames(lines)).toEqual([]);
    expect(skippedNames(lines)).toEqual([
      "bench_payer isn't compared (no --payer)",
      "the approval key isn't compared (no --approval)",
      "the treasury isn't compared (no --treasury)",
      "the passkey origin isn't compared (no --origin)",
      "the launch switch isn't compared (no --launches)",
      "the template's freeze isn't compared (no --frozen)",
      "the template isn't compared (no --template)",
      "Bench's DLMM Pro config isn't compared (no --config)",
    ]);
  });

  test("settings nobody has set yet show as such", () => {
    const fresh = readWith({
      global: globalWith({
        benchPayer: ZERO,
        approvalSigner: ZERO,
        treasury: ZERO,
      }),
      dlmmSettings: null,
      referralAccount: null,
      benchFeesLamports: 0n,
    });
    const lines = settingsChecks(fresh, { admin: ADMIN, origin: ORIGIN });
    const detail = Object.fromEntries(
      lines.map(({ name, detail }) => [name, detail])
    );
    expect(detail["bench_payer isn't compared (no --payer)"]).toBe(
      "stored: not set"
    );
    expect(detail["the treasury isn't compared (no --treasury)"]).toBe(
      "stored: not set"
    );
    expect(detail["the template isn't compared (no --template)"]).toBe(
      "stored: none"
    );
    // No settings name no config, and there is no config to check.
    expect(detail["Bench's DLMM Pro config isn't compared (no --config)"]).toBe(
      "stored: not set"
    );
    expect(lines.some(({ name }) => name === CONFIG_USABLE)).toBe(false);
    // Two keys nobody has set aren't one key in two roles. What a finished
    // setup needs and this one lacks still fails.
    expect(failedNames(lines)).toEqual([
      "bench_fees holds its rent minimum",
      "the referral account is the treasury's wrapped-SOL account",
    ]);
    expect(
      detail["the referral account is the treasury's wrapped-SOL account"]
    ).toBe("no treasury is set");
    // An unset setting isn't the expected one, and can be expected as unset.
    expect(failedNames(settingsChecks(fresh, { payer: PAYER }))).toContain(
      "bench_payer is as expected"
    );
    expect(failedNames(settingsChecks(fresh, { payer: ZERO }))).not.toContain(
      "bench_payer is as expected"
    );
  });
});

describe("each setting that isn't what it should be fails its own check, and only that", () => {
  test("no global settings at all: that alone", () => {
    expect(settingsChecks(readWith({ global: null }), EXPECTED)).toEqual([
      {
        result: "FAIL",
        name: "the global settings exist",
        detail: "the cluster has none: scripts/init-global.ts creates them",
      },
    ]);
  });

  test("another admin; an admin waiting to confirm", () => {
    expect(failing({ global: globalWith({ admin: STRANGER }) })).toEqual([
      "the admin is as expected",
    ]);
    const lines = settingsChecks(
      readWith({ global: globalWith({ admin: STRANGER }) }),
      EXPECTED
    );
    expect(lines.find(({ result }) => result === "FAIL")?.detail).toBe(
      `stored: ${STRANGER}; expected: ${ADMIN}`
    );
    expect(failing({ global: globalWith({ pendingAdmin: STRANGER }) })).toEqual(
      ["no admin is waiting to confirm"]
    );
  });

  test("another payer; a payer waiting to confirm (it could still confirm after the admin has moved)", () => {
    expect(failing({ global: globalWith({ benchPayer: STRANGER }) })).toEqual([
      "bench_payer is as expected",
    ]);
    expect(
      failing({ global: globalWith({ pendingBenchPayer: STRANGER }) })
    ).toEqual(["no payer is waiting to confirm"]);
  });

  test("another approval key; one key as payer and approval key", () => {
    expect(
      failing({ global: globalWith({ approvalSigner: STRANGER }) })
    ).toEqual(["the approval key is as expected"]);
    expect(
      failing(
        { global: globalWith({ approvalSigner: PAYER }) },
        { ...EXPECTED, approval: PAYER }
      )
    ).toEqual(["the approval key isn't bench_payer"]);
    expect(failing({ global: globalWith({ approvalSigner: PAYER }) })).toEqual([
      "the approval key is as expected",
      "the approval key isn't bench_payer",
    ]);
  });

  test("another treasury: its own check, and the referral account, which is the stored treasury's", () => {
    expect(failing({ global: globalWith({ treasury: STRANGER }) })).toEqual([
      "the treasury is as expected",
      "the referral account is the treasury's wrapped-SOL account",
    ]);
    // With the stored treasury's own account there, only the comparison fails.
    expect(
      failing({
        global: globalWith({ treasury: STRANGER }),
        referralAccount: wrappedSolAccount(STRANGER),
      })
    ).toEqual(["the treasury is as expected"]);
  });

  test("a treasury other than the one the app pins for the cluster: trades would name one address and the fees be swept to another", () => {
    // The app's pin is the stored treasury: its own line, and it holds.
    const pinned = settingsChecks(
      readWith({ pinnedTreasury: TREASURY }),
      EXPECTED
    );
    expect(failedNames(pinned)).toEqual([]);
    expect(pinned.filter(({ name }) => name.includes("the app pins"))).toEqual([
      {
        result: "ok",
        name: "the treasury is the one the app pins for this cluster",
        detail: "",
      },
    ]);
    // Another pin fails that check alone, whatever --treasury says.
    expect(failing({ pinnedTreasury: STRANGER })).toEqual([
      "the treasury is the one the app pins for this cluster",
    ]);
    const { treasury: _treasury, ...withoutTreasury } = EXPECTED;
    void _treasury;
    expect(failing({ pinnedTreasury: STRANGER }, withoutTreasury)).toEqual([
      "the treasury is the one the app pins for this cluster",
    ]);
    const [line] = settingsChecks(
      readWith({ pinnedTreasury: STRANGER }),
      EXPECTED
    ).filter(({ result }) => result === "FAIL");
    expect(line.detail).toBe(
      `stored: ${TREASURY}; the app's pin: ${STRANGER} (app/lib/server/treasury-pins.ts)`
    );
    // Where the app pins none (a local chain), there is no such line.
    for (const pinnedTreasury of [null, undefined])
      expect(
        settingsChecks(readWith({ pinnedTreasury }), EXPECTED).some(
          ({ name }) => name.includes("the app pins")
        )
      ).toBe(false);
  });

  test("a published test key in any role, each of the published ones", () => {
    expect(PUBLIC_TEST_KEYS.size).toBe(2);
    for (const [key, name] of PUBLIC_TEST_KEYS) {
      const published = key as Address;
      const roles = [
        ["admin", "the admin"],
        ["benchPayer", "bench_payer"],
        ["approvalSigner", "the approval key"],
        ["treasury", "the treasury"],
      ] as const;
      for (const [field, what] of roles) {
        // Expected to be that very key: only its being published is the fault.
        const lines = settingsChecks(
          readWith({
            global: globalWith({ [field]: published }),
            referralAccount: wrappedSolAccount(
              field === "treasury" ? published : TREASURY
            ),
          }),
          {}
        );
        expect(failedNames(lines)).toEqual([
          `${what} isn't a published test key`,
        ]);
        expect(lines.find(({ result }) => result === "FAIL")?.detail).toBe(
          `it is ${name}: its secret is public`
        );
      }
    }
  });

  test("bench_fees below its rent minimum", () => {
    expect(failing({ benchFeesLamports: RENT_MINIMUM - 1n })).toEqual([
      "bench_fees holds its rent minimum",
    ]);
    expect(failing({ benchFeesLamports: 0n })).toEqual([
      "bench_fees holds its rent minimum",
    ]);
  });

  test("no referral account, or an account there that isn't the treasury's wrapped SOL", () => {
    const REFERRAL =
      "the referral account is the treasury's wrapped-SOL account";
    const detailOf = (referralAccount: SettingsRead["referralAccount"]) => {
      const lines = settingsChecks(readWith({ referralAccount }), EXPECTED);
      expect(failedNames(lines)).toEqual([REFERRAL]);
      return lines.find(({ result }) => result === "FAIL")?.detail;
    };
    expect(detailOf(null)).toBe(
      "it doesn't exist: scripts/create-referral-account.ts creates it"
    );
    const wrong =
      "the account at its address isn't the treasury's wrapped-SOL account";
    // Someone else's, another mint's, never initialized, frozen, of another
    // size, and not the Token program's.
    expect(detailOf(wrappedSolAccount(STRANGER))).toBe(wrong);
    expect(
      detailOf(
        wrappedSolAccount(TREASURY, (data) =>
          data.set(getAddressEncoder().encode(STRANGER), 0)
        )
      )
    ).toBe(wrong);
    expect(
      detailOf(wrappedSolAccount(TREASURY, (data) => (data[108] = 0)))
    ).toBe(wrong);
    expect(
      detailOf(wrappedSolAccount(TREASURY, (data) => (data[108] = 2)))
    ).toBe(wrong);
    expect(
      detailOf({
        owner: TOKEN_PROGRAM_ADDRESS,
        data: wrappedSolAccount(TREASURY).data.slice(0, 164),
      })
    ).toBe(wrong);
    expect(detailOf({ ...wrappedSolAccount(TREASURY), owner: STRANGER })).toBe(
      wrong
    );
  });

  test("another site address, also one that only begins or ends the same", () => {
    for (const origin of [
      "https://bench.example",
      "https://bench.markets.example",
      "https://bench.market",
      "http://bench.markets",
    ])
      expect(failing({ global: globalWith({ origin }) })).toEqual([
        "the passkey origin is as expected",
      ]);
    // The stored length decides, not what lies after it.
    const global = globalWith();
    expect(storedOrigin({ ...global, passkeyOriginLen: 5 })).toBe("https");
  });

  test("the launch switch and the freeze, each way round", () => {
    expect(failing({ global: globalWith({ launchesOpen: true }) })).toEqual([
      "the launch switch is as expected",
    ]);
    expect(failing({}, { ...EXPECTED, launches: "open" })).toEqual([
      "the launch switch is as expected",
    ]);
    expect(failing({ global: globalWith({ templateFrozen: false }) })).toEqual([
      "the template's freeze is as expected",
    ]);
    expect(failing({}, { ...EXPECTED, frozen: "no" })).toEqual([
      "the template's freeze is as expected",
    ]);
  });

  test("each of the template's eleven stored values, off by one", () => {
    const good = settingsWith();
    for (const field of TEMPLATE_FIELDS) {
      const value = good[field];
      const off = typeof value === "bigint" ? value + 1n : value + 1;
      const lines = settingsChecks(
        readWith({ dlmmSettings: settingsWith({ [field]: off }) }),
        EXPECTED
      );
      expect(failedNames(lines)).toEqual([
        `the stored ${field} is the given template's`,
      ]);
      expect(lines.find(({ result }) => result === "FAIL")?.detail).toBe(
        `stored: ${off}; expected: ${value}`
      );
    }
  });

  test("a template for another starting market cap, tick spacing or order; no template at all", () => {
    // Another M0 moves what follows from it.
    expect(
      failing(
        {},
        {
          ...EXPECTED,
          template: { ...TEMPLATE, startingMarketCap: 50_000_000_000n },
        }
      )
    ).toContain("the stored startingMarketCap is the given template's");
    expect(
      failing({}, { ...EXPECTED, template: { ...TEMPLATE, tickSpacing: 64 } })
    ).toContain("the stored tickSpacing is the given template's");
    expect(
      failing(
        {},
        { ...EXPECTED, template: { ...TEMPLATE, orderLamports: 2_000_000n } }
      )
    ).toEqual([
      "the stored orderLamports is the given template's",
      "the stored orderSaleTokens is the given template's",
    ]);
    expect(failing({ dlmmSettings: null })).toEqual([
      "the DLMM Pro settings exist",
      "Bench's DLMM Pro config is as expected",
    ]);
  });

  test("another config, or none yet: its comparison alone", () => {
    const OTHER_CONFIG = addressOf(6);
    expect(
      failing({ dlmmSettings: settingsWith({ poolConfig: OTHER_CONFIG }) })
    ).toEqual(["Bench's DLMM Pro config is as expected"]);
    const none = settingsChecks(
      readWith({
        dlmmSettings: settingsWith({ poolConfig: NO_CONFIG }),
        configAccount: null,
      }),
      EXPECTED
    );
    expect(failedNames(none)).toEqual([
      "Bench's DLMM Pro config is as expected",
    ]);
    expect(none.find(({ result }) => result === "FAIL")?.detail).toBe(
      `stored: not set; expected: ${CONFIG}`
    );
    // None is what is expected before the admin sets it.
    expect(
      failing(
        {
          dlmmSettings: settingsWith({ poolConfig: NO_CONFIG }),
          configAccount: null,
        },
        { ...EXPECTED, config: NO_CONFIG }
      )
    ).toEqual([]);
  });

  test("a stored config the program would refuse now: nothing there, another program's, another pool creator, a permission, a partner share", () => {
    const detailOf = (account: SettingsRead["configAccount"]) => {
      const lines = settingsChecks(
        readWith({ configAccount: account }),
        EXPECTED
      );
      expect(failedNames(lines)).toEqual([CONFIG_USABLE]);
      return lines.find(({ result }) => result === "FAIL")?.detail;
    };
    expect(detailOf(null)).toBe("nothing lives at that address");
    expect(detailOf({ ...configAccount(), owner: STRANGER })).toBe(
      "the account there isn't DLMM Pro's"
    );
    expect(detailOf(configAccount(PDA, (data) => (data[0] ^= 1)))).toBe(
      "the account there isn't a dynamic config of DLMM Pro's"
    );
    expect(detailOf(configAccount(STRANGER))).toBe(
      `its pool creator authority is ${STRANGER}, not the program's PDA ${PDA}`
    );
    expect(detailOf(configAccount(PDA, (data) => (data[56] = 1)))).toBe(
      "it carries a permission (1)"
    );
    expect(detailOf(configAccount(PDA, (data) => (data[72] = 100)))).toBe(
      "it gives a partner 100 bps of Meteora's part of each fee"
    );
  });
});

describe("the read-back's arguments", () => {
  test("every flag, in any order", () => {
    expect(
      parseSettingsArguments([
        "--template",
        "100 32",
        "--mainnet",
        "--admin",
        ADMIN,
        "--payer",
        PAYER,
        "--approval",
        APPROVAL,
        "--treasury",
        TREASURY,
        "--origin",
        ORIGIN,
        "--launches",
        "closed",
        "--frozen",
        "yes",
        "--config",
        CONFIG,
      ])
    ).toEqual({ cluster: "mainnet", expected: EXPECTED });
    expect(parseSettingsArguments([])).toEqual({
      cluster: "devnet",
      expected: {},
    });
    expect(parseSettingsArguments(["--local", "--launches", "open"])).toEqual({
      cluster: "local",
      expected: { launches: "open" },
    });
    expect(parseSettingsArguments(["--frozen", "no"]).expected).toEqual({
      frozen: "no",
    });
  });

  test("the template as set-dlmm-template.ts takes it: M0 in SOL, the tick spacing, and the order where it is given", () => {
    expect(
      parseSettingsArguments(["--template", "100 32"]).expected.template
    ).toEqual({ startingMarketCap: 100_000_000_000n, tickSpacing: 32 });
    expect(
      parseSettingsArguments(["--template", "250.5 64"]).expected.template
    ).toEqual({ startingMarketCap: 250_500_000_000n, tickSpacing: 64 });
    expect(
      parseSettingsArguments(["--template", " 0.5  32 2000000 "]).expected
        .template
    ).toEqual({
      startingMarketCap: 500_000_000n,
      tickSpacing: 32,
      orderLamports: 2_000_000n,
    });
  });

  test("anything else is refused in fixed words", () => {
    const refused = (args: string[]) => {
      try {
        parseSettingsArguments(args);
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    };
    expect(refused(["--admin"])).toBe("--admin needs a value");
    expect(refused(["--admin", "nope"])).toBe("--admin takes a Solana address");
    // A character base58 doesn't have.
    expect(refused(["--treasury", `${TREASURY}0`])).toBe(
      "--treasury takes a Solana address"
    );
    expect(refused(["--payer", PAYER, "--payer", PAYER])).toBe(
      "--payer is given twice"
    );
    expect(refused(["--mainnet", "--mainnet"])).toBe(
      "--mainnet is given twice"
    );
    expect(refused(["--mainnet", "--local"])).toBe(
      "--mainnet and --local can't go together"
    );
    expect(refused(["--origin", ""])).toBe("--origin takes a site address");
    expect(refused(["--launches", "yes"])).toBe(
      "--launches takes open or closed"
    );
    expect(refused(["--frozen", "frozen"])).toBe("--frozen takes yes or no");
    expect(refused(["--config", "nope"])).toBe(
      "--config takes a Solana address"
    );
    const template =
      '--template takes "<M0 in SOL> <tick spacing> [order lamports]"';
    for (const value of [
      "",
      "100",
      "100 32 1000000 7",
      "x 32",
      "100 x",
      "100 32 x",
      "100 3.2",
      "1e2 32",
    ])
      expect(refused(["--template", value])).toBe(template);
    // A template the program would refuse, with the program's reason.
    expect(refused(["--template", "98000 32"])).toStartWith(
      "--template isn't one the program accepts: A starting market cap above "
    );
    expect(refused(["--template", "100 32 0"])).toStartWith(
      "--template isn't one the program accepts: A pull's order is from 1 to "
    );
  });

  test("an argument that isn't a flag is refused without being quoted: an RPC URL pasted by habit may carry a key", () => {
    const url = "https://rpc.example/?api-key=secret-key";
    for (const args of [
      [url],
      [url, url],
      ["--mainnet", url],
      ["--treasurey", TREASURY],
      ["constructor"],
      ["--admin", ADMIN, url],
    ]) {
      let said = "";
      try {
        parseSettingsArguments(args);
      } catch (error) {
        said = (error as Error).message;
      }
      expect(said).toBe(
        "an argument isn't one of this script's flags (the RPC URL is never an argument: it comes from SOLANA_RPC_URL or MAINNET_RPC_URL)"
      );
    }
    // After a flag that takes a value it is that flag's value: refused as one,
    // still unquoted.
    for (const flag of ["--admin", "--launches", "--frozen", "--template"]) {
      let said = "";
      try {
        parseSettingsArguments([flag, url]);
      } catch (error) {
        said = (error as Error).message;
      }
      expect(said).not.toBe("");
      expect(said).not.toContain("rpc.example");
      expect(said).not.toContain("secret-key");
    }
  });
});
