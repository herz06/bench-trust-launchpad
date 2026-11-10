import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createAddressWithSeed,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
} from "@solana/kit";
import {
  buildCreateCloseNonceInstructions,
  CLOSE_NONCE_SEED_PREFIX,
  closeNonceAddress,
  closeNonceAddresses,
  closeNonceSeed,
  decodeNonceAccount,
  listCloseNonces,
  MAX_CLOSE_NONCES,
  NONCE_ACCOUNT_SIZE,
  readNonceAccount,
  RECENT_BLOCKHASHES_SYSVAR_ADDRESS,
  type AccountsReader,
} from "./close-nonces";
import { createFakeChain, rentFor, type FakeChain } from "./test-token-chain";

/** A distinct, valid address from a seed byte (a stand-in that never signs). */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const hex = (bytes: ArrayLike<number>) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const SYSTEM = "11111111111111111111111111111111" as Address;
const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111" as Address;
const PAYER = addressOf(1);
const OTHER = addressOf(2);

/**
 * A nonce account's 80 bytes: version, state, authority, nonce, fee per
 * signature. The same bytes @solana-program/system 0.16.0's encoder writes.
 */
function nonceAccountData(
  authority: Address,
  nonce: Address,
  options: { version?: number; state?: number } = {}
): Uint8Array {
  const data = new Uint8Array(NONCE_ACCOUNT_SIZE);
  const view = new DataView(data.buffer);
  view.setUint32(0, options.version ?? 1, true);
  view.setUint32(4, options.state ?? 1, true);
  data.set(getAddressEncoder().encode(authority), 8);
  data.set(getAddressEncoder().encode(nonce), 40);
  view.setBigUint64(72, 5_000n, true);
  return data;
}

function writeNonceAccount(
  chain: FakeChain,
  address: Address,
  authority: Address,
  nonce: Address
) {
  chain.set({
    address,
    owner: SYSTEM,
    lamports: rentFor(NONCE_ACCOUNT_SIZE),
    executable: false,
    data: nonceAccountData(authority, nonce),
  });
}

/** Reads the pool through the fake chain, counting the requests. */
function poolReader(chain: FakeChain): AccountsReader & { requests: number } {
  const reader = {
    requests: 0,
    async getAccounts(addresses: readonly Address[]) {
      reader.requests += 1;
      return Promise.all(
        addresses.map((address) => chain.reader.getAccount(address))
      );
    },
  };
  return reader;
}

describe("the pool's addresses", () => {
  test("account i's seed is close-nonce-<i>", () => {
    expect(CLOSE_NONCE_SEED_PREFIX).toBe("close-nonce-");
    expect(closeNonceSeed(0)).toBe("close-nonce-0");
    expect(closeNonceSeed(3)).toBe("close-nonce-3");
    expect(closeNonceSeed(MAX_CLOSE_NONCES - 1)).toBe("close-nonce-31");
  });

  test("an index outside the pool is refused", () => {
    for (const index of [-1, MAX_CLOSE_NONCES, 1.5, Number.NaN])
      expect(() => closeNonceSeed(index)).toThrow(RangeError);
  });

  test("the address is createAccountWithSeed's: bench_payer, the seed, the System Program", async () => {
    // What @solana-program/system 0.16.0 and web3.js 1.x derive for a payer
    // of 32 bytes of 0x01 and the seed "close-nonce-3".
    expect(await closeNonceAddress(PAYER, 3)).toBe(
      "BECGikr1hJrqgnLSookQWCL3Npy4oGk2cktYYgTfWGVD" as Address
    );
    expect(await closeNonceAddress(PAYER, 3)).toBe(
      await createAddressWithSeed({
        baseAddress: PAYER,
        programAddress: SYSTEM,
        seed: "close-nonce-3",
      })
    );
  });

  test("every index and every payer has its own address", async () => {
    const pool = await closeNonceAddresses(PAYER);
    expect(pool).toHaveLength(MAX_CLOSE_NONCES);
    expect(new Set(pool).size).toBe(MAX_CLOSE_NONCES);
    expect(pool[3]).toBe(await closeNonceAddress(PAYER, 3));
    expect(await closeNonceAddresses(PAYER, 4)).toEqual(pool.slice(0, 4));
    const others = await closeNonceAddresses(OTHER);
    expect(others.some((address) => pool.includes(address))).toBe(false);
  });
});

describe("reading a nonce account", () => {
  test("an initialized account gives its authority and current value", () => {
    // The bytes @solana-program/system's getNonceEncoder writes for version
    // Current, state Initialized, authority 0x01.., nonce 0x09.., fee 5,000.
    const golden =
      "0100000001000000" +
      "01".repeat(32) +
      "09".repeat(32) +
      "8813000000000000";
    const data = Uint8Array.from(
      golden.match(/../g)!.map((byte) => parseInt(byte, 16))
    );
    expect(hex(nonceAccountData(PAYER, addressOf(9)))).toBe(golden);
    expect(decodeNonceAccount({ owner: SYSTEM, data })).toEqual({
      authority: PAYER,
      nonce: addressOf(9) as never,
    });
  });

  test("anything else isn't a usable nonce account", () => {
    const data = nonceAccountData(PAYER, addressOf(9));
    expect(decodeNonceAccount(null)).toBeNull();
    // Lamports someone sent to the address: a System account without data.
    expect(
      decodeNonceAccount({ owner: SYSTEM, data: new Uint8Array(0) })
    ).toBeNull();
    expect(decodeNonceAccount({ owner: OTHER, data })).toBeNull();
    expect(
      decodeNonceAccount({ owner: SYSTEM, data: data.subarray(0, 79) })
    ).toBeNull();
    expect(
      decodeNonceAccount({
        owner: SYSTEM,
        data: Uint8Array.from([...data, 0]),
      })
    ).toBeNull();
    // Allocated but not initialized.
    expect(
      decodeNonceAccount({
        owner: SYSTEM,
        data: nonceAccountData(PAYER, addressOf(9), { state: 0 }),
      })
    ).toBeNull();
    // A legacy nonce account can't carry a durable transaction.
    expect(
      decodeNonceAccount({
        owner: SYSTEM,
        data: nonceAccountData(PAYER, addressOf(9), { version: 0 }),
      })
    ).toBeNull();
  });

  test("readNonceAccount reads the chain as it is now", async () => {
    const chain = createFakeChain();
    const address = await closeNonceAddress(PAYER, 0);
    expect(await readNonceAccount(chain.reader, address)).toBeNull();
    writeNonceAccount(chain, address, PAYER, addressOf(9));
    expect((await readNonceAccount(chain.reader, address))?.nonce).toBe(
      addressOf(9) as never
    );
    writeNonceAccount(chain, address, PAYER, addressOf(10));
    expect(await readNonceAccount(chain.reader, address)).toEqual({
      authority: PAYER,
      nonce: addressOf(10) as never,
    });
  });
});

describe("the pool's usable accounts", () => {
  test("initialized accounts under bench_payer, in index order, in one read", async () => {
    const chain = createFakeChain();
    const pool = await closeNonceAddresses(PAYER);
    writeNonceAccount(chain, pool[2], PAYER, addressOf(22));
    writeNonceAccount(chain, pool[0], PAYER, addressOf(20));
    const reader = poolReader(chain);
    expect(await listCloseNonces(reader, PAYER)).toEqual([
      { address: pool[0], index: 0, nonce: addressOf(20) as never },
      { address: pool[2], index: 2, nonce: addressOf(22) as never },
    ]);
    expect(reader.requests).toBe(1);
    // Every derived address, and nothing else, was asked for.
    expect(chain.reads).toEqual(pool);
  });

  test("an account that isn't Bench's nonce account is left out", async () => {
    const chain = createFakeChain();
    const pool = await closeNonceAddresses(PAYER);
    writeNonceAccount(chain, pool[0], PAYER, addressOf(20));
    // Another authority: bench_payer couldn't advance it.
    writeNonceAccount(chain, pool[1], OTHER, addressOf(21));
    // Lamports someone sent to a future address.
    chain.set({
      address: pool[2],
      owner: SYSTEM,
      lamports: rentFor(0),
      executable: false,
      data: new Uint8Array(0),
    });
    // Not initialized.
    chain.set({
      address: pool[3],
      owner: SYSTEM,
      lamports: rentFor(NONCE_ACCOUNT_SIZE),
      executable: false,
      data: nonceAccountData(PAYER, addressOf(23), { state: 0 }),
    });
    expect(
      (await listCloseNonces(poolReader(chain), PAYER)).map(
        (nonce) => nonce.index
      )
    ).toEqual([0]);
  });

  test("another payer's pool is another pool", async () => {
    const chain = createFakeChain();
    writeNonceAccount(
      chain,
      await closeNonceAddress(PAYER, 0),
      PAYER,
      addressOf(20)
    );
    expect(await listCloseNonces(poolReader(chain), OTHER)).toEqual([]);
  });
});

describe("creating an account", () => {
  test("CreateAccountWithSeed, then InitializeNonceAccount, as the System Program's clients encode them", async () => {
    const { address, instructions } = await buildCreateCloseNonceInstructions({
      benchPayer: PAYER,
      index: 3,
      lamports: 1_056_640n,
    });
    expect(address).toBe(await closeNonceAddress(PAYER, 3));
    const [create, initialize] = instructions;

    // Byte for byte what @solana-program/system 0.16.0's
    // getCreateAccountWithSeedInstruction and web3.js 1.x's
    // SystemProgram.createAccountWithSeed encode: instruction 3, the base,
    // the seed with its length as a u64, the lamports, 80 bytes of space,
    // and the System Program as owner.
    expect(create.programAddress).toBe(SYSTEM);
    expect(hex(create.data!)).toBe(
      "03000000" +
        "01".repeat(32) +
        "0d00000000000000" +
        hex(new TextEncoder().encode("close-nonce-3")) +
        "801f100000000000" +
        "5000000000000000" +
        "00".repeat(32)
    );
    // bench_payer funds the account and is the base: the only signer.
    expect(create.accounts).toEqual([
      { address: PAYER, role: AccountRole.WRITABLE_SIGNER },
      { address, role: AccountRole.WRITABLE },
    ]);

    // getInitializeNonceAccountInstruction / SystemProgram.nonceInitialize:
    // instruction 6 and the authority.
    expect(initialize.programAddress).toBe(SYSTEM);
    expect(hex(initialize.data!)).toBe("06000000" + "01".repeat(32));
    expect(initialize.accounts).toEqual([
      { address, role: AccountRole.WRITABLE },
      {
        address: RECENT_BLOCKHASHES_SYSVAR_ADDRESS,
        role: AccountRole.READONLY,
      },
      { address: RENT_SYSVAR, role: AccountRole.READONLY },
    ]);
  });

  test("the two make one version 1 transaction that bench_payer alone signs", async () => {
    const { address, instructions } = await buildCreateCloseNonceInstructions({
      benchPayer: PAYER,
      index: 0,
      lamports: 1_056_640n,
    });
    const transaction = compileTransaction(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayer(PAYER, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: addressOf(9) as string as Blockhash,
              lastValidBlockHeight: 1_000n,
            },
            m
          ),
        (m) => appendTransactionMessageInstructions(instructions, m)
      )
    );
    expect(Object.keys(transaction.signatures)).toEqual([PAYER]);
    const compiled = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    );
    expect(compiled.version).toBe(1);
    expect(compiled.header.numSignerAccounts).toBe(1);
    // The payer and the new account are written; the program and the two
    // sysvars are only read.
    expect(compiled.header.numReadonlyNonSignerAccounts).toBe(3);
    expect([...compiled.staticAccounts].slice(0, 2)).toEqual([PAYER, address]);
    expect([...compiled.staticAccounts].slice(2).sort()).toEqual(
      [SYSTEM, RECENT_BLOCKHASHES_SYSVAR_ADDRESS, RENT_SYSVAR].sort()
    );
  });

  test("an index outside the pool is refused", async () => {
    await expect(
      buildCreateCloseNonceInstructions({
        benchPayer: PAYER,
        index: MAX_CLOSE_NONCES,
        lamports: 1n,
      })
    ).rejects.toThrow(RangeError);
  });
});
