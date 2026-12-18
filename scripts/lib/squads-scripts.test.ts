/**
 * The admin scripts themselves in Squads mode, and the settings' read-back
 * (scripts/checks/settings.ts), each run as its own process: what a script
 * prints is the transaction for exactly the instruction it is for, it was
 * simulated first, nothing is ever sent, and each refusal ends the script
 * before anything is printed.
 *
 * No network and no chain: a file loaded before the script
 * (`bun --preload`) replaces `fetch` in the script's process, answers from
 * the accounts a test gives it, and notes every request. A request for
 * anything a Squads run has no business asking, sending a transaction
 * above all, is answered as an unknown method and shows in what was asked.
 *   bun test --conditions=react-server scripts/lib/squads-scripts.test.ts
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import {
  createNoopSigner,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
  findDlmmSettingsPda,
  findGlobalPda,
  getAcceptAdminInstructionAsync,
  getDlmmSettingsEncoder,
  getFreezeTemplateInstructionAsync,
  getGlobalEncoder,
  getInitializeGlobalInstructionAsync,
  getOpenLaunchesInstructionAsync,
  getSetAdminInstructionAsync,
  getSetApprovalSignerInstructionAsync,
  getSetBenchPayerInstructionAsync,
  getSetDlmmConfigInstructionAsync,
  getSetDlmmTemplateInstructionAsync,
  getSetPasskeyOriginInstruction,
  getSetTreasuryInstructionAsync,
} from "../../app/generated/bench";
import { DLMM_DYNAMIC_CONFIG_SIZE } from "../../app/lib/dlmm/accounts";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  DYNAMIC_CONFIG_DISCRIMINATOR,
} from "../../app/lib/dlmm/program";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import { TREASURY_PINS } from "../../app/lib/server/treasury-pins";
import { findReferralAccount } from "../../app/lib/trade/referral";
import { upgradeInstruction } from "./program-upgrade";
import {
  exportForSquads,
  findProgramDataAddress,
  SQUADS_BACKUP,
  SQUADS_NEXT,
} from "./squads-export";

/** Each test runs several scripts, each a process of its own. */
const TIMEOUT_MS = 120_000;

const VAULT = "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83" as Address;
const ZERO = "11111111111111111111111111111111" as Address;
/** The golden vectors' approval key: its secret is public (app/lib/chain/public-test-keys.ts). */
const PUBLISHED = "4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2" as Address;
/** An address that is nobody's: 32 times the same byte. */
const addressOf = (byte: number) =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));
const PAYER = addressOf(2);
const APPROVAL = addressOf(3);
const TREASURY = addressOf(4);
const STRANGER = addressOf(5);
const ORIGIN = "https://bench.markets";
/** A URL as a provider gives it, with a key in it: no script may ever print it. */
const RPC_URL = "https://rpc.example/?api-key=secret-key";
const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const vault = createNoopSigner(VAULT);

/** The fake node's rent: 5,080 lamports for each byte and for the 128 every account has (0.00065024 SOL for none). */
const rent = (space: number) => (128 + space) * 5_080;
/** What a vault must hold beyond what an instruction takes: its own rent minimum and the simulation's fee. */
const VAULT_FLOOR = rent(0) + 5_000;

// ---------------------------------------------------------------- the node that isn't one

/**
 * Loaded into the script's process before the script: `fetch` answers
 * JSON-RPC from FAKE_NODE_STATE and appends each request to FAKE_NODE_LOG,
 * and so does every file the script reads from then on (a key file would
 * be one). With `fail` set to a method's name, that request fails the way
 * an unreachable host does, with the URL in the error's text.
 */
const FAKE_NODE = `
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.FAKE_NODE_STATE, "utf8"));
const note = (entry) =>
  fs.appendFileSync(process.env.FAKE_NODE_LOG, JSON.stringify(entry) + "\\n");
const readFileSync = fs.readFileSync;
fs.readFileSync = function (path, ...rest) {
  note({ read: String(path) });
  return readFileSync.call(this, path, ...rest);
};
globalThis.fetch = async (url, init) => {
  const request = JSON.parse(init.body);
  note({ method: request.method, params: request.params });
  if (state.fail === request.method)
    throw Object.assign(new Error("Unable to connect to " + String(url)), { path: String(url) });
  const reply = (body) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const context = { slot: 1 };
  const [first, config] = request.params ?? [];
  const account = state.accounts[first];
  switch (request.method) {
    case "getGenesisHash":
      return reply({ result: state.genesisHash });
    case "getMinimumBalanceForRentExemption":
      return reply({ result: (128 + first) * 5080 });
    case "getBalance":
      return reply({ result: { context, value: account ? account.lamports : 0 } });
    case "getAccountInfo": {
      if (!account) return reply({ result: { context, value: null } });
      let data = Buffer.from(account.data ?? "", "base64");
      const space = data.length;
      const slice = config && config.dataSlice;
      if (slice) data = data.subarray(slice.offset, slice.offset + slice.length);
      return reply({
        result: {
          context,
          value: {
            lamports: account.lamports,
            owner: account.owner,
            executable: account.executable === true,
            rentEpoch: 0,
            space,
            data: [data.toString("base64"), "base64"],
          },
        },
      });
    }
    case "simulateTransaction":
      return reply({
        result: {
          context,
          value: {
            err: state.simulation ? state.simulation.err : null,
            logs: state.simulation ? state.simulation.logs : [],
            accounts: null,
            unitsConsumed: 4321,
            returnData: null,
            innerInstructions: null,
            replacementBlockhash: { blockhash: "${addressOf(6)}", lastValidBlockHeight: 1000 },
          },
        },
      });
    default:
      return reply({ error: { code: -32601, message: "Method not found" } });
  }
};
`;

type FakeAccount = {
  lamports: number;
  owner: string;
  executable?: boolean;
  data?: string;
};
type Chain = {
  accounts: Record<string, FakeAccount>;
  simulation?: { err: unknown; logs: string[] };
  fail?: string;
  genesisHash?: string;
};
type Asked = { method: string; params: unknown[] };

const dir = mkdtempSync(join(tmpdir(), "bench-squads-scripts-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const preload = join(dir, "fake-node.cjs");
writeFileSync(preload, FAKE_NODE);
let runs = 0;

/** Runs `scripts/<script>` with `args` against `chain`: its exit code, what it printed, what it asked the node, and the files it read. */
function run(
  script: string,
  args: string[],
  chain: Chain,
  env: Record<string, string> = {}
) {
  const id = ++runs;
  const statePath = join(dir, `state-${id}.json`);
  const logPath = join(dir, `asked-${id}.jsonl`);
  writeFileSync(statePath, JSON.stringify(chain));
  writeFileSync(logPath, "");
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      preload,
      join(import.meta.dir, "..", script),
      ...args,
    ],
    {
      // A folder of this test's own: no `.env` file of the repository's is loaded.
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        FAKE_NODE_STATE: statePath,
        FAKE_NODE_LOG: logPath,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const noted = readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Asked | { read: string });
  const asked = noted.filter((entry): entry is Asked => "method" in entry);
  const reads = noted.flatMap((entry) => ("read" in entry ? [entry.read] : []));
  const stdout = done.stdout.toString();
  const stderr = done.stderr.toString();
  // Whatever happened, the RPC URL and its key were never printed.
  for (const secret of ["rpc.example", "secret-key"]) {
    expect(stdout).not.toContain(secret);
    expect(stderr).not.toContain(secret);
  }
  return {
    code: done.exitCode,
    stdout,
    stderr,
    asked,
    methods: asked.map(({ method }) => method),
    reads,
  };
}

/** The JSON documents a script printed, each pretty-printed from the line's start. */
const documents = (stdout: string) =>
  stdout
    .trim()
    .split(/\n(?=\{\n)/)
    .filter(Boolean)
    .map((text) => JSON.parse(text) as Record<string, unknown>);

const base64 = (bytes: ArrayLike<number>) =>
  Buffer.from(Uint8Array.from(bytes)).toString("base64");

const wallet = (address: string, lamports: number): [string, FakeAccount] => [
  address,
  { lamports, owner: ZERO },
];

/** The global settings account, with `fields` in the place of a new setup's. */
async function globalAccount(
  fields: {
    admin?: Address;
    origin?: string;
    benchPayer?: Address;
    approvalSigner?: Address;
    treasury?: Address;
    pendingAdmin?: Address;
    pendingBenchPayer?: Address;
    launchesOpen?: boolean;
    templateFrozen?: boolean;
  } = {}
): Promise<[string, FakeAccount]> {
  const [address] = await findGlobalPda();
  const origin = new TextEncoder().encode(fields.origin ?? ORIGIN);
  const passkeyOrigin = new Uint8Array(64);
  passkeyOrigin.set(origin);
  const data = getGlobalEncoder().encode({
    admin: fields.admin ?? VAULT,
    passkeyOriginLen: origin.length,
    passkeyOrigin,
    bump: 255,
    benchPayer: fields.benchPayer ?? ZERO,
    approvalSigner: fields.approvalSigner ?? ZERO,
    launchesOpen: fields.launchesOpen ?? false,
    templateFrozen: fields.templateFrozen ?? false,
    retired: new Uint8Array(76),
    treasury: fields.treasury ?? ZERO,
    benchFeesBump: 254,
    pendingBenchPayer: fields.pendingBenchPayer ?? ZERO,
    pendingAdmin: fields.pendingAdmin ?? ZERO,
    retiredSwitch: 0,
    reserved: new Uint8Array(16),
  });
  return [
    address,
    { lamports: rent(362), owner: BENCH_PROGRAM_ADDRESS, data: base64(data) },
  ];
}

const TEMPLATE = dlmmTemplateArguments({
  startingMarketCap: 100_000_000_000n,
  tickSpacing: 32,
});

/** Bench's config on DLMM Pro (mainnet's and devnet's address). */
const CONFIG = "DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2" as Address;

/** A dynamic config of DLMM Pro's at `at`, as DLMM Pro lays it out, for `authority` (the program's PDA unless another is named) and with `partnerFeeBps`. */
async function configAccount(
  at: Address = CONFIG,
  fields: { authority?: Address; partnerFeeBps?: number } = {}
): Promise<[string, FakeAccount]> {
  const data = new Uint8Array(DLMM_DYNAMIC_CONFIG_SIZE);
  data.set(DYNAMIC_CONFIG_DISCRIMINATOR, 0);
  data.set(
    getAddressEncoder().encode(
      fields.authority ?? (await findDlmmPoolCreatorAddress())
    ),
    24
  );
  data[72] = fields.partnerFeeBps ?? 0;
  return [
    at,
    {
      lamports: rent(data.length),
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      data: base64(data),
    },
  ];
}

/** The DLMM Pro settings account as `set_dlmm_template` leaves it for 100 SOL at tick spacing 32, naming `poolConfig` (none unless one is given). */
async function settingsAccount(
  fields: { floorTick?: number; poolConfig?: Address } = {}
): Promise<[string, FakeAccount]> {
  const [address] = await findDlmmSettingsPda();
  const data = getDlmmSettingsEncoder().encode({
    startingMarketCap: TEMPLATE.startingMarketCap,
    tickSpacing: TEMPLATE.tickSpacing,
    floorTick: fields.floorTick ?? TEMPLATE.floorTick,
    topTick: TEMPLATE.template.topTick,
    floorSqrtPrice: TEMPLATE.template.floorSqrtPrice,
    targetIncreaseBps: TEMPLATE.template.targetIncreaseBps,
    feeSqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
    orderLamports: TEMPLATE.orderLamports,
    orderSaleTokens: TEMPLATE.orderSaleTokens,
    floorArrayIndex: TEMPLATE.template.floorTickArrayIndex,
    topArrayIndex: TEMPLATE.template.topTickArrayIndex,
    bump: 255,
    // `set_dlmm_config` sets it on its own.
    poolConfig: fields.poolConfig ?? ZERO,
    reserved: new Uint8Array(32),
  });
  return [
    address,
    { lamports: rent(143), owner: BENCH_PROGRAM_ADDRESS, data: base64(data) },
  ];
}

/** The program's ProgramData account, with `authority` as its upgrade authority, and the program's bytes after its head. */
async function programDataAccount(
  authority: Address
): Promise<[string, FakeAccount]> {
  const data = new Uint8Array(45 + 64).fill(0xee);
  data.set([3, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0, 1]);
  data.set(getAddressEncoder().encode(authority), 13);
  return [
    await findProgramDataAddress(BENCH_PROGRAM_ADDRESS),
    {
      lamports: rent(data.length),
      owner: "BPFLoaderUpgradeab1e11111111111111111111111",
      data: base64(data),
    },
  ];
}

/** The treasury's wrapped-SOL account, as the Token program keeps one. */
async function referralAccount(
  treasury: Address
): Promise<[string, FakeAccount]> {
  const data = new Uint8Array(165);
  data.set(getAddressEncoder().encode(WSOL_MINT_ADDRESS), 0);
  data.set(getAddressEncoder().encode(treasury), 32);
  data[108] = 1;
  return [
    await findReferralAccount(treasury),
    { lamports: rent(165), owner: TOKEN_PROGRAM_ADDRESS, data: base64(data) },
  ];
}

const chainOf = (
  accounts: [string, FakeAccount][],
  more: Omit<Chain, "accounts"> = {}
): Chain => ({ accounts: Object.fromEntries(accounts), ...more });
/** A vault with more than any instruction here takes. */
const FUNDED = wallet(VAULT, 50_000_000);

/** What the Squads mode may ask a node: reads and one simulation. Never a blockhash, a send or a status. */
const READS = [
  "getAccountInfo",
  "getBalance",
  "getMinimumBalanceForRentExemption",
];

/**
 * A run that printed a transaction: it holds exactly `instructions`, it is
 * what the node was asked to simulate, and nothing was sent.
 */
function expectPrinted(
  ran: ReturnType<typeof run>,
  action: string,
  instructions: Instruction[]
) {
  expect(ran.stderr).toBe("");
  expect(ran.code).toBe(0);
  const output = documents(ran.stdout).at(-1);
  const expected = exportForSquads(VAULT, instructions);
  expect(output).toEqual({
    action,
    mode: "squads",
    vault: VAULT,
    transaction: { base58: expected.base58, base64: expected.base64 },
    message: { base58: expected.messageBase58 },
    instructions: expected.instructions,
    next: SQUADS_NEXT,
    backup: SQUADS_BACKUP,
  });
  const simulations = ran.asked.filter(
    ({ method }) => method === "simulateTransaction"
  );
  expect(simulations).toHaveLength(1);
  expect(simulations[0].params).toEqual([
    expected.base64,
    {
      encoding: "base64",
      commitment: "confirmed",
      sigVerify: false,
      replaceRecentBlockhash: true,
    },
  ]);
  expect(ran.methods.at(-1)).toBe("simulateTransaction");
  expect(ran.methods.slice(0, -1).filter((m) => !READS.includes(m))).toEqual(
    []
  );
  // No file was read: there is no key file in this mode.
  expect(ran.reads).toEqual([]);
}

/** A run that refused: exit code 1, the reason on stderr, no transaction printed, and nothing asked beyond reads. */
function expectRefused(
  ran: ReturnType<typeof run>,
  reason: string,
  simulated = false
) {
  expect(ran.stderr).toContain(reason);
  expect(ran.code).toBe(1);
  expect(ran.stdout).not.toContain('"transaction"');
  expect(ran.stdout).not.toContain('"mode"');
  expect(
    ran.methods.filter(
      (method) => !READS.includes(method) && method !== "simulateTransaction"
    )
  ).toEqual([]);
  expect(ran.methods.includes("simulateTransaction")).toBe(simulated);
  expect(ran.reads).toEqual([]);
}

const squads = (...rest: string[]) => [RPC_URL, "--squads", VAULT, ...rest];
const setDlmmTemplate = (template = TEMPLATE) =>
  getSetDlmmTemplateInstructionAsync({
    admin: vault,
    startingMarketCap: template.startingMarketCap,
    startingSqrtPrice: template.startingSqrtPrice,
    tickSpacing: template.tickSpacing,
    floorTick: template.floorTick,
    feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
    orderLamports: template.orderLamports,
  });

describe("each admin script with --squads: the transaction for its instruction, simulated, and nothing sent", () => {
  test(
    "init-global: `initialize_global` where there are no settings yet, `set_passkey_origin` where there are",
    async () => {
      const passkeyOrigin = new TextEncoder().encode(ORIGIN);
      expectPrinted(
        run(
          "init-global.ts",
          squads(ORIGIN),
          chainOf([FUNDED, await programDataAccount(VAULT)])
        ),
        "initialize_global",
        [
          await getInitializeGlobalInstructionAsync({
            authority: vault,
            passkeyOrigin,
          }),
        ]
      );
      const [global] = await findGlobalPda();
      expectPrinted(
        run(
          "init-global.ts",
          squads(ORIGIN),
          chainOf([
            FUNDED,
            await globalAccount({ origin: "https://old.example" }),
          ])
        ),
        "set_passkey_origin",
        [
          getSetPasskeyOriginInstruction({
            admin: vault,
            global,
            passkeyOrigin,
          }),
        ]
      );
    },
    TIMEOUT_MS
  );

  test(
    "set-admin: the vault names a new admin, and, named itself, confirms",
    async () => {
      expectPrinted(
        run(
          "set-admin.ts",
          squads("--name", STRANGER),
          chainOf([FUNDED, await globalAccount()])
        ),
        "set_admin",
        [
          await getSetAdminInstructionAsync({
            admin: vault,
            newAdmin: STRANGER,
          }),
        ]
      );
      expectPrinted(
        run(
          "set-admin.ts",
          [RPC_URL, "--confirm", "--squads", VAULT],
          chainOf([
            FUNDED,
            await globalAccount({ admin: STRANGER, pendingAdmin: VAULT }),
          ])
        ),
        "accept_admin",
        [await getAcceptAdminInstructionAsync({ newAdmin: vault })]
      );
    },
    TIMEOUT_MS
  );

  test(
    "set-bench-payer names the payer by its address; set-approval-signer; set-treasury",
    async () => {
      const settings = chainOf([FUNDED, await globalAccount()]);
      expectPrinted(
        run("set-bench-payer.ts", squads(PAYER), settings),
        "set_bench_payer",
        [
          await getSetBenchPayerInstructionAsync({
            admin: vault,
            benchPayer: PAYER,
          }),
        ]
      );
      expectPrinted(
        run("set-approval-signer.ts", squads(APPROVAL), settings),
        "set_approval_signer",
        [
          await getSetApprovalSignerInstructionAsync({
            admin: vault,
            approvalSigner: APPROVAL,
          }),
        ]
      );
      expectPrinted(
        run("set-treasury.ts", squads(TREASURY), settings),
        "set_treasury",
        [
          await getSetTreasuryInstructionAsync({
            admin: vault,
            treasury: TREASURY,
          }),
        ]
      );
    },
    TIMEOUT_MS
  );

  test(
    "set-dlmm-template: the template alone, and with --freeze --irreversible the template and its freeze in one transaction",
    async () => {
      const settings = chainOf([FUNDED, await globalAccount()]);
      const plain = run("set-dlmm-template.ts", squads("100", "32"), settings);
      expectPrinted(plain, "set_dlmm_template", [await setDlmmTemplate()]);
      // What it works out is printed first, as with a key file.
      expect(documents(plain.stdout)[0]).toEqual({
        preparing: "set_dlmm_template",
        startingMarketCap: "100000000000",
        startingSqrtPrice: "1272946276726963957",
        tickSpacing: "32",
        floorTick: "-53472",
        feeSqrtPriceStepBps: "15968",
        orderLamports: "1000000",
      });

      // With the default order given, and without: the same two instructions.
      for (const order of [[], ["1000000"]]) {
        const frozen = run(
          "set-dlmm-template.ts",
          squads("100", "32", ...order, "--freeze", "--irreversible"),
          settings
        );
        expectPrinted(frozen, "set_dlmm_template, freeze_template", [
          await setDlmmTemplate(),
          await getFreezeTemplateInstructionAsync({ admin: vault }),
        ]);
        expect(documents(frozen.stdout)[0].preparing).toBe(
          "set_dlmm_template, freeze_template"
        );
      }

      // Another starting market cap, tick spacing and order: each one goes
      // into the instruction as given.
      const other = dlmmTemplateArguments({
        startingMarketCap: 250_500_000_000n,
        tickSpacing: 64,
        orderLamports: 2_000_000n,
      });
      expectPrinted(
        run(
          "set-dlmm-template.ts",
          squads("250.5", "64", "2000000", "--freeze", "--irreversible"),
          settings
        ),
        "set_dlmm_template, freeze_template",
        [
          await setDlmmTemplate(other),
          await getFreezeTemplateInstructionAsync({ admin: vault }),
        ]
      );
      expect(other.floorTick).not.toBe(TEMPLATE.floorTick);
    },
    TIMEOUT_MS
  );

  test(
    "freeze-template and open-launches",
    async () => {
      expectPrinted(
        run(
          "freeze-template.ts",
          squads("--irreversible"),
          chainOf([FUNDED, await globalAccount(), await settingsAccount()])
        ),
        "freeze_template",
        [await getFreezeTemplateInstructionAsync({ admin: vault })]
      );
      expectPrinted(
        run(
          "open-launches.ts",
          squads("--irreversible"),
          chainOf([
            FUNDED,
            await globalAccount({ templateFrozen: true, treasury: TREASURY }),
            await settingsAccount(),
          ])
        ),
        "open_launches",
        [await getOpenLaunchesInstructionAsync({ admin: vault })]
      );
    },
    TIMEOUT_MS
  );

  test(
    "set-dlmm-config: Bench's config, also after the template's freeze and in place of another; nothing where the settings name it already",
    async () => {
      const setConfig = [
        await getSetDlmmConfigInstructionAsync({
          admin: vault,
          dlmmConfig: CONFIG,
        }),
      ];
      expectPrinted(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([
            FUNDED,
            await globalAccount(),
            await settingsAccount(),
            await configAccount(),
          ])
        ),
        "set_dlmm_config",
        setConfig
      );
      const OTHER_CONFIG = addressOf(7);
      expectPrinted(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([
            FUNDED,
            await globalAccount({ templateFrozen: true, launchesOpen: true }),
            await settingsAccount({ poolConfig: OTHER_CONFIG }),
            await configAccount(),
          ])
        ),
        "set_dlmm_config",
        setConfig
      );
      const already = run(
        "set-dlmm-config.ts",
        squads(CONFIG),
        chainOf([
          FUNDED,
          await globalAccount(),
          await settingsAccount({ poolConfig: CONFIG }),
          await configAccount(),
        ])
      );
      expect(already.code).toBe(0);
      expect(documents(already.stdout)).toEqual([
        {
          action: "set_dlmm_config",
          config: CONFIG,
          unchanged:
            "Bench's DLMM Pro settings name this config already: nothing to send",
        },
      ]);
      expect(already.methods).not.toContain("simulateTransaction");
    },
    TIMEOUT_MS
  );
});

describe("what each script refuses with --squads, before anything is printed", () => {
  test(
    "a vault that isn't the settings' admin, in every script",
    async () => {
      const others = chainOf([
        FUNDED,
        await globalAccount({
          admin: STRANGER,
          templateFrozen: true,
          treasury: TREASURY,
        }),
        await settingsAccount(),
      ]);
      for (const [script, rest] of [
        ["init-global.ts", [ORIGIN]],
        ["set-admin.ts", ["--name", PAYER]],
        ["set-bench-payer.ts", [PAYER]],
        ["set-approval-signer.ts", [APPROVAL]],
        ["set-treasury.ts", [TREASURY]],
        ["set-dlmm-template.ts", ["100", "32"]],
        ["set-dlmm-config.ts", [CONFIG]],
        ["freeze-template.ts", ["--irreversible"]],
        ["open-launches.ts", ["--irreversible"]],
      ] as const)
        expectRefused(
          run(script, squads(...rest), others),
          "the vault isn't the global settings' admin"
        );
    },
    TIMEOUT_MS
  );

  test(
    "an address after --squads that no vault can have, and scripts' own arguments",
    async () => {
      const settings = chainOf([FUNDED, await globalAccount()]);
      for (const bad of ["nope", ZERO])
        expectRefused(
          run(
            "set-treasury.ts",
            [RPC_URL, "--squads", bad, TREASURY],
            settings
          ),
          "--squads takes an address: the multisig's vault must be a Solana address, not the all-zero key"
        );
      // The irreversible switches still need their flag.
      for (const script of ["freeze-template.ts", "open-launches.ts"])
        expectRefused(
          run(script, squads(), settings),
          "can't be undone: pass --irreversible to confirm."
        );
      // set-admin's two Squads forms, and nothing between them.
      for (const args of [
        squads(),
        squads(STRANGER),
        squads("--name"),
        squads("--name", "nope"),
        [RPC_URL, "--confirm", "--squads", VAULT, "--name", STRANGER],
      ])
        expectRefused(
          run("set-admin.ts", args, settings),
          "bun scripts/set-admin.ts <rpc-url> --confirm --squads <vault address>"
        );
    },
    TIMEOUT_MS
  );

  test(
    "init-global: a vault that isn't the program's upgrade authority, or holds too little for the settings' rent",
    async () => {
      expectRefused(
        run(
          "init-global.ts",
          squads(ORIGIN),
          chainOf([FUNDED, await programDataAccount(STRANGER)])
        ),
        "the vault isn't the program's upgrade authority: only that authority can create the global settings (initialize_global)"
      );
      expectRefused(
        run("init-global.ts", squads(ORIGIN), chainOf([FUNDED])),
        "the program isn't on this cluster"
      );
      // The settings account's rent, the vault's own minimum and the fee.
      const needs = rent(362) + VAULT_FLOOR;
      expectRefused(
        run(
          "init-global.ts",
          squads(ORIGIN),
          chainOf([wallet(VAULT, needs - 1), await programDataAccount(VAULT)])
        ),
        `the vault holds ${needs - 1} lamports and needs ${needs}: ${rent(362)} for the rent of the global settings account, `
      );
      expect(
        run(
          "init-global.ts",
          squads(ORIGIN),
          chainOf([wallet(VAULT, needs), await programDataAccount(VAULT)])
        ).code
      ).toBe(0);
    },
    TIMEOUT_MS
  );

  test(
    "set-admin --confirm: a vault the admin hasn't named",
    async () => {
      for (const pendingAdmin of [ZERO, PAYER])
        expectRefused(
          run(
            "set-admin.ts",
            [RPC_URL, "--confirm", "--squads", VAULT],
            chainOf([
              FUNDED,
              await globalAccount({ admin: STRANGER, pendingAdmin }),
            ])
          ),
          "the admin hasn't named this vault as the new admin: nothing to confirm"
        );
    },
    TIMEOUT_MS
  );

  test(
    "set-bench-payer and set-approval-signer: a published test key, the other role's key, a payer that isn't an address",
    async () => {
      const settings = chainOf([
        FUNDED,
        await globalAccount({ benchPayer: PAYER, approvalSigner: APPROVAL }),
      ]);
      expectRefused(
        run("set-bench-payer.ts", squads(PUBLISHED), settings),
        "Bench's payer must not be the program's golden test vectors' approval key: its secret is public"
      );
      expectRefused(
        run("set-bench-payer.ts", squads(APPROVAL), settings),
        "Bench's payer must not be the approval key: the two are kept apart"
      );
      for (const notAnAddress of ["payer-keypair.json", ZERO])
        expectRefused(
          run("set-bench-payer.ts", squads(notAnAddress), settings),
          "with --squads Bench's payer is given by its address (not its keypair file), and not the all-zero key"
        );
      // The payer's own confirmation has no Squads form.
      expectRefused(
        run(
          "set-bench-payer.ts",
          [RPC_URL, "--confirm", "--squads", VAULT],
          settings
        ),
        "only the payer's own key can confirm (accept_bench_payer)"
      );
      expectRefused(
        run("set-approval-signer.ts", squads(PUBLISHED), settings),
        "the approval key must not be the program's golden test vectors' approval key: its secret is public"
      );
      expectRefused(
        run("set-approval-signer.ts", squads(PAYER), settings),
        "the approval key must not be Bench's payer: the two are kept apart"
      );
    },
    TIMEOUT_MS
  );

  test(
    "set-treasury: bench_fees itself, a program, and a vault that holds too little for what bench_fees lacks",
    async () => {
      const [benchFees] = await findBenchFeesPda();
      const settings = await globalAccount();
      expectRefused(
        run("set-treasury.ts", squads(benchFees), chainOf([FUNDED, settings])),
        "the treasury can't be bench_fees itself"
      );
      expectRefused(
        run(
          "set-treasury.ts",
          squads(BENCH_PROGRAM_ADDRESS),
          chainOf([
            FUNDED,
            settings,
            [
              BENCH_PROGRAM_ADDRESS,
              { lamports: 1, owner: ZERO, executable: true },
            ],
          ])
        ),
        "the treasury is a program: name a wallet or a multisig's vault"
      );
      // An empty bench_fees takes its whole rent minimum from the vault.
      const needs = rent(0) + VAULT_FLOOR;
      expectRefused(
        run(
          "set-treasury.ts",
          squads(TREASURY),
          chainOf([wallet(VAULT, needs - 1), settings])
        ),
        `the vault holds ${needs - 1} lamports and needs ${needs}: ${rent(0)} for the rent minimum of bench_fees, `
      );
      expect(
        run(
          "set-treasury.ts",
          squads(TREASURY),
          chainOf([wallet(VAULT, needs), settings])
        ).code
      ).toBe(0);
      // What is in bench_fees already counts: 240 lamports are missing.
      const partly = wallet(benchFees, rent(0) - 240);
      expectRefused(
        run(
          "set-treasury.ts",
          squads(TREASURY),
          chainOf([wallet(VAULT, VAULT_FLOOR + 239), settings, partly])
        ),
        `needs ${VAULT_FLOOR + 240}: 240 for the rent minimum of bench_fees, `
      );
      expect(
        run(
          "set-treasury.ts",
          squads(TREASURY),
          chainOf([wallet(VAULT, VAULT_FLOOR + 240), settings, partly])
        ).code
      ).toBe(0);
    },
    TIMEOUT_MS
  );

  test(
    "set-dlmm-template: a frozen template, --freeze without its confirmation, and a vault that holds too little for the settings' rent",
    async () => {
      expectRefused(
        run(
          "set-dlmm-template.ts",
          squads("100", "32"),
          chainOf([
            FUNDED,
            await globalAccount({ templateFrozen: true }),
            await settingsAccount(),
          ])
        ),
        "the template is frozen and can't change anymore"
      );
      const settings = await globalAccount();
      for (const rest of [
        ["100", "32", "--freeze"],
        ["100", "32", "--freeze", "--irreversible", "1000000"],
        ["100", "32", "--irreversible", "--freeze"],
      ])
        expectRefused(
          run(
            "set-dlmm-template.ts",
            squads(...rest),
            chainOf([FUNDED, settings])
          ),
          "--freeze goes with --squads, and freezing the template can't be undone: end the command with --freeze --irreversible to confirm."
        );
      // The first time, the settings account's rent comes out of the vault.
      const needs = rent(143) + VAULT_FLOOR;
      expectRefused(
        run(
          "set-dlmm-template.ts",
          squads("100", "32"),
          chainOf([wallet(VAULT, needs - 1), settings])
        ),
        `the vault holds ${needs - 1} lamports and needs ${needs}: ${rent(143)} for the rent of the DLMM Pro settings account, `
      );
      expect(
        run(
          "set-dlmm-template.ts",
          squads("100", "32"),
          chainOf([wallet(VAULT, needs), settings])
        ).code
      ).toBe(0);
      // Changing a template that exists creates nothing: the vault's floor is enough.
      expect(
        run(
          "set-dlmm-template.ts",
          squads("100", "32"),
          chainOf([
            wallet(VAULT, VAULT_FLOOR),
            settings,
            await settingsAccount(),
          ])
        ).code
      ).toBe(0);
    },
    TIMEOUT_MS
  );

  test(
    "set-dlmm-config: no settings yet, an address that isn't one, and a config the program would refuse",
    async () => {
      const global = await globalAccount();
      const settings = await settingsAccount();
      expectRefused(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([FUNDED, global, await configAccount()])
        ),
        "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
      );
      expectRefused(
        run(
          "set-dlmm-config.ts",
          squads("nope"),
          chainOf([FUNDED, global, settings])
        ),
        "the config must be a Solana address"
      );
      const refused = `${CONFIG} isn't a config Bench's pools can be created through: `;
      expectRefused(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([FUNDED, global, settings])
        ),
        `${refused}nothing lives at that address`
      );
      expectRefused(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([
            FUNDED,
            global,
            settings,
            await configAccount(CONFIG, { authority: STRANGER }),
          ])
        ),
        `${refused}its pool creator authority is ${STRANGER}, not the program's PDA ${await findDlmmPoolCreatorAddress()}`
      );
      expectRefused(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([
            FUNDED,
            global,
            settings,
            await configAccount(CONFIG, { partnerFeeBps: 50 }),
          ])
        ),
        `${refused}it gives a partner 50 bps of Meteora's part of each fee`
      );
      // Another program's account at that address.
      const [, stranger] = await configAccount();
      expectRefused(
        run(
          "set-dlmm-config.ts",
          squads(CONFIG),
          chainOf([
            FUNDED,
            global,
            settings,
            [CONFIG, { ...stranger, owner: BENCH_PROGRAM_ADDRESS }],
          ])
        ),
        `${refused}the account there isn't DLMM Pro's`
      );
    },
    TIMEOUT_MS
  );

  test(
    "freeze-template and open-launches: what the program would refuse, said first",
    async () => {
      const settings = await settingsAccount();
      expectRefused(
        run(
          "freeze-template.ts",
          squads("--irreversible"),
          chainOf([
            FUNDED,
            await globalAccount({ templateFrozen: true }),
            settings,
          ])
        ),
        "the template is already frozen"
      );
      expectRefused(
        run(
          "freeze-template.ts",
          squads("--irreversible"),
          chainOf([FUNDED, await globalAccount()])
        ),
        "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
      );
      const open = (
        fields: Parameters<typeof globalAccount>[0],
        template = true
      ) =>
        globalAccount(fields).then((global) =>
          run(
            "open-launches.ts",
            squads("--irreversible"),
            chainOf([FUNDED, global, ...(template ? [settings] : [])])
          )
        );
      expectRefused(
        await open({ treasury: TREASURY }),
        "the template isn't frozen, and the program opens launches only on a frozen template: run scripts/freeze-template.ts first"
      );
      expectRefused(
        await open({ templateFrozen: true }),
        "the treasury isn't set: run scripts/set-treasury.ts first"
      );
      expectRefused(
        await open({ templateFrozen: true, treasury: TREASURY }, false),
        "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
      );
      expectRefused(
        await open({
          templateFrozen: true,
          treasury: TREASURY,
          launchesOpen: true,
        }),
        "launches are already open"
      );
    },
    TIMEOUT_MS
  );

  test(
    "a transaction the program would refuse is not printed, and a node that can't be asked leaves no URL behind",
    async () => {
      const accounts = [
        FUNDED,
        await globalAccount({ templateFrozen: true, treasury: TREASURY }),
        await settingsAccount(),
      ];
      const refused = run(
        "open-launches.ts",
        squads("--irreversible"),
        chainOf(accounts, {
          simulation: {
            err: { InstructionError: [0, { Custom: 6000 }] },
            logs: ["Program log: AnchorError occurred. Error Code: NotAdmin."],
          },
        })
      );
      expectRefused(
        refused,
        'the simulation failed: {"InstructionError":[0,{"Custom":6000}]}',
        true
      );
      // What the program wrote is shown with it.
      expect(refused.stderr).toContain("Error Code: NotAdmin.");

      // The template's values are printed before the node is asked; the transaction never is.
      const template = run(
        "set-dlmm-template.ts",
        squads("100", "32", "--freeze", "--irreversible"),
        chainOf([FUNDED, await globalAccount()], {
          simulation: {
            err: { InstructionError: [1, { Custom: 6033 }] },
            logs: [],
          },
        })
      );
      expectRefused(
        template,
        'the simulation failed: {"InstructionError":[1,{"Custom":6033}]}',
        true
      );
      expect(documents(template.stdout)).toHaveLength(1);

      const unreachable = run(
        "open-launches.ts",
        squads("--irreversible"),
        chainOf(accounts, { fail: "simulateTransaction" })
      );
      expectRefused(
        unreachable,
        "the simulation couldn't be asked of the node (Error)",
        true
      );
      const noBalance = run(
        "open-launches.ts",
        squads("--irreversible"),
        chainOf(accounts, { fail: "getBalance" })
      );
      expectRefused(
        noBalance,
        "the vault's balance couldn't be asked of the node (Error)"
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- the program's upgrade

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const BUFFER = addressOf(7);
/** A build that is no program: the script reads its bytes and never runs them. */
const BUILD = Uint8Array.from({ length: 300 }, (_, at) => (at * 7) % 251);
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** A program's ProgramData account: `bytes` of program after its head, and `authority` (null: none) as its upgrade authority. */
async function upgradeableProgram(
  fields: {
    program?: Address;
    authority?: Address | null;
    bytes?: number;
    lamports?: number;
  } = {}
): Promise<[string, FakeAccount]> {
  const authority = fields.authority === undefined ? VAULT : fields.authority;
  const data = new Uint8Array(45 + (fields.bytes ?? 64)).fill(0xee);
  data.set(new Uint8Array(45));
  data.set([3, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0, authority ? 1 : 0]);
  if (authority) data.set(getAddressEncoder().encode(authority), 13);
  return [
    await findProgramDataAddress(fields.program ?? BENCH_PROGRAM_ADDRESS),
    {
      lamports: fields.lamports ?? rent(data.length),
      owner: LOADER,
      data: base64(data),
    },
  ];
}

/** A buffer of the loader's at BUFFER: `authority` (null: none), then `build`, holding its rent. */
function bufferAccount(
  fields: {
    authority?: Address | null;
    build?: Uint8Array;
    lamports?: number;
  } = {}
): [string, FakeAccount] {
  const authority = fields.authority === undefined ? VAULT : fields.authority;
  const build = fields.build ?? BUILD;
  const data = new Uint8Array(37 + build.length);
  data.set([1, 0, 0, 0, authority ? 1 : 0]);
  if (authority) data.set(getAddressEncoder().encode(authority), 5);
  data.set(build, 37);
  return [
    BUFFER,
    {
      lamports: fields.lamports ?? rent(data.length),
      owner: LOADER,
      data: base64(data),
    },
  ];
}

describe("upgrade-program.ts: the loader's upgrade for the vault", () => {
  const upgrade = (...rest: string[]) =>
    squads(BUFFER, PAYER, sha256(BUILD), ...rest);
  const SPILL = wallet(PAYER, 1);

  test(
    "what the upgrade does is said first, then its transaction: simulated, and nothing sent",
    async () => {
      const programData = await findProgramDataAddress(BENCH_PROGRAM_ADDRESS);
      const ran = run(
        "upgrade-program.ts",
        upgrade(),
        chainOf([FUNDED, await upgradeableProgram(), bufferAccount(), SPILL])
      );
      expectPrinted(ran, "upgrade", [
        upgradeInstruction({
          program: BENCH_PROGRAM_ADDRESS,
          programData,
          buffer: BUFFER,
          spill: PAYER,
          authority: VAULT,
        }),
      ]);
      // A program of 64 bytes takes a build of 300: the account goes from
      // 45 + 64 bytes to 45 + 300, and what both accounts hold above the new
      // rent minimum comes back.
      expect(documents(ran.stdout)).toHaveLength(2);
      expect(documents(ran.stdout)[0]).toEqual({
        preparing: "upgrade",
        program: BENCH_PROGRAM_ADDRESS,
        programData,
        buffer: BUFFER,
        build: { bytes: 300, sha256: sha256(BUILD) },
        programAccount: {
          bytesNow: 109,
          bytesAfter: 345,
          solNow: "0.001203960",
          solAfter: "0.002402840",
        },
        comesBack: { to: PAYER, sol: "0.001163320" },
      });
      expect(rent(109) + rent(37 + 300) - rent(345)).toBe(1_163_320);
      // The program's own bytes are never fetched: its account's head alone.
      expect(
        ran.asked.find(
          ({ method, params }) =>
            method === "getAccountInfo" && params[0] === programData
        )?.params[1]
      ).toMatchObject({ dataSlice: { offset: 0, length: 45 } });

      // The hash as some tools print it, in capitals.
      expect(
        run(
          "upgrade-program.ts",
          squads(BUFFER, PAYER, sha256(BUILD).toUpperCase()),
          chainOf([FUNDED, await upgradeableProgram(), bufferAccount(), SPILL])
        ).code
      ).toBe(0);
    },
    TIMEOUT_MS
  );

  test(
    "the SOL back to the vault itself, a build 10,240 bytes longer than the account, and another program by --program",
    async () => {
      const programData = await findProgramDataAddress(BENCH_PROGRAM_ADDRESS);
      const longest = new Uint8Array(64 + 10_240).fill(5);
      expectPrinted(
        run(
          "upgrade-program.ts",
          squads(BUFFER, VAULT, sha256(longest)),
          chainOf([
            FUNDED,
            await upgradeableProgram(),
            bufferAccount({ build: longest }),
          ])
        ),
        "upgrade",
        [
          upgradeInstruction({
            program: BENCH_PROGRAM_ADDRESS,
            programData,
            buffer: BUFFER,
            spill: VAULT,
            authority: VAULT,
          }),
        ]
      );

      // A throwaway program, for a rehearsal: Bench's own isn't read.
      const other = addressOf(11);
      const rehearsal = run(
        "upgrade-program.ts",
        upgrade("--program", other),
        chainOf([
          FUNDED,
          await upgradeableProgram({ program: other }),
          bufferAccount(),
          SPILL,
        ])
      );
      expectPrinted(rehearsal, "upgrade", [
        upgradeInstruction({
          program: other,
          programData: await findProgramDataAddress(other),
          buffer: BUFFER,
          spill: PAYER,
          authority: VAULT,
        }),
      ]);
      expect(
        rehearsal.asked.some(({ params }) => params[0] === programData)
      ).toBe(false);
    },
    TIMEOUT_MS
  );

  test(
    "arguments it refuses before the node is asked anything",
    async () => {
      const nothingAsked = (args: string[], reason: string) => {
        const ran = run("upgrade-program.ts", args, chainOf([]));
        expectRefused(ran, reason);
        expect(ran.methods).toEqual([]);
      };
      const usage = "usage: bun scripts/upgrade-program.ts <rpc-url> --squads";
      nothingAsked([], usage);
      nothingAsked([RPC_URL], usage);
      nothingAsked(squads(BUFFER, PAYER), usage);
      nothingAsked(upgrade("--program"), usage);
      nothingAsked(upgrade("--other", STRANGER), usage);
      nothingAsked(upgrade("--program", STRANGER, "more"), usage);
      // A key file is never opened: the Solana CLI upgrades with one.
      nothingAsked(
        [RPC_URL, "deployer.json", BUFFER, PAYER, sha256(BUILD)],
        "this script is for a multisig's vault alone"
      );
      nothingAsked(
        [RPC_URL, "--squads", ZERO, BUFFER, PAYER, sha256(BUILD)],
        "--squads takes an address"
      );
      const addresses =
        "the buffer, the wallet the SOL comes back to and the program must be Solana addresses";
      nothingAsked(squads("buffer", PAYER, sha256(BUILD)), addresses);
      nothingAsked(squads(BUFFER, "wallet", sha256(BUILD)), addresses);
      nothingAsked(upgrade("--program", "bench"), addresses);
      nothingAsked(
        squads(BUFFER, PAYER, sha256(BUILD).slice(1)),
        "the build's SHA-256 must be 64 hex digits"
      );
      nothingAsked(
        [
          "http://rpc.example/?api-key=secret-key",
          "--squads",
          VAULT,
          BUFFER,
          PAYER,
          sha256(BUILD),
        ],
        "the RPC URL must be https (http only for an RPC on this machine)"
      );
    },
    TIMEOUT_MS
  );

  test(
    "a program the vault can't upgrade, and a buffer it can't use",
    async () => {
      const refused = async (
        accounts: [string, FakeAccount][],
        reason: string
      ) =>
        expectRefused(
          run("upgrade-program.ts", upgrade(), chainOf([FUNDED, ...accounts])),
          reason
        );
      const program = await upgradeableProgram();
      await refused(
        [bufferAccount(), SPILL],
        "the program isn't on this cluster"
      );
      await refused(
        [
          await upgradeableProgram({ authority: STRANGER }),
          bufferAccount(),
          SPILL,
        ],
        "the vault isn't the program's upgrade authority: only that authority can upgrade it"
      );
      await refused(
        [await upgradeableProgram({ authority: null }), bufferAccount(), SPILL],
        "the program has no upgrade authority: nobody can upgrade it"
      );
      await refused(
        [program, SPILL],
        "there is no account at the buffer's address on this cluster (an upgrade empties the buffer it used)"
      );
      await refused(
        [program, wallet(BUFFER, 5_000_000), SPILL],
        "the account at the buffer's address isn't a buffer of the upgradeable loader's"
      );
      await refused(
        [program, bufferAccount({ authority: STRANGER }), SPILL],
        `the buffer's authority is ${STRANGER}, not the vault: hand it over first`
      );
      await refused(
        [program, bufferAccount({ authority: null }), SPILL],
        "the buffer has no authority, so no upgrade can use it"
      );
    },
    TIMEOUT_MS
  );

  test(
    "another build than the one named, a build too long for a multisig, and too little SOL for the program's account",
    async () => {
      const program = await upgradeableProgram();
      // One byte differs from the build whose hash was given.
      const other = Uint8Array.from(BUILD);
      other[299] ^= 1;
      expectRefused(
        run(
          "upgrade-program.ts",
          upgrade(),
          chainOf([FUNDED, program, bufferAccount({ build: other }), SPILL])
        ),
        `the buffer holds 300 bytes whose SHA-256 is ${sha256(other)}, not ${sha256(BUILD)}: it isn't that build`
      );

      // 10,241 bytes more than the account holds: the node would simulate it, a multisig can't send it.
      const tooLong = new Uint8Array(64 + 10_241).fill(5);
      const long = run(
        "upgrade-program.ts",
        squads(BUFFER, PAYER, sha256(tooLong)),
        chainOf([FUNDED, program, bufferAccount({ build: tooLong }), SPILL])
      );
      expectRefused(
        long,
        `the build needs the program's account 10241 bytes longer, and through a multisig an upgrade can add 10240 at most: extend the program by 1 bytes or more first, which any wallet can do and the multisig can't (solana program extend ${BENCH_PROGRAM_ADDRESS} <bytes>; the loader takes no less than 10240)`
      );
      expect(long.stdout).toBe("");

      expectRefused(
        run(
          "upgrade-program.ts",
          upgrade(),
          chainOf([
            FUNDED,
            await upgradeableProgram({ lamports: 1 }),
            bufferAccount({ lamports: 1 }),
            SPILL,
          ])
        ),
        "the buffer and the program's account hold 0.000000002 SOL together, less than the 0.002402840 SOL the program's account needs at the build's size: the loader refuses the upgrade"
      );
    },
    TIMEOUT_MS
  );

  test(
    "the SOL comes back to a wallet that is there already, or the upgrade isn't printed",
    async () => {
      const program = await upgradeableProgram();
      const to = (spill: string, accounts: [string, FakeAccount][]) =>
        run(
          "upgrade-program.ts",
          squads(BUFFER, spill, sha256(BUILD)),
          chainOf([FUNDED, program, bufferAccount(), ...accounts])
        );
      expectRefused(
        to(BUFFER, []),
        "the SOL can't come back to the buffer itself: name a wallet"
      );
      for (const own of [BENCH_PROGRAM_ADDRESS, program[0]])
        expectRefused(
          to(own, []),
          "the SOL can't come back to the program's own accounts: name a wallet"
        );
      // An address nobody holds, as a mistyped one would be.
      expectRefused(
        to(STRANGER, []),
        `there is no account at ${STRANGER} on this cluster: name a wallet that holds SOL already`
      );
      // Bench's own settings account: on the cluster, and no wallet.
      const settings = await globalAccount();
      expectRefused(
        to(settings[0], [settings]),
        `${settings[0]} isn't a wallet (its owner is ${BENCH_PROGRAM_ADDRESS})`
      );
    },
    TIMEOUT_MS
  );

  test(
    "a vault that holds too little, an upgrade the node refuses, and a node that can't be asked: no transaction, and no URL left behind",
    async () => {
      const accounts = [await upgradeableProgram(), bufferAccount(), SPILL];
      const poor = run(
        "upgrade-program.ts",
        upgrade(),
        chainOf([wallet(VAULT, VAULT_FLOOR - 1), ...accounts])
      );
      expectRefused(
        poor,
        `the vault holds ${VAULT_FLOOR - 1} lamports and needs ${VAULT_FLOOR}`
      );

      const refused = run(
        "upgrade-program.ts",
        upgrade(),
        chainOf([FUNDED, ...accounts], {
          simulation: {
            err: { InstructionError: [0, "InvalidAccountData"] },
            logs: [
              "Program BPFLoaderUpgradeab1e11111111111111111111111 failed: invalid account data for instruction",
            ],
          },
        })
      );
      expectRefused(
        refused,
        'the simulation failed: {"InstructionError":[0,"InvalidAccountData"]}',
        true
      );
      // What the upgrade would do was said; its transaction never is.
      expect(documents(refused.stdout)).toHaveLength(1);
      expect(documents(refused.stdout)[0].preparing).toBe("upgrade");

      expectRefused(
        run(
          "upgrade-program.ts",
          upgrade(),
          chainOf([FUNDED, ...accounts], { fail: "getAccountInfo" })
        ),
        "the program's ProgramData account couldn't be asked of the node (Error)"
      );
      expectRefused(
        run(
          "upgrade-program.ts",
          upgrade(),
          chainOf([FUNDED, ...accounts], {
            fail: "getMinimumBalanceForRentExemption",
          })
        ),
        "the rent minimum couldn't be asked of the node (Error)"
      );
    },
    TIMEOUT_MS
  );
});

describe("with a key file", () => {
  test(
    "open-launches refuses a template that isn't frozen before it sends anything, as with --squads",
    async () => {
      // A key made here and now, in a file as the Solana CLI writes one.
      const admin = await generateKeyPairSigner(true);
      const secret = new Uint8Array(
        await crypto.subtle.exportKey("pkcs8", admin.keyPair.privateKey)
      ).slice(-32);
      const path = join(dir, "admin-keypair.json");
      writeFileSync(
        path,
        JSON.stringify([
          ...secret,
          ...getAddressEncoder().encode(admin.address),
        ])
      );
      const settings = await settingsAccount();
      const ran = run(
        "open-launches.ts",
        [RPC_URL, path, "--irreversible"],
        chainOf([
          wallet(admin.address, 50_000_000),
          await globalAccount({ admin: admin.address, treasury: TREASURY }),
          settings,
        ])
      );
      expect(ran.stderr).toContain(
        "the template isn't frozen, and the program opens launches only on a frozen template: run scripts/freeze-template.ts first"
      );
      expect(ran.code).toBe(1);
      expect(ran.stdout).toBe("");
      // Only the two accounts were read: no blockhash, no simulation, no send.
      expect(ran.methods).toEqual(["getAccountInfo", "getAccountInfo"]);
      // Here the key file is read, and the note of it shows that a read
      // in Squads mode would show too.
      expect(ran.reads).toEqual([path]);

      // Frozen, the same key goes on to send: the first thing a send asks for.
      const frozen = run(
        "open-launches.ts",
        [RPC_URL, path, "--irreversible"],
        chainOf([
          wallet(admin.address, 50_000_000),
          await globalAccount({
            admin: admin.address,
            treasury: TREASURY,
            templateFrozen: true,
          }),
          settings,
        ])
      );
      expect(frozen.methods).toEqual([
        "getAccountInfo",
        "getAccountInfo",
        "getLatestBlockhash",
      ]);
    },
    TIMEOUT_MS
  );

  test(
    "set-dlmm-template takes no --freeze: with a key file the freeze is freeze-template.ts",
    async () => {
      const ran = run(
        "set-dlmm-template.ts",
        [
          RPC_URL,
          join(dir, "no-such-keypair.json"),
          "100",
          "32",
          "--freeze",
          "--irreversible",
        ],
        chainOf([await globalAccount()])
      );
      expect(ran.code).toBe(1);
      expect(ran.stderr).toContain("--freeze goes with --squads");
      expect(ran.stdout).toBe("");
      expect(ran.asked).toEqual([]);
    },
    TIMEOUT_MS
  );
});

describe("the settings' read-back (scripts/checks/settings.ts)", () => {
  // The app pins a treasury per cluster and hands it to every browser
  // (app/lib/server/treasury-pins.ts), and the read-back holds the stored
  // one to that pin: devnet's in these runs, mainnet's where one runs as
  // mainnet.
  const TREASURY = TREASURY_PINS.devnet as Address;
  const MAINNET_TREASURY = TREASURY_PINS.mainnet as Address;

  /** A finished setup on a cluster with `genesisHash`. */
  async function finished(
    fields: Parameters<typeof globalAccount>[0] = {},
    more: Omit<Chain, "accounts"> = {}
  ) {
    const [benchFees] = await findBenchFeesPda();
    return chainOf(
      [
        await globalAccount({
          benchPayer: PAYER,
          approvalSigner: APPROVAL,
          treasury: TREASURY,
          templateFrozen: true,
          ...fields,
        }),
        await settingsAccount({ poolConfig: CONFIG }),
        await configAccount(),
        wallet(benchFees, rent(0)),
        await referralAccount(fields.treasury ?? TREASURY),
      ],
      { genesisHash: DEVNET, ...more }
    );
  }
  const EVERY_FLAG = [
    "--admin",
    VAULT,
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
    "--template",
    "100 32",
    "--config",
    CONFIG,
  ];
  const check = (args: string[], chain: Chain, env?: Record<string, string>) =>
    run("checks/settings.ts", args, chain, env ?? { SOLANA_RPC_URL: RPC_URL });

  test(
    "a finished setup with every expected value: every line ok, exit code 0, and only reads asked",
    async () => {
      const ran = check(EVERY_FLAG, await finished());
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      const lines = ran.stdout.trim().split("\n");
      expect(lines[0]).toBe("cluster: devnet");
      expect(lines.at(-1)).toBe("every check passed");
      const checks = lines.filter((line) => /^(ok  |FAIL|skip)  /.test(line));
      expect(checks).toHaveLength(31);
      expect(checks.filter((line) => !line.startsWith("ok    "))).toEqual([]);
      expect(checks).toContain(`ok    the admin is as expected: ${VAULT}`);
      expect(checks).toContain(
        "ok    the treasury is the one the app pins for this cluster"
      );
      expect(checks).toContain(
        "ok    the stored floorTick is the given template's: -53472"
      );
      expect(checks).toContain(
        `ok    Bench's DLMM Pro config is as expected: ${CONFIG}`
      );
      expect(new Set(ran.methods)).toEqual(
        new Set([
          "getGenesisHash",
          "getAccountInfo",
          "getBalance",
          "getMinimumBalanceForRentExemption",
        ])
      );
      expect(ran.reads).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "a flag that isn't given isn't checked, and the output says so; a setting that is wrong fails, with exit code 1",
    async () => {
      const partly = check(["--admin", VAULT], await finished());
      expect(partly.code).toBe(0);
      expect(partly.stdout).toContain(
        `skip  the treasury isn't compared (no --treasury): stored: ${TREASURY}`
      );
      expect(partly.stdout.trim().split("\n").at(-1)).toBe(
        "every check made passed; 8 setting(s) not compared"
      );

      const wrong = check(
        EVERY_FLAG,
        await finished({ treasury: STRANGER, pendingBenchPayer: STRANGER })
      );
      expect(wrong.code).toBe(1);
      expect(wrong.stdout).toContain(
        `FAIL  the treasury is as expected: stored: ${STRANGER}; expected: ${TREASURY}`
      );
      expect(wrong.stdout).toContain(
        `FAIL  the treasury is the one the app pins for this cluster: stored: ${STRANGER}; the app's pin: ${TREASURY} (app/lib/server/treasury-pins.ts)`
      );
      expect(wrong.stdout).toContain(
        `FAIL  no payer is waiting to confirm: ${STRANGER} is named and hasn't confirmed`
      );
      expect(wrong.stdout.trim().split("\n").at(-1)).toBe("3 check(s) failed");

      // A stored template that isn't the given one, and a cluster without settings.
      const chain = await finished();
      const [settingsAddress, account] = await settingsAccount({
        floorTick: -53_440,
        poolConfig: CONFIG,
      });
      chain.accounts[settingsAddress] = account;
      const template = check(EVERY_FLAG, chain);
      expect(template.code).toBe(1);
      expect(template.stdout).toContain(
        "FAIL  the stored floorTick is the given template's: stored: -53440; expected: -53472"
      );
      const empty = check(EVERY_FLAG, chainOf([], { genesisHash: DEVNET }));
      expect(empty.code).toBe(1);
      expect(empty.stdout).toContain("FAIL  the global settings exist");

      // What bench_fees holds and what stands at the referral address are
      // read from the cluster.
      const [benchFees] = await findBenchFeesPda();
      const short = await finished();
      short.accounts[benchFees] = { lamports: rent(0) - 1, owner: ZERO };
      delete short.accounts[await findReferralAccount(TREASURY)];
      const lacking = check(EVERY_FLAG, short);
      expect(lacking.code).toBe(1);
      expect(lacking.stdout).toContain(
        "FAIL  bench_fees holds its rent minimum: 650239 lamports; the minimum is 650240"
      );
      expect(lacking.stdout).toContain(
        "FAIL  the referral account is the treasury's wrapped-SOL account: it doesn't exist: scripts/create-referral-account.ts creates it"
      );
      expect(lacking.stdout.trim().split("\n").at(-1)).toBe(
        "2 check(s) failed"
      );
    },
    TIMEOUT_MS
  );

  test(
    "the cluster must be the one named: devnet by default, mainnet with --mainnet and its own URL, a chain on this machine with --local",
    async () => {
      const onMainnet = await finished(
        { treasury: MAINNET_TREASURY },
        { genesisHash: MAINNET }
      );
      const notDevnet = check([], onMainnet);
      expect(notDevnet.code).toBe(2);
      expect(notDevnet.stderr).toBe("Not devnet: stopping.\n");
      expect(notDevnet.stdout).toBe("");
      expect(notDevnet.methods).toEqual(["getGenesisHash"]);

      const mainnetFlags = EVERY_FLAG.map((value) =>
        value === TREASURY ? MAINNET_TREASURY : value
      );
      const mainnet = check(["--mainnet", ...mainnetFlags], onMainnet, {
        MAINNET_RPC_URL: RPC_URL,
      });
      expect(mainnet.code).toBe(0);
      expect(mainnet.stdout).toStartWith("cluster: mainnet\n");
      // Mainnet's own pin is what counts there: devnet's treasury on
      // mainnet fails that check, though --treasury names it.
      const devnetTreasuryOnMainnet = check(
        ["--mainnet", ...EVERY_FLAG],
        await finished({}, { genesisHash: MAINNET }),
        { MAINNET_RPC_URL: RPC_URL }
      );
      expect(devnetTreasuryOnMainnet.code).toBe(1);
      expect(devnetTreasuryOnMainnet.stdout).toContain(
        `FAIL  the treasury is the one the app pins for this cluster: stored: ${TREASURY}; the app's pin: ${MAINNET_TREASURY} (app/lib/server/treasury-pins.ts)`
      );
      expect(devnetTreasuryOnMainnet.stdout.trim().split("\n").at(-1)).toBe(
        "1 check(s) failed"
      );
      const notMainnet = check(["--mainnet"], await finished(), {
        MAINNET_RPC_URL: RPC_URL,
      });
      expect(notMainnet.code).toBe(2);
      expect(notMainnet.stderr).toBe("Not mainnet: stopping.\n");

      // --mainnet never falls back to the other URL, nor the default to mainnet's.
      const unset = check(["--mainnet"], onMainnet, {
        SOLANA_RPC_URL: RPC_URL,
      });
      expect(unset.code).toBe(2);
      expect(unset.stderr).toBe("MAINNET_RPC_URL isn't set.\n");
      expect(unset.asked).toEqual([]);
      const unsetDevnet = check([], onMainnet, { MAINNET_RPC_URL: RPC_URL });
      expect(unsetDevnet.code).toBe(2);
      expect(unsetDevnet.stderr).toBe("SOLANA_RPC_URL isn't set.\n");

      const local = check(
        ["--local", "--admin", VAULT],
        await finished({}, { genesisHash: addressOf(8) }),
        { SOLANA_RPC_URL: "http://127.0.0.1:8899" }
      );
      expect(local.code).toBe(0);
      expect(local.stdout).toStartWith(
        `cluster: local (genesis hash ${addressOf(8)})\n`
      );
      const notLocal = check(["--local"], await finished());
      expect(notLocal.code).toBe(2);
      expect(notLocal.stderr).toBe("--local is for a chain on this machine.\n");
      expect(notLocal.asked).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "a copy of a cluster on this machine isn't that cluster: refused by default and with --mainnet before anything is asked, read with --local",
    async () => {
      // As a local copy of mainnet answers: mainnet's genesis hash, on this machine.
      const copy = await finished(
        { treasury: MAINNET_TREASURY },
        { genesisHash: MAINNET }
      );
      for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
        const asMainnet = check(["--mainnet", "--admin", VAULT], copy, {
          MAINNET_RPC_URL: `http://${host}:8897`,
        });
        expect(asMainnet.code).toBe(2);
        expect(asMainnet.stderr).toBe(
          "An RPC on this machine isn't mainnet, whatever chain it copies: read it with --local.\n"
        );
        expect(asMainnet.stdout).toBe("");
        expect(asMainnet.asked).toEqual([]);
      }
      // The same for a copy of devnet, which the default would take for devnet.
      const asDevnet = check([], await finished(), {
        SOLANA_RPC_URL: "http://127.0.0.1:8997",
      });
      expect(asDevnet.code).toBe(2);
      expect(asDevnet.stderr).toBe(
        "An RPC on this machine isn't devnet, whatever chain it copies: read it with --local.\n"
      );
      expect(asDevnet.asked).toEqual([]);
      // --local reads the copy, says whose genesis hash it answers with, and holds it to no pin.
      const local = check(
        ["--local", "--admin", VAULT, "--treasury", MAINNET_TREASURY],
        copy,
        {
          SOLANA_RPC_URL: "http://127.0.0.1:8897",
        }
      );
      expect(local.code).toBe(0);
      expect(local.stdout).toStartWith(
        `cluster: local (genesis hash ${MAINNET})\n`
      );
      expect(local.stdout).not.toContain("the app pins");
    },
    TIMEOUT_MS
  );

  test(
    "it never starts on a plain-http URL elsewhere, on arguments it doesn't know, or prints more of an error than its kind",
    async () => {
      const chain = await finished();
      const plain = check([], chain, {
        SOLANA_RPC_URL: "http://rpc.example/?api-key=secret-key",
      });
      expect(plain.code).toBe(2);
      expect(plain.stderr).toBe(
        "the RPC URL must be https (http only for an RPC on this machine)\n"
      );
      expect(plain.asked).toEqual([]);

      // The URL given as an argument, as the admin scripts take it.
      const argument = check([RPC_URL, "--admin", VAULT], chain);
      expect(argument.code).toBe(2);
      expect(argument.stderr).toStartWith(
        "an argument isn't one of this script's flags (the RPC URL is never an argument: it comes from SOLANA_RPC_URL or MAINNET_RPC_URL)\nusage: "
      );
      expect(argument.asked).toEqual([]);
      const badValue = check(["--frozen", "maybe"], chain);
      expect(badValue.code).toBe(2);
      expect(badValue.stderr).toStartWith("--frozen takes yes or no\nusage: ");

      for (const fail of ["getGenesisHash", "getAccountInfo", "getBalance"]) {
        const stopped = check(EVERY_FLAG, { ...chain, fail });
        expect(stopped.code).toBe(1);
        expect(stopped.stderr).toBe("stopped: Error\n");
        expect(stopped.stdout).not.toContain("every check");
      }
    },
    TIMEOUT_MS
  );
});
