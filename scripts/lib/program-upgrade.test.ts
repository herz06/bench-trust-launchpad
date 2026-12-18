/**
 * The program's upgrade through a multisig (scripts/lib/program-upgrade.ts):
 * the loader's instruction, and each thing that must hold before it is
 * handed to the members. No node and no chain.
 *   bun test --conditions=react-server scripts/lib/program-upgrade.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../app/generated/bench";
import {
  BUFFER_HEADER,
  bufferProblem,
  buildOf,
  buildProblem,
  comesBack,
  growthProblem,
  isSha256,
  MOST_GROWTH_THROUGH_A_PROGRAM,
  PROGRAM_DATA_HEADER,
  sha256Of,
  solOf,
  spillProblem,
  UPGRADE_PURPOSE,
  UPGRADEABLE_LOADER_ADDRESS,
  upgradeInstruction,
} from "./program-upgrade";
import {
  exportForSquads,
  findProgramDataAddress,
  upgradeAuthorityProblem,
} from "./squads-export";

const VAULT = "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83" as Address;
const SYSTEM = "11111111111111111111111111111111" as Address;
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;
/** An address that is nobody's: 32 times the same byte. */
const addressOf = (byte: number) =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));
const BUFFER = addressOf(7);
const WALLET = addressOf(8);
const OTHER = addressOf(9);

/** A buffer account's data: its kind, its authority (null: none) and the build. */
function bufferData(authority: Address | null, build: Uint8Array): Uint8Array {
  const data = new Uint8Array(BUFFER_HEADER + build.length);
  data.set([1, 0, 0, 0, authority ? 1 : 0]);
  if (authority) data.set(getAddressEncoder().encode(authority), 5);
  data.set(build, BUFFER_HEADER);
  return data;
}
const BUILD = Uint8Array.from({ length: 300 }, (_, at) => (at * 7) % 251);
const buffer = (authority: Address | null = VAULT, build = BUILD) => ({
  owner: UPGRADEABLE_LOADER_ADDRESS as string,
  data: bufferData(authority, build),
});

describe("the loader's upgrade instruction", () => {
  test("number 3 with nothing after it, and its seven accounts in the loader's order", async () => {
    const programData = await findProgramDataAddress(BENCH_PROGRAM_ADDRESS);
    const instruction = upgradeInstruction({
      program: BENCH_PROGRAM_ADDRESS,
      programData,
      buffer: BUFFER,
      spill: WALLET,
      authority: VAULT,
    });
    expect(instruction.programAddress).toBe(UPGRADEABLE_LOADER_ADDRESS);
    // UpgradeableLoaderInstruction::Upgrade: a 4-byte number, little-endian.
    expect([...(instruction.data ?? [])]).toEqual([3, 0, 0, 0]);
    expect(instruction.accounts).toEqual([
      { address: programData, role: AccountRole.WRITABLE },
      { address: BENCH_PROGRAM_ADDRESS, role: AccountRole.WRITABLE },
      { address: BUFFER, role: AccountRole.WRITABLE },
      { address: WALLET, role: AccountRole.WRITABLE },
      {
        address: "SysvarRent111111111111111111111111111111111" as Address,
        role: AccountRole.READONLY,
      },
      {
        address: "SysvarC1ock11111111111111111111111111111111" as Address,
        role: AccountRole.READONLY,
      },
      { address: VAULT, role: AccountRole.READONLY_SIGNER },
    ]);
  });

  test("as the multisig's transaction: the vault alone signs, and the SOL may come back to the vault itself", async () => {
    const programData = await findProgramDataAddress(BENCH_PROGRAM_ADDRESS);
    const listed = (spill: Address) =>
      exportForSquads(VAULT, [
        upgradeInstruction({
          program: BENCH_PROGRAM_ADDRESS,
          programData,
          buffer: BUFFER,
          spill,
          authority: VAULT,
        }),
      ]).instructions;
    const writable = (address: Address) => ({
      address,
      signer: false,
      writable: true,
    });
    const readonly = (address: string) => ({
      address: address as Address,
      signer: false,
      writable: false,
    });
    const signer = { address: VAULT, signer: true, writable: true };
    expect(listed(WALLET)).toEqual([
      {
        programAddress: UPGRADEABLE_LOADER_ADDRESS,
        accounts: [
          writable(programData),
          writable(BENCH_PROGRAM_ADDRESS),
          writable(BUFFER),
          writable(WALLET),
          readonly("SysvarRent111111111111111111111111111111111"),
          readonly("SysvarC1ock11111111111111111111111111111111"),
          signer,
        ],
        data: "03000000",
        dataBase64: "AwAAAA==",
      },
    ]);
    expect(listed(VAULT)[0].accounts[3]).toEqual(signer);
    expect(listed(VAULT)[0].accounts[6]).toEqual(signer);
  });
});

describe("devnet's upgrade of 2026-12-18, at mainnet's sizes", () => {
  // A throwaway program whose upgrade authority was the vault of the
  // rehearsal's devnet multisig. What scripts/upgrade-program.ts printed for
  // it went through the screens of Squads' backup app (Import Transaction,
  // its simulation, two approvals, Execute: Squads transaction 12), and the
  // program then held the build byte for byte (docs/docs-index.md, step 58).
  const DEVNET_VAULT =
    "EG8z3YcJEGQY9jeSEnsJshLkFT3Pcr9wJtaD5AUApQUh" as Address;
  const PROGRAM = "6Ps4WVTzLRd8aGRJsYwnVsvKX4KVNhtxguiRBKu2jqxr" as Address;
  const PROGRAM_DATA = "wH1syaozx1h2u9BVfPwkh7RRXggmyr1oQduwAC7MstK" as Address;

  test("the text the backup app took, and the text the Squads app takes, are what is printed for the same upgrade", async () => {
    expect(await findProgramDataAddress(PROGRAM)).toBe(PROGRAM_DATA);
    const exported = exportForSquads(DEVNET_VAULT, [
      upgradeInstruction({
        program: PROGRAM,
        programData: PROGRAM_DATA,
        buffer: "ANhZbHadKewbgm8uWeDuasy1YVdMjbhGZEAWBsjNkCJL" as Address,
        spill: "4b1uosG8jYjV6DUQeE3T2ktnMVuTNH4L3swAtRHwZNtw" as Address,
        authority: DEVNET_VAULT,
      }),
    ]);
    expect(exported.messageBase58).toBe(
      "eKjU1Aib7Fo3mf4UWkJU7dhLF7XhiiqJnjdJUNHErzpuwJ9CeUJCNCiG2DiJvy5YpE4fXo5TVR1HGqmgQv3QdwLJKyoKE5ffqjg6A1JKPK5aMarACWA3LUtGeLd9iKR7PNFvHNSh7afJYJS6oYxemSHuHzWBFWSoXtcSWCKrtsRFkkpKdXZ3AYM1QAZmNChaMNFdYTVKxCe3NimUw96fupQNaG28kHJHZVL7Qyg5CXnUaYbon5Gsz4o4Rn4TNjd1MPMKrZTo9Ym9PUSQi3oaWEqySbSfofqHBh2wyhKthS9h9WocxaqgRBydS3BmoXG8qcnM3vatTC4pTVWPTXjGqadBSieTV4NHrP6fJz4h6xzXosyHHHqVbrBGCUBCgg2DxffusGiu222Vo8PdPwv3jyQkY8anXmRvaK"
    );
    expect(exported.base58).toBe(
      "FY859QCZourbHri6TpbQ7MiHmsC5bwh9uYwwqJAcq5kB3uziDUtodGrTPm2kyru8VzVhpnX33v1SN5FxkQNL9jkKi4ku71tJurEg2GRA4tzY6BKtP6fP2k3TxcDKGJ5qs7a6skZLys7qxSLbDjv8bYZBg4CzzNHVix5zXJsWeZZ8VEmQEv7hgKd4x912Xv3wJjdyYLyhVtHM7c9VzkUFXAV2fA58fvkWwb9NvHcof7YjJ4j3UowAGzc1TRrZNpqEdcLySfhtFYL79nt95f8M9gWFC3D9GC6ustUTAvR8Fns6iuTLRPs5uPKLLuPzkEGtCcbjuGGWWZ7ESFWUqMRWP56yptNKiCJjTictFma5UVSpyXa397ZQhanUhnK1ymFLfZawkwVdWrRnz5vkECS2YgYghQ16isJA7GSYr1jZ2Sw6FPazpfQwW9jkCdHYTUBzSdMpvV6rVm1avZmrK5YZzcoNZ6FvRiN15k2gJ471LVpJbJ2QiHuipJu7Qjq"
    );
  });
});

describe("the program's upgrade authority, in the upgrade's words", () => {
  /** A ProgramData account's first bytes: its kind, a slot, and its upgrade authority (null: none). */
  function programData(authority: Address | null): Uint8Array {
    const head = new Uint8Array(PROGRAM_DATA_HEADER);
    head.set([3, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0, authority ? 1 : 0]);
    if (authority) head.set(getAddressEncoder().encode(authority), 13);
    return head;
  }

  test("the vault passes; another authority, none, and no program are each refused", () => {
    const problem = (head: Uint8Array | null) =>
      upgradeAuthorityProblem(head, VAULT, UPGRADE_PURPOSE);
    expect(problem(programData(VAULT))).toBeNull();
    expect(problem(programData(OTHER))).toBe(
      "the vault isn't the program's upgrade authority: only that authority can upgrade it"
    );
    expect(problem(programData(null))).toBe(
      "the program has no upgrade authority: nobody can upgrade it"
    );
    expect(problem(null)).toBe("the program isn't on this cluster");
  });
});

describe("the buffer", () => {
  test("the vault's buffer with a build in it passes, and its build is every byte after the head", () => {
    expect(bufferProblem(buffer(), VAULT)).toBeNull();
    expect([...buildOf(buffer())]).toEqual([...BUILD]);
  });

  test("no account, and accounts that are no buffer of the loader's", () => {
    expect(bufferProblem(null, VAULT)).toBe(
      "there is no account at the buffer's address on this cluster (an upgrade empties the buffer it used)"
    );
    const notOne =
      "the account at the buffer's address isn't a buffer of the upgradeable loader's";
    // A wallet, and a buffer's bytes under another owner.
    expect(
      bufferProblem({ owner: SYSTEM, data: new Uint8Array(0) }, VAULT)
    ).toBe(notOne);
    expect(bufferProblem({ ...buffer(), owner: TOKEN_PROGRAM }, VAULT)).toBe(
      notOne
    );
    // The loader's other kinds: none yet, a program, a program's data.
    for (const kind of [0, 2, 3]) {
      const data = bufferData(VAULT, BUILD);
      data[0] = kind;
      expect(
        bufferProblem({ owner: UPGRADEABLE_LOADER_ADDRESS, data }, VAULT)
      ).toBe(notOne);
    }
    // Cut short, and an authority flag that is neither yes nor no.
    expect(
      bufferProblem(
        {
          owner: UPGRADEABLE_LOADER_ADDRESS,
          data: bufferData(VAULT, BUILD).subarray(0, BUFFER_HEADER - 1),
        },
        VAULT
      )
    ).toBe(notOne);
    const flagged = bufferData(VAULT, BUILD);
    flagged[4] = 2;
    expect(
      bufferProblem({ owner: UPGRADEABLE_LOADER_ADDRESS, data: flagged }, VAULT)
    ).toBe(notOne);
  });

  test("a buffer the vault can't use: no authority, another's, or empty", () => {
    expect(bufferProblem(buffer(null), VAULT)).toBe(
      "the buffer has no authority, so no upgrade can use it: write the build into a new buffer"
    );
    expect(bufferProblem(buffer(OTHER), VAULT)).toBe(
      `the buffer's authority is ${OTHER}, not the vault: hand it over first (solana program set-buffer-authority <buffer> --new-buffer-authority <vault>)`
    );
    expect(bufferProblem(buffer(VAULT, new Uint8Array(0)), VAULT)).toBe(
      "the buffer holds no build"
    );
  });
});

describe("the build in the buffer", () => {
  const ABC = new TextEncoder().encode("abc");
  /** SHA-256 of "abc" (FIPS 180-2's first example). */
  const ABC_SHA =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

  test("hashed as sha256sum hashes its file, and held to the hash that was named", () => {
    expect(sha256Of(ABC)).toBe(ABC_SHA);
    expect(buildProblem(ABC, ABC_SHA)).toBeNull();
    expect(buildProblem(ABC, ABC_SHA.toUpperCase())).toBeNull();
    const other = ABC_SHA.replace(/^ba/, "bb");
    expect(buildProblem(ABC, other)).toBe(
      `the buffer holds 3 bytes whose SHA-256 is ${ABC_SHA}, not ${other}: it isn't that build`
    );
    // One byte more, as a file padded with a zero would be, is another build.
    expect(buildProblem(Uint8Array.from([...ABC, 0]), ABC_SHA)).not.toBeNull();
  });

  test("what can be a SHA-256", () => {
    expect(isSha256(ABC_SHA)).toBe(true);
    expect(isSha256(ABC_SHA.toUpperCase())).toBe(true);
    for (const not of [
      "",
      ABC_SHA.slice(1),
      `${ABC_SHA}0`,
      ABC_SHA.replace(/^b/, "g"),
      `0x${ABC_SHA.slice(2)}`,
    ])
      expect(isSha256(not)).toBe(false);
  });
});

describe("how much the program's account can grow through a multisig", () => {
  const fits = (accountBytes: number, buildBytes: number) =>
    growthProblem({ accountBytes, buildBytes, program: BENCH_PROGRAM_ADDRESS });

  test("10,240 bytes more pass, one more is refused, and a shorter build is fine", () => {
    const account = PROGRAM_DATA_HEADER + 644;
    expect(MOST_GROWTH_THROUGH_A_PROGRAM).toBe(10_240);
    expect(fits(account, 644)).toBeNull();
    expect(fits(account, 644 + 10_240)).toBeNull();
    expect(fits(account, 644 + 10_241)).toBe(
      `the build needs the program's account 10241 bytes longer, and through a multisig an upgrade can add 10240 at most: extend the program first, which any wallet can do and the multisig can't (solana program extend ${BENCH_PROGRAM_ADDRESS} 10240), then run this again`
    );
    // The extension it names makes the build fit: the least the loader takes, or what is missing.
    expect(fits(account + 10_240, 644 + 10_241)).toBeNull();
    expect(fits(account, 644 + 40_000)).toContain(
      `(solana program extend ${BENCH_PROGRAM_ADDRESS} 29760)`
    );
    expect(fits(account + 29_760, 644 + 40_000)).toBeNull();
    expect(fits(account, 1)).toBeNull();
    // An account someone extended: the build may be that much longer still.
    expect(fits(account + 10_240, 644 + 20_480)).toBeNull();
    expect(fits(account + 10_240, 644 + 20_481)).not.toBeNull();
  });

  test("mainnet's own sizes: the audited build's account takes the build of steps 57 and 58, and builds up to 1,180,808 bytes", () => {
    const mainnet = 1_170_613;
    expect(fits(mainnet, 1_173_816)).toBeNull();
    expect(fits(mainnet, 1_180_808)).toBeNull();
    expect(fits(mainnet, 1_180_809)).not.toBeNull();
  });
});

describe("the account the SOL comes back to", () => {
  const programData = addressOf(10);
  const where = (
    spill: Address,
    account: { owner: string; lamports: bigint } | null
  ) =>
    spillProblem({
      spill,
      account,
      program: BENCH_PROGRAM_ADDRESS,
      programData,
      buffer: BUFFER,
    });
  const wallet = { owner: SYSTEM, lamports: 1n };

  test("a wallet that holds SOL already passes, the vault among them", () => {
    expect(where(WALLET, wallet)).toBeNull();
    expect(where(VAULT, { owner: SYSTEM, lamports: 440_144_000n })).toBeNull();
  });

  test("the upgrade's own accounts, an address nobody holds, and an account that isn't a wallet", () => {
    expect(where(BUFFER, wallet)).toBe(
      "the SOL can't come back to the buffer itself: name a wallet"
    );
    for (const own of [BENCH_PROGRAM_ADDRESS, programData])
      expect(where(own, wallet)).toBe(
        "the SOL can't come back to the program's own accounts: name a wallet"
      );
    const nobody = `there is no account at ${WALLET} on this cluster: name a wallet that holds SOL already, so that a mistyped address can't take what comes back`;
    expect(where(WALLET, null)).toBe(nobody);
    expect(where(WALLET, { owner: SYSTEM, lamports: 0n })).toBe(nobody);
    expect(where(WALLET, { owner: TOKEN_PROGRAM, lamports: 2_039_280n })).toBe(
      `${WALLET} isn't a wallet (its owner is ${TOKEN_PROGRAM}): name a wallet, so that what comes back can be moved again`
    );
  });
});

describe("the SOL that comes back", () => {
  test("mainnet's upgrade to the build of steps 57 and 58, as devnet paid it on 2026-12-12", () => {
    // The buffer's rent, what mainnet's account holds, and the rent minimum
    // of 45 + 1,173,816 bytes at 2,575 lamports a byte.
    expect(
      comesBack({
        bufferLamports: 3_023_001_075n,
        programDataLamports: 5_947_364_280n,
        rentMinimumAfter: 3_023_021_675n,
      })
    ).toBe(5_947_343_680n);
    expect(solOf(5_947_343_680n)).toBe("5.947343680");
  });

  test("nothing where both hold exactly the rent minimum, and no upgrade where they hold less", () => {
    const of = (bufferLamports: bigint) =>
      comesBack({
        bufferLamports,
        programDataLamports: 1_000n,
        rentMinimumAfter: 5_000n,
      });
    expect(of(4_000n)).toBe(0n);
    expect(of(3_999n)).toBeNull();
    expect(solOf(0n)).toBe("0.000000000");
    expect(solOf(1n)).toBe("0.000000001");
    expect(solOf(12_000_000_000n)).toBe("12.000000000");
  });
});
