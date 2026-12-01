/**
 * The admin scripts' Squads mode (squads-export.ts): the transaction the
 * Squads app imports, read back byte by byte; the documented sample it must
 * have the shape of; its message alone, which Squads' backup app imports,
 * against the texts that app took on devnet; the scripts' `--squads`
 * argument; the simulation that comes before anything is printed; and what
 * the vault must hold and be.
 * No network: where a node is asked, `fetch` is replaced, so @solana/kit's
 * own RPC code runs against answers made here.
 *   bun test --conditions=react-server scripts/lib/squads-export.test.ts
 */
import { describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  createNoopSigner,
  createSolanaRpc,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Encoder,
  getBase64Encoder,
  isSignerRole,
  isWritableRole,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findDlmmSettingsPda,
  findGlobalPda,
  getAcceptAdminInstructionAsync,
  getAcceptBenchPayerInstructionAsync,
  getFreezeTemplateInstructionAsync,
  getInitializeGlobalInstructionAsync,
  getSetAdminInstructionAsync,
  getSetDlmmTemplateInstructionAsync,
} from "../../app/generated/bench";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import {
  exportForSquads,
  findProgramDataAddress,
  parseAdminArgument,
  printForSquads,
  rentShortfall,
  SQUADS_BACKUP,
  requireAdminArgument,
  requireUpgradeAuthority,
  simulateForSquads,
  SIMULATION_FEE_LAMPORTS,
  SquadsSimulationError,
  SQUADS_NEXT,
  squadsOutput,
  upgradeAuthorityProblem,
  vaultFundingProblem,
  type SquadsExport,
} from "./squads-export";

const VAULT = "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** An address that is nobody's: 32 times the same byte. */
const addressOf = (byte: number) =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));
const NEW_ADMIN = addressOf(7);
const OTHER = addressOf(9);
const vault = createNoopSigner(VAULT);

// ---------------------------------------------------------------- a transaction's bytes, read by hand

type ReadInstruction = {
  programAddress: Address;
  accounts: { address: Address; signer: boolean; writable: boolean }[];
  data: Uint8Array;
};

/**
 * A transaction's wire bytes, read by its layout alone, with none of
 * @solana/kit's transaction codecs: the signatures, then the message's
 * header, its accounts, its recent blockhash and its instructions.
 */
function readWire(bytes: Uint8Array) {
  let at = 0;
  const byte = () => bytes[at++];
  const take = (length: number) => bytes.slice(at, (at += length));
  /** Solana's short number: seven bits a byte, the lowest first. */
  const short = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const next = byte();
      value |= (next & 0x7f) << shift;
      if ((next & 0x80) === 0) return value;
    }
  };
  const signatures = Array.from({ length: short() }, () => take(64));
  // A versioned message begins with a byte whose top bit is set; a legacy
  // one begins with its header, whose first byte counts the signers.
  const legacy = (bytes[at] & 0x80) === 0;
  const header = [byte(), byte(), byte()];
  const addresses = Array.from({ length: short() }, () =>
    getAddressDecoder().decode(take(32))
  );
  const blockhash = take(32);
  const [signers, readonlySigners, readonlyOthers] = header;
  const account = (index: number) => ({
    address: addresses[index],
    signer: index < signers,
    writable:
      index < signers
        ? index < signers - readonlySigners
        : index < addresses.length - readonlyOthers,
  });
  const instructions: ReadInstruction[] = Array.from(
    { length: short() },
    () => ({
      programAddress: addresses[byte()],
      accounts: Array.from({ length: short() }, () => account(byte())),
      data: take(short()),
    })
  );
  return {
    signatures,
    legacy,
    header,
    addresses,
    blockhash,
    instructions,
    left: bytes.length - at,
  };
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const fromBase58 = (text: string) =>
  new Uint8Array(getBase58Encoder().encode(text));

/** The shape the Squads app imports: one signature slot of zeros, a legacy message, a blockhash of zeros, nothing after. */
function expectImportShape(wire: ReturnType<typeof readWire>) {
  expect(wire.signatures).toHaveLength(1);
  expect(hex(wire.signatures[0])).toBe("00".repeat(64));
  expect(wire.legacy).toBe(true);
  expect(hex(wire.blockhash)).toBe("00".repeat(32));
  expect(wire.left).toBe(0);
}

/**
 * The exported bytes carry exactly `instructions`, for `VAULT` alone to
 * sign: each instruction's program, accounts in order and data, and for
 * each account the widest role the transaction gives it (the vault's, as
 * the fee payer, signer and writable). And the listing beside them says
 * what the bytes say.
 */
function expectCarries(exported: SquadsExport, instructions: Instruction[]) {
  const wire = readWire(fromBase58(exported.base58));
  expectImportShape(wire);
  expect(exported.instructions).toEqual(
    wire.instructions.map((read) => ({
      ...read,
      data: hex(read.data),
      dataBase64: base64(read.data),
    }))
  );
  // The same bytes in both encodings.
  expect(hex(new Uint8Array(getBase64Encoder().encode(exported.base64)))).toBe(
    hex(fromBase58(exported.base58))
  );
  // The message alone: the transaction without its count byte and its one
  // empty signature, and nothing else.
  const whole = fromBase58(exported.base58);
  expect(whole[0]).toBe(1);
  expect(hex(fromBase58(exported.messageBase58))).toBe(hex(whole.subarray(65)));
  expect(wire.header.slice(0, 2)).toEqual([1, 0]);
  expect(wire.addresses[0]).toBe(VAULT);
  // Every address once, and nothing the instructions don't name: no
  // compute-budget program, for one.
  const named = new Set<string>([VAULT]);
  for (const instruction of instructions) {
    named.add(instruction.programAddress);
    for (const { address } of instruction.accounts ?? []) named.add(address);
  }
  expect(new Set<string>(wire.addresses)).toEqual(named);
  expect(wire.addresses).toHaveLength(named.size);
  // The readonly accounts at the end are counted by the header's third byte.
  const widest = (address: Address) =>
    instructions
      .flatMap((instruction) => instruction.accounts ?? [])
      .filter((account) => account.address === address)
      .map((account) => account.role);
  const readonly = [...named].filter(
    (address) =>
      address !== VAULT && !widest(address as Address).some(isWritableRole)
  );
  expect(wire.header[2]).toBe(readonly.length);

  expect(wire.instructions).toHaveLength(instructions.length);
  instructions.forEach((instruction, index) => {
    const read = wire.instructions[index];
    expect(read.programAddress).toBe(instruction.programAddress);
    expect(hex(read.data)).toBe(
      hex(new Uint8Array(instruction.data ?? new Uint8Array(0)))
    );
    expect(read.accounts).toEqual(
      (instruction.accounts ?? []).map(({ address }) => ({
        address,
        signer: address === VAULT,
        writable: address === VAULT || widest(address).some(isWritableRole),
      }))
    );
    // No instruction asks for a signature the transaction doesn't hold.
    for (const { address, role } of instruction.accounts ?? [])
      if (isSignerRole(role)) expect(address).toBe(VAULT);
  });
  return wire;
}

const TEMPLATE = dlmmTemplateArguments({
  startingMarketCap: 100_000_000_000n,
  tickSpacing: 32,
  orderLamports: 1_000_000n,
});

async function setDlmmTemplate() {
  return await getSetDlmmTemplateInstructionAsync({
    admin: vault,
    startingMarketCap: TEMPLATE.startingMarketCap,
    startingSqrtPrice: TEMPLATE.startingSqrtPrice,
    tickSpacing: TEMPLATE.tickSpacing,
    floorTick: TEMPLATE.floorTick,
    feeSqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
    orderLamports: TEMPLATE.orderLamports,
  });
}

describe("the transaction the Squads app imports", () => {
  test("one instruction: a legacy message with the vault as fee payer and only signer, a signature slot and a blockhash of zeros", async () => {
    const instruction = await getSetAdminInstructionAsync({
      admin: vault,
      newAdmin: NEW_ADMIN,
    });
    const exported = exportForSquads(VAULT, [instruction]);
    const wire = expectCarries(exported, [instruction]);
    // The vault, the settings it changes, and the program: (1, 0, 1).
    expect(wire.header).toEqual([1, 0, 1]);
    const [global] = await findGlobalPda();
    expect(wire.addresses).toEqual([VAULT, global, BENCH_PROGRAM_ADDRESS]);

    // The whole transaction, pinned: what @solana/kit 8.6.0 writes for a
    // message without a lifetime and a transaction nobody signed.
    expect(exported.base58).toBe(
      "8HvZLzqobYCHyPVfQPH5wTzwvgWfnLCyKLKVZMfNy6mrQ3AiNePdqQuXQFE2BLZjFRT7GsjCfk4eRwAp6UqG1ohe3h3QRUMd6VLu4eGX6cMQ6oACsLbf58DZm2HxR6wCv4ifg5foSeusDAFK8u1pz32SJZkhK2w5uYYbgFZd4fnDyaLs68jgx3eJMd9DbmvtNfs9ugW2kP1wqLQDmXsaPhkSSrr1wAQvxZMjFwh9yEkZi39ar1yjPBuzzPwvFM7MZT38zqf8XbxRKs6xjKZnjXfLVdCc4gXPDYkoFRH8u7AdniDrQsU8SpSEtzLYkeS7uALmkszEPdp"
    );
  });

  test("the listing says what the bytes say: the vault signer and writable, although `set_admin` only reads it", async () => {
    const instruction = await getSetAdminInstructionAsync({
      admin: vault,
      newAdmin: NEW_ADMIN,
    });
    // The builder asks for a signature only: the fee payer's place makes
    // the vault writable in the transaction.
    expect(instruction.accounts[0].role).toBe(AccountRole.READONLY_SIGNER);
    const [global] = await findGlobalPda();
    expect(exportForSquads(VAULT, [instruction]).instructions).toEqual([
      {
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: [
          { address: VAULT, signer: true, writable: true },
          { address: global, signer: false, writable: true },
        ],
        data: hex(new Uint8Array(instruction.data)),
        dataBase64: base64(new Uint8Array(instruction.data)),
      },
    ]);
    // The data as the owner compares it: the instruction's own number, then the new admin.
    expect(hex(new Uint8Array(instruction.data))).toBe(
      `fba300345bc2bb5c${"07".repeat(32)}`
    );
  });

  test("an account an instruction only reads, and a program that isn't the last account: the freeze alone", async () => {
    const freeze = await getFreezeTemplateInstructionAsync({ admin: vault });
    const exported = exportForSquads(VAULT, [freeze]);
    const wire = expectCarries(exported, [freeze]);
    const [global] = await findGlobalPda();
    const [dlmmSettings] = await findDlmmSettingsPda();
    // The vault, the settings, and two that are only read: (1, 0, 2).
    expect(wire.header).toEqual([1, 0, 2]);
    expect(wire.addresses).toEqual([
      VAULT,
      global,
      BENCH_PROGRAM_ADDRESS,
      dlmmSettings,
    ]);
    expect(exported.instructions).toEqual([
      {
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: [
          { address: VAULT, signer: true, writable: true },
          { address: global, signer: false, writable: true },
          { address: dlmmSettings, signer: false, writable: false },
        ],
        data: "1a3b7c7bdb5f5619",
        dataBase64: "Gjt8e9tfVhk=",
      },
    ]);
  });

  test("two instructions in one transaction, in their order: the template set and frozen", async () => {
    const set = await setDlmmTemplate();
    const freeze = await getFreezeTemplateInstructionAsync({ admin: vault });
    const exported = exportForSquads(VAULT, [set, freeze]);
    const wire = expectCarries(exported, [set, freeze]);
    // The vault; the settings and the template, each written by one of the
    // two; the System Program and Bench's program: (1, 0, 2).
    expect(wire.header).toEqual([1, 0, 2]);
    expect(wire.addresses).toHaveLength(5);

    const [global] = await findGlobalPda();
    const [dlmmSettings] = await findDlmmSettingsPda();
    // An account has one role in a transaction, the widest: the settings,
    // which only the freeze writes, and the template, which only the first
    // writes, are writable in both.
    expect(exported.instructions).toEqual([
      {
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: [
          { address: VAULT, signer: true, writable: true },
          { address: global, signer: false, writable: true },
          { address: dlmmSettings, signer: false, writable: true },
          { address: SYSTEM_PROGRAM, signer: false, writable: false },
        ],
        data: hex(new Uint8Array(set.data)),
        dataBase64: base64(new Uint8Array(set.data)),
      },
      {
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: [
          { address: VAULT, signer: true, writable: true },
          { address: global, signer: false, writable: true },
          { address: dlmmSettings, signer: false, writable: true },
        ],
        data: "1a3b7c7bdb5f5619",
        dataBase64: "Gjt8e9tfVhk=",
      },
    ]);
    // The other order is another transaction.
    expect(exportForSquads(VAULT, [freeze, set]).base58).not.toBe(
      exported.base58
    );
  });

  test("the message alone, for Squads' backup app: a legacy message that starts at its header, pinned", async () => {
    const exported = exportForSquads(VAULT, [
      await getSetAdminInstructionAsync({ admin: vault, newAdmin: NEW_ADMIN }),
    ]);
    const message = fromBase58(exported.messageBase58);
    // No version byte: one signer, none of them read-only, one account only read.
    expect([...message.subarray(0, 3)]).toEqual([1, 0, 1]);
    // Three accounts, the vault first.
    expect(message[3]).toBe(3);
    expect(getAddressDecoder().decode(message.subarray(4, 36))).toBe(VAULT);
    // 65 bytes shorter than the transaction, and otherwise the same.
    expect(message.length).toBe(fromBase58(exported.base58).length - 65);
    expect(exported.messageBase58).toBe(
      "KiqBWkzRddwEMvRSZwSi9mrNwJQha6WTrcWzADqwytMxA61bm3SjNNzQmu8zRkbAFj3BNnyuYmdina2UqR8cJMMriXQru8ZHZfaMbiCtkrc4E127e5VccbRHBoQEzmF7AxYwy9Gdd5aDGYqmKEn4NDmaMeKE5qmeXoWvJYdB2hvYqE3f1bVJVKgyhsE3iWefxZu7jVo9uNsJGtbYqMAZdPHYHcyEg8XdqiZFGrRnj1kRLhZL7Y"
    );
    expect(exported.messageBase58).not.toBe(exported.base58);
  });

  test("the message and the base64 data are what Squads' backup app took and showed on devnet on 2026-12-01", async () => {
    // The vault of the devnet multisig 3sTzUxXgMvtduqQHs1NayBHG7eWnxKTT2w6f9MRzuyuM
    // and devnet's admin: the handover of docs/docs-index.md, step 27.
    const devnetVault =
      "EG8z3YcJEGQY9jeSEnsJshLkFT3Pcr9wJtaD5AUApQUh" as Address;
    const devnetAdmin =
      "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
    const signer = createNoopSigner(devnetVault);
    // Squads transaction 4 there: imported from exactly this text.
    const accept = exportForSquads(devnetVault, [
      await getAcceptAdminInstructionAsync({ newAdmin: signer }),
    ]);
    expect(accept.messageBase58).toBe(
      "262EThv3z67fZoztpdTLumWMyptvrZQym92Gi3P64FAh4mYwETJzatcx1ViLs7id4fbvgXDpyBoCjP8L6Je5k3KQvooFfVhnXomWFpB94GcMKaNzY3Vax6P2CpBDN1WhDpwUgcuDcrgiwXx4c6HRVRyrS2QZzyBWNPL7XGUUTk1vQqXEJwbE5RoQ7kVUSzj6G54KsSy"
    );
    // What its preview showed under "Data", base64.
    expect(accept.instructions.map((i) => i.dataBase64)).toEqual([
      "cCotWnS1Dao=",
    ]);
    expect(accept.instructions[0].data).toBe("702a2d5a74b50daa");
    // Squads transaction 5: the vault names the old admin again.
    const back = exportForSquads(devnetVault, [
      await getSetAdminInstructionAsync({
        admin: signer,
        newAdmin: devnetAdmin,
      }),
    ]);
    expect(back.messageBase58).toBe(
      "KiqBatBxjdtqLaqrVsUi1eiiJdR4MsrAkHbr3ESYN6uuoRqhYwTK5PDiD7Hg1NbYGgKRG23u3tDf4QggzxsM7xCzwyDsNdT74pxJfi5EsqaWVLWnbyDkPSjB2dKyUmY9wzpKUUvY1iJeBewmHPNfSsSqPRsShzBv52qzEAzCsJzNCv4hQm7kAuhPcdPSmY3EKDxMufd19S1xAdjek32SerKKMyQSZvLTsDUQ5qw8eKfYrEr6S9"
    );
    expect(back.instructions.map((i) => i.dataBase64)).toEqual([
      "+6MANFvCu1z6je80pFfGYKhNd7VTGnogHojK4FoMGlG6QxeyXPXHPg==",
    ]);
  });

  test("an instruction without data lists it as empty in both forms", () => {
    const exported = exportForSquads(VAULT, [
      {
        programAddress: OTHER,
        accounts: [{ address: VAULT, role: AccountRole.READONLY_SIGNER }],
      },
    ]);
    expect(exported.instructions[0].data).toBe("");
    expect(exported.instructions[0].dataBase64).toBe("");
  });

  test("the documented sample (`solana-verify export-pda-tx --encoding base58`) has the same shape", () => {
    const sample = readWire(
      fromBase58(
        "P6vBfcPaaXb8fZoT3NBAYEcdtEj7tubA1k2gBxmFKZ3UWF5YyrmDMFTvLKALCJoUuRsPAjMckudYruCu3eeWQtuDrFbEMLxLFutnKXac974fnkMivcwUdY66VLjbxQT6ATmcy7F4hBtz1G4P1h6iBJLhb8WtrtgY3i4qq45MUEb7RjuMEfUFXKrNgPdGxkz5xvMHq3dxKRcpmEK5k2DkeW6SUQYBVe19Ga3B9GyhTX8k3CMt9JCEah13WyRnQd8GjoK6sTEvGJym6xDNvmd8yiJYSNcaYwEJsjHEUf4Yh6kAC7ki2KRvVAr3NVe1gjqK9McrwSQjtUatvydTG8Zovcr7PPUEMf3yPMgKXjZLB2QpkH63yTTYdNAnWFuv9E6b6nYRqye5XcNi436yKw5U14fXh65yK34bgYLi9328UT1huJELsJU9BRGnGUmb6GWp6c2WL5BhnzgNTSnt9TXFfEgUMzhvKzpVBxLP44hwqqBdyUhHFysCF37531PnmiESq8x1xou23xJ6FcQbc199754MkqQd7tX9CUznGzAEqHGkzn3VBoJnojsKtgYmiTYbdRsT1CU18MbYEE7WvGAvXyxxbpNzbAcc94HrnM6cqRGmwhEBroPfFghTdmzg9D"
      )
    );
    expectImportShape(sample);
    // One signer, the fee payer, and it is writable.
    expect(sample.header.slice(0, 2)).toEqual([1, 0]);
    // Its own two instructions: a compute-unit price and the upload.
    expect(sample.instructions.map((i) => i.programAddress)).toEqual([
      "ComputeBudget111111111111111111111111111111" as Address,
      "verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC" as Address,
    ]);
    // In the upload the fee payer signs, as the vault does in an export.
    expect(sample.instructions[1].accounts[1]).toEqual({
      address: sample.addresses[0],
      signer: true,
      writable: true,
    });
  });
});

describe("what can't go to the multisig", () => {
  test("a vault that isn't an address, or is the all-zero key", async () => {
    const instruction = await getFreezeTemplateInstructionAsync({
      admin: vault,
    });
    // Empty, not base58 (a 0), a character too many, and the all-zero key.
    for (const bad of [
      "",
      "not-an-address",
      VAULT.replace("8", "0"),
      `${VAULT}1`,
      SYSTEM_PROGRAM,
    ])
      expect(() => exportForSquads(bad, [instruction])).toThrow(
        "the multisig's vault must be a Solana address, not the all-zero key"
      );
  });

  test("no instruction at all", () => {
    expect(() => exportForSquads(VAULT, [])).toThrow(
      "there is no instruction to hand to the multisig"
    );
  });

  test("an instruction that needs a signature besides the vault's, alone or after one that doesn't", async () => {
    const refusal =
      "an instruction needs a signature besides the vault's: it can't go through the multisig alone";
    // `accept_bench_payer` is the payer's own to sign.
    const payers = await getAcceptBenchPayerInstructionAsync({
      benchPayer: createNoopSigner(OTHER),
    });
    expect(() => exportForSquads(VAULT, [payers])).toThrow(refusal);
    const freeze = await getFreezeTemplateInstructionAsync({ admin: vault });
    expect(() => exportForSquads(VAULT, [freeze, payers])).toThrow(refusal);
    // A second signer that only reads counts as much as one that writes.
    const [global] = await findGlobalPda();
    for (const role of [
      AccountRole.READONLY_SIGNER,
      AccountRole.WRITABLE_SIGNER,
    ])
      expect(() =>
        exportForSquads(VAULT, [
          {
            programAddress: BENCH_PROGRAM_ADDRESS,
            accounts: [
              { address: VAULT, role: AccountRole.READONLY_SIGNER },
              { address: global, role: AccountRole.WRITABLE },
              { address: OTHER, role },
            ],
            data: new Uint8Array([1]),
          },
        ])
      ).toThrow(refusal);
    // Signed by the vault alone, the payer's instruction passes.
    expect(
      exportForSquads(VAULT, [
        await getAcceptBenchPayerInstructionAsync({ benchPayer: vault }),
      ]).instructions
    ).toHaveLength(1);
  });
});

describe("the admin's place in a script's arguments", () => {
  test("a keypair file's path, with what follows it", () => {
    expect(parseAdminArgument(["admin.json", "100", "32"])).toEqual({
      mode: "key",
      keypairPath: "admin.json",
      rest: ["100", "32"],
    });
    expect(parseAdminArgument(["admin.json"])).toEqual({
      mode: "key",
      keypairPath: "admin.json",
      rest: [],
    });
  });

  test("`--squads <vault address>`, two arguments, with what follows them", () => {
    expect(
      parseAdminArgument(["--squads", VAULT, "100", "32", "--freeze"])
    ).toEqual({
      mode: "squads",
      vault: VAULT,
      rest: ["100", "32", "--freeze"],
    });
    expect(parseAdminArgument(["--squads", VAULT])).toEqual({
      mode: "squads",
      vault: VAULT,
      rest: [],
    });
    // Only in the admin's place: later it is an argument like any other.
    expect(parseAdminArgument(["admin.json", "--squads", VAULT])).toEqual({
      mode: "key",
      keypairPath: "admin.json",
      rest: ["--squads", VAULT],
    });
  });

  test("nothing there: null, for the script's own usage text", () => {
    expect(parseAdminArgument([])).toBeNull();
  });

  test("`--squads` without an address a vault can have is refused, and the refusal quotes nothing", () => {
    for (const rest of [
      [],
      ["not-an-address"],
      ["admin-keypair.json"],
      ["--name", VAULT],
      [SYSTEM_PROGRAM],
      [`${VAULT}x`],
    ]) {
      let said = "";
      try {
        parseAdminArgument(["--squads", ...rest]);
      } catch (error) {
        said = (error as Error).message;
      }
      expect(said).toBe(
        "--squads takes an address: the multisig's vault must be a Solana address, not the all-zero key"
      );
    }
  });

  test("a script ends with that reason, and exit code 1", () => {
    const exits: unknown[] = [];
    const exit = spyOn(process, "exit").mockImplementation(((code) => {
      exits.push(code);
      throw new Error("the script ended");
    }) as typeof process.exit);
    const said: unknown[][] = [];
    const error = spyOn(console, "error").mockImplementation((...line) => {
      said.push(line);
    });
    try {
      expect(() => requireAdminArgument(["--squads", "nope"])).toThrow(
        "the script ended"
      );
      expect(exits).toEqual([1]);
      expect(said).toEqual([
        [
          "--squads takes an address: the multisig's vault must be a Solana address, not the all-zero key",
        ],
      ]);
      // What it accepts comes back as it is.
      expect(requireAdminArgument(["--squads", VAULT])).toEqual({
        mode: "squads",
        vault: VAULT,
        rest: [],
      });
      expect(requireAdminArgument([])).toBeNull();
      expect(exits).toHaveLength(1);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- a node that isn't one

const RPC_URL = "https://rpc.example/?api-key=secret-key";
type Asked = { method: string; params: unknown[] };

/**
 * Runs `body` with `fetch` replaced: each request gets what `answer`
 * returns as its result, and `answer` may throw, or return a Response of
 * its own. @solana/kit's RPC code runs as it is, so numbers arrive the way
 * a real node's do (as bigints).
 */
async function withNode<T>(
  answer: (asked: Asked) => unknown,
  body: (rpc: ReturnType<typeof createSolanaRpc>, asked: Asked[]) => Promise<T>
): Promise<T> {
  const asked: Asked[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    _input: string | URL | Request,
    init?: RequestInit
  ) => {
    const call = JSON.parse(String(init?.body)) as Asked & { id: unknown };
    asked.push({ method: call.method, params: call.params });
    const result = answer({ method: call.method, params: call.params });
    if (result instanceof Response) return result;
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: call.id, result }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as unknown as typeof fetch);
  try {
    return await body(createSolanaRpc(RPC_URL), asked);
  } finally {
    fetchSpy.mockRestore();
  }
}

/** What a node answers to a simulation. */
const simulated = (err: unknown, logs: string[] = []) => ({
  context: { slot: 1 },
  value: {
    err,
    logs,
    accounts: null,
    unitsConsumed: 4_321,
    returnData: null,
    innerInstructions: null,
    replacementBlockhash: {
      blockhash: addressOf(3),
      lastValidBlockHeight: 1_000,
    },
  },
});
const RENT_MINIMUM = 650_240n;
/** A node with the rent of 2026-11-10 (5,080 lamports for each byte and for the 128 every account has), the given balances, and a simulation that ends with `err`. */
const node =
  (balances: Record<string, number>, err: unknown = null, logs?: string[]) =>
  ({ method, params }: Asked) => {
    if (method === "getMinimumBalanceForRentExemption")
      return (128 + Number(params[0])) * 5_080;
    if (method === "getBalance")
      return { context: { slot: 1 }, value: balances[String(params[0])] ?? 0 };
    if (method === "simulateTransaction") return simulated(err, logs);
    throw new Error(`the test's node wasn't expected to be asked ${method}`);
  };

/** What an error says, wherever it says it. */
const saidBy = (error: unknown) =>
  `${String(error)} ${(error as Error).stack ?? ""} ${JSON.stringify(
    Object.entries(error as object)
  )} ${String((error as Error).cause ?? "")}`;

async function thrownBy(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

describe("the simulation before anything is printed", () => {
  test("the exported transaction itself is simulated: no signature check, a recent blockhash in the place of the zeros", async () => {
    const exported = exportForSquads(VAULT, [
      await getFreezeTemplateInstructionAsync({ admin: vault }),
    ]);
    await withNode(node({}), async (rpc, asked) => {
      await simulateForSquads(rpc, exported);
      expect(asked).toEqual([
        {
          method: "simulateTransaction",
          params: [
            exported.base64,
            {
              encoding: "base64",
              commitment: "confirmed",
              sigVerify: false,
              replaceRecentBlockhash: true,
            },
          ],
        },
      ]);
    });
  });

  test("a transaction the program refuses throws its error as JSON, with the programs' log beside it", async () => {
    const exported = exportForSquads(VAULT, [
      await getFreezeTemplateInstructionAsync({ admin: vault }),
    ]);
    const logs = [
      "Program log: AnchorError occurred. Error Code: NotAdmin. Error Number: 6000.",
    ];
    await withNode(
      node({}, { InstructionError: [0, { Custom: 6000 }] }, logs),
      async (rpc) => {
        const error = await thrownBy(() => simulateForSquads(rpc, exported));
        expect(error).toBeInstanceOf(SquadsSimulationError);
        // A node's numbers arrive as bigints, which JSON.stringify refuses.
        expect(error.message).toBe(
          'the simulation failed: {"InstructionError":[0,{"Custom":6000}]}'
        );
        expect((error as SquadsSimulationError).logs).toEqual(logs);
        expect(saidBy(error)).not.toContain("rpc.example");
      }
    );
    // An error that is only a name, as a missing fee payer's is.
    await withNode(node({}, "AccountNotFound"), async (rpc) => {
      const error = await thrownBy(() => simulateForSquads(rpc, exported));
      expect(error.message).toBe('the simulation failed: "AccountNotFound"');
    });
  });

  test("a node that can't be asked: only the error's kind is passed on, never its text, which can carry the RPC URL", async () => {
    const exported = exportForSquads(VAULT, [
      await getFreezeTemplateInstructionAsync({ admin: vault }),
    ]);
    const unreachable = () => {
      // As Bun's own error for a host it can't reach: the URL is in it.
      throw Object.assign(
        new Error(
          `Unable to connect. Is the computer able to access the url? ${RPC_URL}`
        ),
        { name: "ConnectionRefused", path: RPC_URL }
      );
    };
    const refused = () =>
      new Response(`no such key: ${RPC_URL}`, {
        status: 401,
        statusText: `Unauthorized for ${RPC_URL}`,
      });
    const complaining = () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "0",
          error: { code: -32005, message: `over the limit of ${RPC_URL}` },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const said: string[] = [];
    for (const answer of [unreachable, refused, complaining])
      await withNode(answer, async (rpc) => {
        const error = await thrownBy(() => simulateForSquads(rpc, exported));
        expect(error).not.toBeInstanceOf(SquadsSimulationError);
        for (const secret of ["rpc.example", "secret-key", "api-key"])
          expect(saidBy(error)).not.toContain(secret);
        said.push(error.message);
      });
    expect(said[0]).toBe(
      "the simulation couldn't be asked of the node (ConnectionRefused)"
    );
    // @solana/kit's own errors, by their number.
    expect(said[1]).toMatch(
      /^the simulation couldn't be asked of the node \(SolanaError -?\d+\)$/
    );
    expect(said[2]).toMatch(
      /^the simulation couldn't be asked of the node \(SolanaError -?\d+\)$/
    );
  });
});

describe("what the vault must hold", () => {
  test("its own rent minimum and the simulation's fee, where the instructions take nothing from it", () => {
    const needs = RENT_MINIMUM + SIMULATION_FEE_LAMPORTS;
    expect(SIMULATION_FEE_LAMPORTS).toBe(5_000n);
    expect(
      vaultFundingProblem({ vaultLamports: needs, rentMinimum: RENT_MINIMUM })
    ).toBeNull();
    expect(
      vaultFundingProblem({
        vaultLamports: needs,
        rentMinimum: RENT_MINIMUM,
        takes: { lamports: 0n, purpose: "nothing" },
      })
    ).toBeNull();
    for (const vaultLamports of [0n, RENT_MINIMUM, needs - 1n])
      expect(
        vaultFundingProblem({ vaultLamports, rentMinimum: RENT_MINIMUM })
      ).toBe(
        `the vault holds ${vaultLamports} lamports and needs 655240: 650240 as its own rent minimum, and 5000 for the fee this script's simulation charges it (the simulation spends nothing). Send SOL to the vault first`
      );
  });

  test("what the instructions take from it besides, named in the refusal", () => {
    const takes = {
      lamports: 650_240n,
      purpose: "the rent minimum of bench_fees",
    };
    const needs = 650_240n + RENT_MINIMUM + SIMULATION_FEE_LAMPORTS;
    expect(
      vaultFundingProblem({
        vaultLamports: needs,
        rentMinimum: RENT_MINIMUM,
        takes,
      })
    ).toBeNull();
    // Enough for the payment alone isn't enough: 0.001 SOL pays the 0.00065
    // and leaves the vault below its own minimum, which Solana refuses.
    for (const vaultLamports of [650_240n, 1_000_000n, needs - 1n])
      expect(
        vaultFundingProblem({ vaultLamports, rentMinimum: RENT_MINIMUM, takes })
      ).toBe(
        `the vault holds ${vaultLamports} lamports and needs 1305480: 650240 for the rent minimum of bench_fees, 650240 as its own rent minimum, and 5000 for the fee this script's simulation charges it (the simulation spends nothing). Send SOL to the vault first`
      );
  });

  test("what an account lacks of its rent minimum: lamports already there count", async () => {
    const account = addressOf(5);
    for (const [held, space, lacks] of [
      [0, 0, 650_240n],
      [650_239, 0, 1n],
      [650_240, 0, 0n],
      [9_999_999, 0, 0n],
      // The DLMM Pro settings (143 bytes) and the global settings (362).
      [0, 143, 1_376_680n],
      [1_000_000, 143, 376_680n],
      [0, 362, 2_489_200n],
    ] as const)
      await withNode(node({ [account]: held }), async (rpc, asked) => {
        expect(await rentShortfall(rpc, account, space)).toBe(lacks);
        expect(asked.map(({ method, params }) => [method, params[0]])).toEqual([
          ["getMinimumBalanceForRentExemption", space],
          ["getBalance", account],
        ]);
      });
  });
});

describe("the program's upgrade authority, which alone can create the settings", () => {
  /** A ProgramData account's first bytes: its kind, a slot, and its upgrade authority (null: none). */
  const programData = (authority: Address | null, kind = 3) => {
    const head = new Uint8Array(45);
    head[0] = kind;
    head[4] = 77;
    if (authority) {
      head[12] = 1;
      head.set(getAddressEncoder().encode(authority), 13);
    }
    return head;
  };

  test("the vault is it, or the reason it can't sign `initialize_global`", () => {
    expect(upgradeAuthorityProblem(programData(VAULT), VAULT)).toBeNull();
    // More bytes than the head are the program's own: they change nothing.
    expect(
      upgradeAuthorityProblem(
        new Uint8Array([...programData(VAULT), 1, 2, 3]),
        VAULT
      )
    ).toBeNull();
    expect(upgradeAuthorityProblem(programData(OTHER), VAULT)).toBe(
      "the vault isn't the program's upgrade authority: only that authority can create the global settings (initialize_global)"
    );
    expect(upgradeAuthorityProblem(programData(null), VAULT)).toBe(
      "the program has no upgrade authority: nobody can create its global settings (initialize_global)"
    );
    // A program made final keeps the bytes of its last authority.
    const final = programData(VAULT);
    final[12] = 0;
    expect(upgradeAuthorityProblem(final, VAULT)).toBe(
      "the program has no upgrade authority: nobody can create its global settings (initialize_global)"
    );
    expect(upgradeAuthorityProblem(null, VAULT)).toBe(
      "the program isn't on this cluster"
    );
  });

  test("bytes that aren't a ProgramData account's head are refused as unreadable", () => {
    const unreadable = "the program's ProgramData account can't be read";
    // A Program account (kind 2), a cut head, a kind in the wrong byte
    // order, and an authority marked neither there nor missing.
    const flagged = programData(VAULT);
    flagged[12] = 2;
    const swapped = programData(VAULT, 0);
    swapped[3] = 3;
    for (const bytes of [
      programData(VAULT, 2),
      programData(VAULT).slice(0, 44),
      new Uint8Array(0),
      swapped,
      flagged,
    ])
      expect(upgradeAuthorityProblem(bytes, VAULT)).toBe(unreadable);
  });

  test("the account read is the one `initialize_global` names, and only its head is asked for", async () => {
    const instruction = await getInitializeGlobalInstructionAsync({
      authority: vault,
      passkeyOrigin: new TextEncoder().encode("https://bench.markets"),
    });
    const address = await findProgramDataAddress(BENCH_PROGRAM_ADDRESS);
    expect(address).toBe(instruction.accounts[2].address);

    const account = (authority: Address | null) => ({
      context: { slot: 1 },
      value: authority && {
        lamports: 1_141_440,
        owner: "BPFLoaderUpgradeab1e11111111111111111111111",
        executable: false,
        rentEpoch: 0,
        space: 45,
        data: [
          Buffer.from(programData(authority)).toString("base64"),
          "base64",
        ],
      },
    });
    await withNode(
      () => account(VAULT),
      async (rpc, asked) => {
        await requireUpgradeAuthority(rpc, BENCH_PROGRAM_ADDRESS, VAULT);
        expect(asked).toEqual([
          {
            method: "getAccountInfo",
            params: [
              address,
              {
                encoding: "base64",
                dataSlice: { offset: 0, length: 45 },
                commitment: "confirmed",
              },
            ],
          },
        ]);
      }
    );
    await withNode(
      () => account(OTHER),
      async (rpc) => {
        const error = await thrownBy(() =>
          requireUpgradeAuthority(rpc, BENCH_PROGRAM_ADDRESS, VAULT)
        );
        expect(error.message).toBe(
          "the vault isn't the program's upgrade authority: only that authority can create the global settings (initialize_global)"
        );
      }
    );
    await withNode(
      () => account(null),
      async (rpc) => {
        const error = await thrownBy(() =>
          requireUpgradeAuthority(rpc, BENCH_PROGRAM_ADDRESS, VAULT)
        );
        expect(error.message).toBe("the program isn't on this cluster");
      }
    );
  });
});

describe("what a script prints in Squads mode", () => {
  test("the action, the mode, the vault, the transaction in both encodings, its message alone, what is in them, and what to do with each", async () => {
    const exported = exportForSquads(VAULT, [
      await getFreezeTemplateInstructionAsync({ admin: vault }),
    ]);
    expect(squadsOutput("freeze_template", VAULT, exported)).toEqual({
      action: "freeze_template",
      mode: "squads",
      vault: VAULT,
      transaction: { base58: exported.base58, base64: exported.base64 },
      message: { base58: exported.messageBase58 },
      instructions: exported.instructions,
      next: "Squads app: Developers, Transaction Builder, Add instruction, Import base58 encoded tx: paste transaction.base58. Compare the instructions with what Squads shows, simulate there, then Initiate Transaction.",
      backup:
        "If the Squads app can't be reached, Squads' backup app (backup.app.squads.so): give it an RPC URL on its Settings page and the multisig account's address, not the vault's. Transactions, Import Transaction: paste message.base58. Compare the instructions with what it shows (each instruction's dataBase64), Simulate, Import, then load the page again to see the new transaction.",
    });
    expect(
      Object.keys(squadsOutput("freeze_template", VAULT, exported))
    ).toEqual([
      "action",
      "mode",
      "vault",
      "transaction",
      "message",
      "instructions",
      "next",
      "backup",
    ]);
    // Each text names the screen's own words and the field to paste there.
    expect(SQUADS_NEXT).toContain("Import base58 encoded tx");
    expect(SQUADS_NEXT).toContain("transaction.base58");
    expect(SQUADS_NEXT).not.toContain("message.base58");
    expect(SQUADS_BACKUP).toContain("Import Transaction");
    expect(SQUADS_BACKUP).toContain("message.base58");
    expect(SQUADS_BACKUP).not.toContain("transaction.base58");
  });

  /** `printForSquads` against `answer`, with what it printed and what it asked. */
  async function printing(
    answer: (asked: Asked) => unknown,
    input: Parameters<typeof printForSquads>[1]
  ) {
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...line) => {
      printed.push(line.join(" "));
    });
    try {
      return await withNode(answer, async (rpc, asked) => {
        let error: Error | null = null;
        try {
          await printForSquads(rpc, input);
        } catch (caught) {
          error = caught as Error;
        }
        return { printed, asked: asked.map(({ method }) => method), error };
      });
    } finally {
      log.mockRestore();
    }
  }

  test("printed once, after the vault's balance and the simulation, and it is the simulated transaction", async () => {
    const instructions = [
      await setDlmmTemplate(),
      await getFreezeTemplateInstructionAsync({ admin: vault }),
    ];
    const simulatedWires: unknown[] = [];
    const ran = await printing(
      (asked) => {
        if (asked.method === "simulateTransaction")
          simulatedWires.push(asked.params[0]);
        return node({ [VAULT]: 10_000_000 })(asked);
      },
      {
        action: "set_dlmm_template, freeze_template",
        vault: VAULT,
        instructions,
        takes: {
          lamports: 1_376_680n,
          purpose: "the rent of the DLMM Pro settings account",
        },
      }
    );
    expect(ran.error).toBeNull();
    expect(ran.asked).toEqual([
      "getMinimumBalanceForRentExemption",
      "getBalance",
      "simulateTransaction",
    ]);
    expect(ran.printed).toHaveLength(1);
    const exported = exportForSquads(VAULT, instructions);
    expect(JSON.parse(ran.printed[0])).toEqual(
      squadsOutput("set_dlmm_template, freeze_template", VAULT, exported)
    );
    expect(simulatedWires).toEqual([exported.base64]);
    // Two spaces of indentation, as the scripts print everything.
    expect(ran.printed[0]).toStartWith('{\n  "action": ');
  });

  test("a vault that holds too little: refused before the simulation, and nothing is printed", async () => {
    const freeze = await getFreezeTemplateInstructionAsync({ admin: vault });
    // Nothing in it at all, and one lamport short of the settings' rent.
    for (const [held, takes, needs] of [
      [0, undefined, 655_240],
      [
        2_031_919,
        {
          lamports: 1_376_680n,
          purpose: "the rent of the DLMM Pro settings account",
        },
        2_031_920,
      ],
    ] as const) {
      const ran = await printing(node({ [VAULT]: held }), {
        action: "freeze_template",
        vault: VAULT,
        instructions: [freeze],
        takes,
      });
      expect(ran.error?.message).toStartWith(
        `the vault holds ${held} lamports and needs ${needs}: `
      );
      expect(ran.asked).toEqual([
        "getMinimumBalanceForRentExemption",
        "getBalance",
      ]);
      expect(ran.printed).toEqual([]);
    }
    // One lamport more, and it goes through.
    const enough = await printing(node({ [VAULT]: 2_031_920 }), {
      action: "freeze_template",
      vault: VAULT,
      instructions: [freeze],
      takes: {
        lamports: 1_376_680n,
        purpose: "the rent of the DLMM Pro settings account",
      },
    });
    expect(enough.error).toBeNull();
    expect(enough.printed).toHaveLength(1);
  });

  test("a transaction the program would refuse is never printed", async () => {
    const ran = await printing(
      node(
        { [VAULT]: 10_000_000 },
        { InstructionError: [1, { Custom: 6034 }] }
      ),
      {
        action: "freeze_template",
        vault: VAULT,
        instructions: [
          await getFreezeTemplateInstructionAsync({ admin: vault }),
        ],
      }
    );
    expect(ran.error).toBeInstanceOf(SquadsSimulationError);
    expect(ran.error?.message).toBe(
      'the simulation failed: {"InstructionError":[1,{"Custom":6034}]}'
    );
    expect(ran.asked).toContain("simulateTransaction");
    expect(ran.printed).toEqual([]);
  });

  test("instructions the multisig can't sign alone are refused before the node is asked anything", async () => {
    const ran = await printing(node({ [VAULT]: 10_000_000 }), {
      action: "accept_bench_payer",
      vault: VAULT,
      instructions: [
        await getAcceptBenchPayerInstructionAsync({
          benchPayer: createNoopSigner(OTHER),
        }),
      ],
    });
    expect(ran.error?.message).toBe(
      "an instruction needs a signature besides the vault's: it can't go through the multisig alone"
    );
    expect(ran.asked).toEqual([]);
    expect(ran.printed).toEqual([]);
  });

  test("a node that can't be asked for the balance: its kind alone, and nothing is printed", async () => {
    const ran = await printing(
      () => {
        throw new Error(`no route to ${RPC_URL}`);
      },
      {
        action: "freeze_template",
        vault: VAULT,
        instructions: [
          await getFreezeTemplateInstructionAsync({ admin: vault }),
        ],
      }
    );
    expect(ran.error?.message).toBe(
      "the rent minimum couldn't be asked of the node (Error)"
    );
    expect(saidBy(ran.error)).not.toContain("rpc.example");
    expect(ran.printed).toEqual([]);
  });
});
