import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { getBase58Decoder, getBase58Encoder, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  PRESALE_DEPOSIT_DISCRIMINATOR,
  PULL_KEYS_DISCRIMINATOR,
  REGISTER_PULL_KEY_DISCRIMINATOR,
  START_PULL_KEY_RECOVERY_DISCRIMINATOR,
} from "../../generated/bench";
import {
  changedSettings,
  MULTISIG_DISCRIMINATOR,
  programDataAddress,
  pullKeysFilters,
  readGlobal,
  readMultisig,
  readProgramData,
  readTemplate,
  watchedActions,
  type RpcTransactionJson,
} from "./chain";
import {
  GLOBAL,
  globalBytes,
  multisigBytes,
  NOBODY,
  POOL_CONFIG,
  programDataBytes,
  pullKeysBytes,
  TEMPLATE,
  templateBytes,
  testAddress,
} from "./test-accounts";

const encode58 = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);
const decode58 = (text: string) =>
  new Uint8Array(getBase58Encoder().encode(text));
const PROGRAM = BENCH_PROGRAM_ADDRESS;

describe("the program's data account", () => {
  test("its last deploy's slot and who may upgrade it; nobody once the authority is given up", () => {
    expect(
      readProgramData(programDataBytes(445_392_000n, testAddress(5)))
    ).toEqual({
      deploySlot: "445392000",
      upgradeAuthority: testAddress(5),
    });
    expect(readProgramData(programDataBytes(7n, null))).toEqual({
      deploySlot: "7",
      upgradeAuthority: null,
    });
  });

  test("anything else isn't one: another kind of loader account, half a head, an option that is neither", () => {
    const other = programDataBytes(7n, testAddress(5));
    new DataView(other.buffer).setUint32(0, 2, true);
    expect(readProgramData(other)).toBeNull();
    expect(
      readProgramData(programDataBytes(7n, null).subarray(0, 44))
    ).toBeNull();
    const odd = programDataBytes(7n, testAddress(5));
    odd[12] = 2;
    expect(readProgramData(odd)).toBeNull();
  });

  test("its address is the program's own, under the upgradeable loader", async () => {
    // Bench's program data account on every cluster the program is deployed to with its own id.
    const address = await programDataAddress(PROGRAM);
    expect(address).toBe(await programDataAddress(PROGRAM));
    expect(address).not.toBe(await programDataAddress(testAddress(5)));
    expect(decode58(address)).toHaveLength(32);
  });
});

describe("the settings, each by its name", () => {
  test("the global settings: who holds which role, the site's address, the two switches, and the bytes no field names", () => {
    expect(readGlobal(globalBytes())).toEqual({
      admin: GLOBAL.admin,
      "admin in waiting": NOBODY,
      "Bench's payer": GLOBAL.benchPayer,
      "payer in waiting": NOBODY,
      "approval key": GLOBAL.approvalSigner,
      treasury: GLOBAL.treasury,
      "site address for passkeys": "https://bench.markets",
      "launches open": "no",
      "template frozen": "no",
      "retired and reserved bytes": "00".repeat(76 + 1 + 16),
    });
    // A longer read than the account (the watcher asks for 512 bytes of each) reads the same.
    const padded = new Uint8Array(512);
    padded.set(globalBytes());
    expect(readGlobal(padded)).toEqual(readGlobal(globalBytes()));
    expect(readGlobal(globalBytes().subarray(0, 300))).toBeNull();
  });

  test("every change of the account shows as a change of exactly its setting", () => {
    const before = readGlobal(globalBytes())!;
    const changes: [Parameters<typeof globalBytes>[0], string][] = [
      [{ admin: testAddress(50) }, "admin"],
      [{ pendingAdmin: testAddress(50) }, "admin in waiting"],
      [{ benchPayer: testAddress(50) }, "Bench's payer"],
      [{ pendingBenchPayer: testAddress(50) }, "payer in waiting"],
      [{ approvalSigner: testAddress(50) }, "approval key"],
      [{ treasury: testAddress(50) }, "treasury"],
      [{ passkeyOrigin: "https://evil.example" }, "site address for passkeys"],
      [{ launchesOpen: true }, "launches open"],
      [{ templateFrozen: true }, "template frozen"],
      [{ retiredByte: 1 }, "retired and reserved bytes"],
    ];
    for (const [change, name] of changes) {
      const changed = changedSettings(before, readGlobal(globalBytes(change))!);
      expect([name, changed.map((setting) => setting.name)]).toEqual([
        name,
        [name],
      ]);
    }
    expect(
      changedSettings(before, readGlobal(globalBytes({ launchesOpen: true }))!)
    ).toEqual([{ name: "launches open", from: "no", to: "yes" }]);
  });

  test("the launch template: every value by its field, Bench's config, and its reserved bytes", () => {
    const template = readTemplate(templateBytes())!;
    expect(template).toEqual({
      "template's startingMarketCap": "100000000000",
      "template's tickSpacing": "32",
      "template's floorTick": "-23040",
      "template's topTick": "443616",
      "template's floorSqrtPrice": "5832000000000000000",
      "template's targetIncreaseBps": "2500",
      "template's feeSqrtPriceStepBps": "15968",
      "template's orderLamports": "1000000",
      "template's orderSaleTokens": "10000000",
      "template's floorArrayIndex": "-9",
      "template's topArrayIndex": "168",
      "DLMM Pro config": POOL_CONFIG,
      "template's reserved bytes": "00".repeat(32),
    });
    for (const field of Object.keys(TEMPLATE) as (keyof typeof TEMPLATE)[]) {
      const other = { [field]: 5 } as Partial<typeof TEMPLATE>;
      expect(
        changedSettings(template, readTemplate(templateBytes(other))!).map(
          (setting) => setting.name
        )
      ).toEqual([`template's ${field}`]);
    }
    // A config set anew is a change of its own; none set reads as none.
    const other = testAddress(7);
    expect(
      changedSettings(template, readTemplate(templateBytes({}, other))!)
    ).toEqual([{ name: "DLMM Pro config", from: POOL_CONFIG, to: other }]);
    expect(
      readTemplate(
        templateBytes({}, "11111111111111111111111111111111" as Address)
      )!["DLMM Pro config"]
    ).toBe("none");
    expect(readTemplate(templateBytes().subarray(0, 100))).toBeNull();
  });

  test("a setting that is new, or gone, is a change too", () => {
    expect(changedSettings({}, { admin: "A" })).toEqual([
      { name: "admin", from: "(not there)", to: "A" },
    ]);
    expect(changedSettings({ admin: "A" }, {})).toEqual([
      { name: "admin", from: "A", to: "(not there)" },
    ]);
    expect(changedSettings({ admin: "A" }, { admin: "A" })).toEqual([]);
  });
});

describe("the multisig", () => {
  const members = [testAddress(30), testAddress(10), testAddress(20)];

  test("its threshold, how many transactions it has had, its members in a fixed order, and who else may change it", () => {
    const facts = readMultisig(
      multisigBytes({ threshold: 2, transactions: 7n, members })
    );
    expect(facts).toEqual({
      threshold: 2,
      transactions: "7",
      members: [...members].sort(),
      configAuthority: NOBODY,
    });
    // With a rent collector the members lie 32 bytes further on.
    expect(
      readMultisig(
        multisigBytes({
          threshold: 3,
          transactions: 8n,
          members,
          rentCollector: testAddress(40),
          configAuthority: testAddress(41),
        })
      )
    ).toEqual({
      threshold: 3,
      transactions: "8",
      members: [...members].sort(),
      configAuthority: testAddress(41),
    });
  });

  test("its discriminator is Anchor's for an account called Multisig", () => {
    const expected = createHash("sha256")
      .update("account:Multisig")
      .digest()
      .subarray(0, 8);
    expect([...MULTISIG_DISCRIMINATOR]).toEqual([...expected]);
  });

  test("another account, or one cut short, isn't one", () => {
    const bytes = multisigBytes({ threshold: 2, transactions: 7n, members });
    const other = bytes.slice();
    other[0] ^= 1;
    expect(readMultisig(other)).toBeNull();
    expect(readMultisig(bytes.subarray(0, bytes.length - 1))).toBeNull();
    expect(readMultisig(new Uint8Array(50))).toBeNull();
    const odd = bytes.slice();
    odd[94] = 2;
    expect(readMultisig(odd)).toBeNull();
  });
});

describe("what a transaction did with a member's pull key or pool", () => {
  const payer = testAddress(2);
  const owner = testAddress(60);
  const stranger = testAddress(61);
  const data = (discriminator: Iterable<number>) =>
    encode58(new Uint8Array([...discriminator, 1, 2, 3]));
  const transaction = (
    of: Partial<{
      keys: string[];
      signatures: number;
      instructions: { programIdIndex: number; data: string }[];
      inner: { programIdIndex: number; data: string }[];
      loaded: string[];
      failed: boolean;
    }>
  ): RpcTransactionJson => ({
    meta: {
      err: of.failed ? { InstructionError: [0, { Custom: 6001 }] } : null,
      innerInstructions: of.inner ? [{ instructions: of.inner }] : [],
      loadedAddresses: { writable: of.loaded ?? [], readonly: [] },
    },
    transaction: {
      message: {
        accountKeys: of.keys ?? [owner, payer, PROGRAM],
        header: { numRequiredSignatures: of.signatures ?? 2 },
        instructions: of.instructions ?? [],
      },
    },
  });

  test("each of the four that Bench's relays send, called directly or by another program, and who signed", () => {
    for (const [discriminator, name] of [
      [DLMM_WITHDRAW_ALL_DISCRIMINATOR, "a pull"],
      [REGISTER_PULL_KEY_DISCRIMINATOR, "a pull key registered"],
      [
        START_PULL_KEY_RECOVERY_DISCRIMINATOR,
        "a pull key's replacement started",
      ],
      [
        CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
        "a pull key's replacement cancelled",
      ],
    ] as const) {
      expect(
        watchedActions(
          transaction({
            instructions: [{ programIdIndex: 2, data: data(discriminator) }],
          }),
          PROGRAM,
          decode58
        )
      ).toEqual({ actions: [name], signers: [owner, payer] });
      expect(
        watchedActions(
          transaction({
            keys: [stranger, testAddress(62)],
            signatures: 1,
            instructions: [
              { programIdIndex: 1, data: data([9, 9, 9, 9, 9, 9, 9, 9]) },
            ],
            inner: [{ programIdIndex: 2, data: data(discriminator) }],
            // The program's address came from a lookup table.
            loaded: [PROGRAM],
          }),
          PROGRAM,
          decode58
        )
      ).toEqual({ actions: [name], signers: [stranger] });
    }
  });

  test("nothing else: another instruction of Bench's, the same bytes sent to another program, a transaction that failed", () => {
    const pull = data(DLMM_WITHDRAW_ALL_DISCRIMINATOR);
    expect(
      watchedActions(
        transaction({
          instructions: [
            { programIdIndex: 2, data: data(PRESALE_DEPOSIT_DISCRIMINATOR) },
            {
              programIdIndex: 2,
              data: encode58(new Uint8Array([191, 48, 76])),
            },
            { programIdIndex: 2, data: "not base58 0OIl" },
          ],
        }),
        PROGRAM,
        decode58
      ).actions
    ).toEqual([]);
    expect(
      watchedActions(
        transaction({
          keys: [owner, payer, testAddress(63)],
          instructions: [{ programIdIndex: 2, data: pull }],
        }),
        PROGRAM,
        decode58
      ).actions
    ).toEqual([]);
    expect(
      watchedActions(
        transaction({
          failed: true,
          instructions: [{ programIdIndex: 2, data: pull }],
        }),
        PROGRAM,
        decode58
      )
    ).toEqual({ actions: [], signers: [owner, payer] });
  });

  test("the pull-key accounts are asked for by their size and their discriminator", () => {
    expect(pullKeysFilters(encode58)).toEqual([
      { dataSize: 223 },
      {
        memcmp: {
          offset: 0,
          bytes: encode58(new Uint8Array(PULL_KEYS_DISCRIMINATOR)),
        },
      },
    ]);
    expect(pullKeysBytes(owner, 1n)).toHaveLength(223);
  });
});
