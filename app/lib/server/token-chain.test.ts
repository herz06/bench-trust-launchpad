import { SECRET_RPC_URL } from "./test-env";
import { describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  generateKeyPairSigner,
  some,
  type Address,
} from "@solana/kit";
import {
  getMintEncoder,
  getTokenEncoder,
  AccountState,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  getCreateTokenInstructionDataDecoder,
  getTokenNumberEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
  TOTAL_SUPPLY,
} from "../../generated/bench";
import { grindMint } from "./mint-grinding";
import {
  buildCreateTokenInstruction,
  checkTokenPreflight,
  createAccountReader,
  decodeMetadataAccount,
  estimateTokenCreationLamports,
  LAMPORTS_PER_SIGNATURE,
  METADATA_ACCOUNT_SIZE,
  METAPLEX_CREATE_FEE_LAMPORTS,
  readChainState,
  TOKEN_METADATA_PROGRAM_ADDRESS,
  tokenNumbersTaken,
  verifyToken,
} from "./token-chain";
import {
  createFakeChain,
  deployPrograms,
  encodeMetadataAccount,
  rentFor,
  SYSTEM_PROGRAM,
  tokenAccounts,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

const URI = `https://arweave.net/${"C".repeat(43)}`;

async function aToken(number = 31) {
  const chain = createFakeChain();
  const owner = (await generateKeyPairSigner()).address;
  const mint = (await grindMint()).address;
  const token = { owner, mint, number, uri: URI };
  await writeToken(chain, token);
  return { chain, token, accounts: await tokenAccounts(token) };
}

/** Replaces part of an account's data. */
function patch(chain: FakeChain, address: Address, data: Uint8Array) {
  const account = chain.accounts.get(address)!;
  chain.set({ ...account, data });
}

describe("where a member's token stands", () => {
  test("none: the wallet's state and the number's record are two separate reads", async () => {
    const chain = createFakeChain();
    const wallet = (await generateKeyPairSigner()).address;
    const accounts = await tokenAccounts({
      owner: wallet,
      mint: wallet,
      number: 7,
    });
    expect(await readChainState(chain.reader, { wallet, number: 7 })).toEqual({
      kind: "none",
    });
    // One address per request: never one request naming both.
    expect(chain.reads).toEqual([accounts.state, accounts.record]);
  });

  test("open: the wallet has a token state (the number isn't read)", async () => {
    const { chain, token, accounts } = await aToken();
    chain.reads.length = 0;
    expect(
      await readChainState(chain.reader, {
        wallet: token.owner,
        number: token.number,
      })
    ).toEqual({ kind: "open" });
    expect(chain.reads).toEqual([accounts.state]);
  });

  test("number-taken: another wallet has this number", async () => {
    const { chain, token } = await aToken(31);
    const other = (await generateKeyPairSigner()).address;
    expect(
      await readChainState(chain.reader, { wallet: other, number: 31 })
    ).toEqual({
      kind: "number-taken",
    });
    expect(
      await readChainState(chain.reader, { wallet: other, number: 32 })
    ).toEqual({
      kind: "none",
    });
    void token;
  });

  test("lamports sent to the future addresses don't count as a token", async () => {
    const chain = createFakeChain();
    const wallet = (await generateKeyPairSigner()).address;
    const accounts = await tokenAccounts({
      owner: wallet,
      mint: wallet,
      number: 9,
    });
    for (const address of [accounts.state, accounts.record]) {
      chain.set({
        address,
        owner: SYSTEM_PROGRAM,
        lamports: 1_000_000n,
        executable: false,
        data: new Uint8Array(0),
      });
    }
    expect(await readChainState(chain.reader, { wallet, number: 9 })).toEqual({
      kind: "none",
    });
  });
});

describe("which token numbers are taken (prepare-files)", () => {
  test("a number's record decides: a token there, nothing or a plain account is free", async () => {
    const chain = createFakeChain();
    for (const number of [3, 150]) {
      const owner = (await generateKeyPairSigner()).address;
      await writeToken(chain, {
        owner,
        mint: (await generateKeyPairSigner()).address,
        number,
        uri: `https://arweave.net/${"a".repeat(43)}`,
      });
    }
    // Lamports someone sent to a free number's future record don't make it taken.
    const free = await tokenAccounts({
      owner: (await generateKeyPairSigner()).address,
      mint: (await generateKeyPairSigner()).address,
      number: 7,
    });
    chain.set({
      address: free.record,
      owner: SYSTEM_PROGRAM,
      lamports: 1_000_000n,
      executable: false,
      data: new Uint8Array(0),
    });
    chain.reads.length = 0;
    const numbers = Array.from({ length: 201 }, (_, i) => i + 1);
    expect(await tokenNumbersTaken(chain.reader, numbers)).toEqual(
      new Set([3, 150])
    );
    // Number records only, never a wallet's token state: 100 to a request.
    expect(chain.requests.map((request) => request.length)).toEqual([
      100, 100, 1,
    ]);
    const records = await Promise.all(
      [1, 150, 201].map(
        async (number) =>
          (
            await tokenAccounts({
              owner: (await generateKeyPairSigner()).address,
              mint: (await generateKeyPairSigner()).address,
              number,
            })
          ).record
      )
    );
    expect(chain.requests[0][0]).toBe(records[0]);
    expect(chain.requests[1][49]).toBe(records[1]);
    expect(chain.requests[2][0]).toBe(records[2]);
  });

  test("no numbers, no request", async () => {
    const chain = createFakeChain();
    expect(await tokenNumbersTaken(chain.reader, [])).toEqual(new Set());
    expect(chain.requests).toEqual([]);
  });
});

describe("the read-back", () => {
  test("a token as the program creates it reads back, with its mint", async () => {
    const { chain, token } = await aToken();
    expect(
      await verifyToken(chain.reader, {
        wallet: token.owner,
        number: token.number,
      })
    ).toEqual({ ok: true, mint: token.mint });
    expect(
      await verifyToken(chain.reader, {
        wallet: token.owner,
        number: token.number,
        uri: URI,
      })
    ).toEqual({ ok: true, mint: token.mint });
  });

  test("one failing case per item, each naming no address", async () => {
    type Case = [
      string,
      (t: Awaited<ReturnType<typeof aToken>>) => Promise<void> | void,
      string,
    ];
    const other = (await generateKeyPairSigner()).address;
    const cases: Case[] = [
      [
        "token-state",
        ({ chain, accounts }) => {
          chain.accounts.delete(accounts.state);
        },
        "no token state",
      ],
      [
        "token-state",
        ({ chain, accounts }) => {
          const data = chain.accounts.get(accounts.state)!.data;
          const state = getTokenStateDecoder().decode(data);
          patch(
            chain,
            accounts.state,
            Uint8Array.from(
              getTokenStateEncoder().encode({ ...state, number: 32 })
            )
          );
        },
        "another number",
      ],
      [
        "token-number",
        ({ chain, accounts }) => {
          patch(
            chain,
            accounts.record,
            Uint8Array.from(
              getTokenNumberEncoder().encode({ mint: other, bump: 255 })
            )
          );
        },
        "another mint",
      ],
      [
        "mint",
        ({ chain, accounts }) => {
          patch(
            chain,
            accounts.mint,
            Uint8Array.from(
              getMintEncoder().encode({
                mintAuthority: some(other),
                supply: TOTAL_SUPPLY,
                decimals: 6,
                isInitialized: true,
                freezeAuthority: { __option: "None" },
              })
            )
          );
        },
        "mint authority",
      ],
      [
        "mint",
        ({ chain, accounts }) => {
          patch(
            chain,
            accounts.mint,
            Uint8Array.from(
              getMintEncoder().encode({
                mintAuthority: { __option: "None" },
                supply: TOTAL_SUPPLY,
                decimals: 9,
                isInitialized: true,
                freezeAuthority: { __option: "None" },
              })
            )
          );
        },
        "decimals",
      ],
      [
        "token-vault",
        ({ chain, accounts }) => {
          patch(
            chain,
            accounts.vault,
            Uint8Array.from(
              getTokenEncoder().encode({
                mint: accounts.mint,
                owner: accounts.state,
                amount: TOTAL_SUPPLY - 1n,
                delegate: { __option: "None" },
                state: AccountState.Initialized,
                isNative: { __option: "None" },
                delegatedAmount: 0n,
                closeAuthority: { __option: "None" },
              })
            )
          );
        },
        "full supply",
      ],
      [
        "metadata",
        ({ chain, accounts, token }) => {
          patch(
            chain,
            accounts.metadata,
            encodeMetadataAccount({
              updateAuthority: accounts.state,
              mint: token.mint,
              name: "TT 31",
              symbol: "TT31",
              uri: URI,
              isMutable: true,
            })
          );
        },
        "can be changed",
      ],
      [
        "metadata",
        ({ chain, accounts, token }) => {
          patch(
            chain,
            accounts.metadata,
            encodeMetadataAccount({
              updateAuthority: other,
              mint: token.mint,
              name: "TT 31",
              symbol: "TT31",
              uri: URI,
            })
          );
        },
        "update authority",
      ],
      [
        "metadata",
        ({ chain, accounts, token }) => {
          patch(
            chain,
            accounts.metadata,
            encodeMetadataAccount({
              updateAuthority: accounts.state,
              mint: token.mint,
              name: "TT 32",
              symbol: "TT31",
              uri: URI,
            })
          );
        },
        "another name",
      ],
      [
        "metadata",
        ({ chain, accounts, token }) => {
          patch(
            chain,
            accounts.metadata,
            encodeMetadataAccount({
              updateAuthority: accounts.state,
              mint: token.mint,
              name: "TT 31",
              symbol: "TT31",
              uri: "https://bench.markets/tokens/31.json",
            })
          );
        },
        "permanent Arweave URI",
      ],
      [
        "metadata",
        ({ chain, accounts, token }) => {
          patch(
            chain,
            accounts.metadata,
            encodeMetadataAccount({
              updateAuthority: accounts.state,
              mint: token.mint,
              name: "TT 31",
              symbol: "TT31",
              uri: URI,
              creators: [{ address: other, verified: false, share: 100 }],
            })
          );
        },
        "royalties, creators",
      ],
      [
        "metadata",
        ({ chain, accounts }) => {
          patch(chain, accounts.metadata, new Uint8Array(20).fill(4));
        },
        "can't be read",
      ],
      [
        "sale-vault",
        ({ chain, accounts }) => {
          const vault = chain.accounts.get(accounts.saleVault)!;
          chain.set({ ...vault, lamports: rentFor(0) - 1n });
        },
        "rent-exempt",
      ],
      [
        "sale-vault",
        ({ chain, accounts }) => {
          const vault = chain.accounts.get(accounts.saleVault)!;
          chain.set({ ...vault, data: new Uint8Array(8) });
        },
        "without data",
      ],
    ];
    for (const [item, breakIt, reason] of cases) {
      const t = await aToken();
      await breakIt(t);
      const result = await verifyToken(t.chain.reader, {
        wallet: t.token.owner,
        number: t.token.number,
      });
      expect({ item, result }).toMatchObject({
        item,
        result: { ok: false, item },
      });
      if (!result.ok) {
        expect(result.reason).toContain(reason);
        for (const address of [t.token.owner, t.token.mint, other])
          expect(result.reason).not.toContain(address);
      }
    }
  });

  test("a launched token reads back: its supply is in the pool, not in the vault", async () => {
    const { chain, token, accounts } = await aToken();
    const setPhase = (phase: SalePhase) => {
      const state = chain.accounts.get(accounts.state)!;
      patch(
        chain,
        accounts.state,
        Uint8Array.from(
          getTokenStateEncoder().encode({
            ...getTokenStateDecoder().decode(state.data),
            phase,
          })
        )
      );
    };
    const setVault = (amount: bigint) =>
      patch(
        chain,
        accounts.vault,
        Uint8Array.from(
          getTokenEncoder().encode({
            mint: accounts.mint,
            owner: accounts.state,
            amount,
            delegate: { __option: "None" },
            state: AccountState.Initialized,
            isNative: { __option: "None" },
            delegatedAmount: 0n,
            closeAuthority: { __option: "None" },
          })
        )
      );
    const readBack = () =>
      verifyToken(chain.reader, { wallet: token.owner, number: token.number });

    // As a launch leaves it: the state live, the vault empty.
    setPhase(SalePhase.Live);
    setVault(0n);
    expect(await readBack()).toEqual({ ok: true, mint: token.mint });
    // What a pull's price drop didn't sell is back in the vault.
    setVault(TOTAL_SUPPLY / 3n);
    expect(await readBack()).toEqual({ ok: true, mint: token.mint });
    // More than the supply can't be there.
    setVault(TOTAL_SUPPLY + 1n);
    expect(await readBack()).toMatchObject({ ok: false, item: "token-vault" });

    // A sale that is closed but not launched still holds the full supply.
    setPhase(SalePhase.Closed);
    setVault(0n);
    expect(await readBack()).toMatchObject({ ok: false, item: "token-vault" });
    setVault(TOTAL_SUPPLY);
    expect(await readBack()).toEqual({ ok: true, mint: token.mint });
  });

  test("a known URI must match exactly", async () => {
    const { chain, token } = await aToken();
    const result = await verifyToken(chain.reader, {
      wallet: token.owner,
      number: token.number,
      uri: `https://arweave.net/${"D".repeat(43)}`,
    });
    expect(result).toMatchObject({ ok: false, item: "metadata" });
  });

  test("the wrong member's number doesn't read back", async () => {
    const { chain, token } = await aToken(31);
    expect(
      await verifyToken(chain.reader, { wallet: token.owner, number: 32 })
    ).toMatchObject({ ok: false, item: "token-state" });
  });
});

describe("Metaplex metadata accounts", () => {
  test("decodes every field and strips the zero padding", async () => {
    const authority = (await generateKeyPairSigner()).address;
    const mint = (await generateKeyPairSigner()).address;
    const data = encodeMetadataAccount({
      updateAuthority: authority,
      mint,
      name: "TT 31",
      symbol: "TT31",
      uri: URI,
    });
    expect(data.length).toBe(METADATA_ACCOUNT_SIZE);
    expect(decodeMetadataAccount(data)).toEqual({
      key: 4,
      updateAuthority: authority,
      mint,
      name: "TT 31",
      symbol: "TT31",
      uri: URI,
      sellerFeeBasisPoints: 0,
      creators: null,
      primarySaleHappened: false,
      isMutable: false,
      editionNonce: 254,
      tokenStandard: 2,
      collection: null,
      uses: null,
    });
  });

  test("creators, collection and uses; an account that ends early reads them as absent", async () => {
    const someone = (await generateKeyPairSigner()).address;
    const full = decodeMetadataAccount(
      encodeMetadataAccount({
        updateAuthority: someone,
        mint: someone,
        name: "x",
        symbol: "y",
        uri: "z",
        sellerFeeBasisPoints: 500,
        creators: [{ address: someone, verified: true, share: 100 }],
        isMutable: true,
        collection: { verified: false, key: someone },
        uses: { useMethod: 1, remaining: 2n, total: 3n },
      })
    );
    expect(full.sellerFeeBasisPoints).toBe(500);
    expect(full.creators).toEqual([
      { address: someone, verified: true, share: 100 },
    ]);
    expect(full.collection).toEqual({ verified: false, key: someone });
    expect(full.uses).toEqual({ useMethod: 1, remaining: 2n, total: 3n });
    expect(full.isMutable).toBe(true);

    // Up to is_mutable only, as older accounts end.
    const data = encodeMetadataAccount({
      updateAuthority: someone,
      mint: someone,
      name: "TT 1",
      symbol: "TT1",
      uri: URI,
      size: 0,
    });
    const short = data.subarray(0, 1 + 32 + 32 + 36 + 14 + 204 + 2 + 1 + 1 + 1);
    expect(decodeMetadataAccount(short)).toMatchObject({
      name: "TT 1",
      isMutable: false,
      editionNonce: null,
      tokenStandard: null,
      collection: null,
      uses: null,
    });
  });

  test("bytes that aren't a metadata account are refused", () => {
    expect(() => decodeMetadataAccount(new Uint8Array(0))).toThrow();
    expect(() => decodeMetadataAccount(new Uint8Array(100))).toThrow(
      "Not a metadata account"
    );
    const truncated = new Uint8Array(70);
    truncated[0] = 4;
    expect(() => decodeMetadataAccount(truncated)).toThrow("too short");
  });
});

describe("the create_token instruction", () => {
  test("Bench's program, the accounts in order, the number and URI", async () => {
    const benchPayer = (await generateKeyPairSigner()).address;
    const owner = (await generateKeyPairSigner()).address;
    const mint = await grindMint();
    const instruction = await buildCreateTokenInstruction({
      benchPayer,
      owner,
      mint,
      number: 31,
      uri: URI,
    });
    const accounts = await tokenAccounts({
      owner,
      mint: mint.address,
      number: 31,
    });
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const metas = instruction.accounts!;
    expect(metas.map((meta): string => meta.address)).toEqual([
      benchPayer,
      metas[1].address, // global
      owner,
      accounts.state,
      accounts.record,
      mint.address,
      accounts.vault,
      accounts.saleVault,
      accounts.metadata,
      TOKEN_METADATA_PROGRAM_ADDRESS,
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "11111111111111111111111111111111",
      "SysvarRent111111111111111111111111111111111",
    ]);
    expect(metas[0].role).toBe(AccountRole.WRITABLE_SIGNER);
    expect(metas[2].role).toBe(AccountRole.READONLY); // the owner doesn't sign
    expect(metas[5].role).toBe(AccountRole.WRITABLE_SIGNER);
    expect(
      getCreateTokenInstructionDataDecoder().decode(instruction.data!)
    ).toMatchObject({
      number: 31,
      uri: URI,
    });
  });
});

describe("the job's chain checks", () => {
  test("preflight: the programs, Global and its bench_payer", async () => {
    const payer = (await generateKeyPairSigner()).address;
    const chain = createFakeChain();
    expect(
      await checkTokenPreflight(chain.reader, { benchPayer: payer })
    ).toEqual({
      ok: false,
      problem: "Bench's program isn't deployed",
    });
    await deployPrograms(chain);
    expect(
      await checkTokenPreflight(chain.reader, { benchPayer: payer })
    ).toMatchObject({
      ok: false,
      problem: expect.stringContaining("no bench_payer"),
    });
    await deployPrograms(chain, {
      benchPayer: (await generateKeyPairSigner()).address,
    });
    expect(
      await checkTokenPreflight(chain.reader, { benchPayer: payer })
    ).toMatchObject({
      ok: false,
      problem: "The global settings name another bench_payer",
    });
    await deployPrograms(chain, { benchPayer: payer });
    expect(
      await checkTokenPreflight(chain.reader, { benchPayer: payer })
    ).toEqual({
      ok: true,
    });
    chain.accounts.delete(TOKEN_METADATA_PROGRAM_ADDRESS);
    expect(
      await checkTokenPreflight(chain.reader, { benchPayer: payer })
    ).toEqual({
      ok: false,
      problem: "Metaplex Token Metadata isn't deployed",
    });
  });

  test("one creation's cost: every new account's rent, Metaplex's fee and two signatures", async () => {
    const chain = createFakeChain();
    const rent = [152, 41, 82, 165, 0, METADATA_ACCOUNT_SIZE].reduce(
      (sum, size) => sum + rentFor(size),
      0n
    );
    expect(await estimateTokenCreationLamports(chain.reader)).toBe(
      rent + METAPLEX_CREATE_FEE_LAMPORTS + 2n * LAMPORTS_PER_SIGNATURE
    );
    // At 5,080 lamports per byte: 0.0192 SOL, what bench_payer spent on a
    // surfnet (2026-11-09), to the lamport.
    expect(await estimateTokenCreationLamports(chain.reader)).toBe(19_230_200n);
  });
});

describe("the account reader's time limit", () => {
  test("with one, a read the node never answers fails at that time, whatever is read, and names no URL", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      if (String(input) !== SECRET_RPC_URL)
        throw new Error("A request left for somewhere else");
      signals.push(init?.signal);
      // Never answers, and gives up when the request is aborted.
      return new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError"))
        )
      );
    }) as typeof fetch);
    try {
      const reader = createAccountReader(SECRET_RPC_URL, { timeoutMs: 40 });
      const { address } = await generateKeyPairSigner();
      for (const read of [
        () => reader.getAccount(address),
        () => reader.getAccounts([address]),
        () => reader.minimumBalance(165),
      ]) {
        const started = Date.now();
        const error = await read().then(
          () => null,
          (caught: unknown) => caught
        );
        expect(error).toBeInstanceOf(Error);
        expect(Date.now() - started).toBeLessThan(1_000);
        expect((error as Error).message).not.toContain("api-key");
      }
      expect(signals).toHaveLength(3);
      for (const signal of signals) expect(signal?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
