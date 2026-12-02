/**
 * Test helpers for token creation, with no network: an in-memory chain
 * (AccountReader), the accounts of a correctly created token (so a test can
 * break one field at a time), and a SenderRpc that runs create_token on that
 * chain the way the program does, after checking the transaction's shape and
 * signatures.
 */
import {
  decompileTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  none,
  signBytes,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type Signature,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  AccountState,
  getMintEncoder,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  CREATE_TOKEN_DISCRIMINATOR,
  findGlobalPda,
  findMetadataPda,
  findSaleVaultPda,
  findTokenNumberPda,
  findTokenStatePda,
  findTokenVaultPda,
  getCreateTokenInstructionDataDecoder,
  getGlobalEncoder,
  getTokenNumberEncoder,
  getTokenStateEncoder,
  SalePhase,
  TOTAL_SUPPLY,
} from "../../generated/bench";
import type { MessageSigner } from "./bench-payer";
import type { SenderRpc } from "./bench-sender";
import {
  METADATA_ACCOUNT_SIZE,
  TOKEN_METADATA_PROGRAM_ADDRESS,
  type AccountReader,
  type ChainAccount,
} from "./token-chain";
import { tokenName, tokenSymbol } from "./token-metadata";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
export const UNITS_CONSUMED = 84_452n;

/** Rent as devnet and Surfpool charge it: (128 + bytes) × 5,080 lamports. */
export const rentFor = (space: number) => (128n + BigInt(space)) * 5_080n;

/** A test bench_payer that records each message it signs. */
export async function testPayer(): Promise<
  MessageSigner & { signed: Uint8Array[] }
> {
  const keyPair = await generateKeyPair();
  const address = await getAddressFromPublicKey(keyPair.publicKey);
  const signed: Uint8Array[] = [];
  return {
    address,
    signed,
    sign: (message) => {
      signed.push(Uint8Array.from(message));
      return signBytes(keyPair.privateKey, message);
    },
  };
}

/** A blockhash-shaped value (32 bytes in base58) from a counter. */
export function testBlockhash(n: number): string {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n + 1);
  bytes[31] = 7;
  return getAddressDecoder().decode(bytes);
}

// ---------------------------------------------------------------- the in-memory chain

export type FakeChain = {
  accounts: Map<Address, ChainAccount>;
  /** Every address read through the reader, in order. */
  reads: Address[];
  /** Every request for several accounts at once: the addresses it named. */
  requests: Address[][];
  reader: AccountReader;
  set(account: ChainAccount): void;
  /** Throws on every read while set. */
  failReads: boolean;
};

export function createFakeChain(): FakeChain {
  const accounts = new Map<Address, ChainAccount>();
  const chain: FakeChain = {
    accounts,
    reads: [],
    requests: [],
    failReads: false,
    set(account) {
      accounts.set(account.address, account);
    },
    reader: {
      async getAccount(address) {
        chain.reads.push(address);
        if (chain.failReads) throw new Error("The RPC is down");
        const account = accounts.get(address);
        return account
          ? { ...account, data: Uint8Array.from(account.data) }
          : null;
      },
      async getAccounts(addresses) {
        chain.requests.push([...addresses]);
        chain.reads.push(...addresses);
        if (chain.failReads) throw new Error("The RPC is down");
        return addresses.map((address) => {
          const account = accounts.get(address);
          return account
            ? { ...account, data: Uint8Array.from(account.data) }
            : null;
        });
      },
      async minimumBalance(space) {
        return rentFor(space);
      },
    },
  };
  return chain;
}

/** Executable program accounts, and Global naming `benchPayer`. */
export async function deployPrograms(
  chain: FakeChain,
  options: { benchPayer?: Address; admin?: Address } = {}
): Promise<void> {
  for (const program of [
    BENCH_PROGRAM_ADDRESS,
    TOKEN_METADATA_PROGRAM_ADDRESS,
    TOKEN_PROGRAM_ADDRESS,
  ]) {
    chain.set({
      address: program,
      owner: "BPFLoaderUpgradeab1e11111111111111111111111" as Address,
      lamports: 1n,
      executable: true,
      data: new Uint8Array(36),
    });
  }
  const [global, bump] = await findGlobalPda();
  chain.set({
    address: global,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(362),
    executable: false,
    data: Uint8Array.from(
      getGlobalEncoder().encode({
        admin: options.admin ?? SYSTEM_PROGRAM,
        passkeyOriginLen: 0,
        passkeyOrigin: new Uint8Array(64),
        bump,
        benchPayer: options.benchPayer ?? SYSTEM_PROGRAM,
        approvalSigner: SYSTEM_PROGRAM,
        // The launch settings (step 5): unset, as on a fresh deployment.
        launchesOpen: false,
        templateFrozen: false,
        retired: new Uint8Array(76),
        // No treasury yet: unset reads as the zero address.
        treasury: SYSTEM_PROGRAM,
        benchFeesBump: 0,
        // No payer waits to confirm: unset reads as the zero address.
        pendingBenchPayer: SYSTEM_PROGRAM,
        // No admin waits to confirm either.
        pendingAdmin: SYSTEM_PROGRAM,
        retiredSwitch: 0,
        reserved: new Uint8Array(16),
      })
    ),
  });
}

// ---------------------------------------------------------------- a token, as the program creates it

/** The metadata account's fields a test may change; the rest is what Bench's tokens have. */
export type MetadataFields = {
  key?: number;
  updateAuthority: Address;
  mint: Address;
  name: string;
  symbol: string;
  uri: string;
  sellerFeeBasisPoints?: number;
  creators?: { address: Address; verified: boolean; share: number }[];
  isMutable?: boolean;
  collection?: { verified: boolean; key: Address };
  uses?: { useMethod: number; remaining: bigint; total: bigint };
  /** Total account size (zero-padded), default METADATA_ACCOUNT_SIZE. */
  size?: number;
};

/** A metadata account as Metaplex writes it: Borsh, strings padded with zero bytes to 32, 10 and 200. */
export function encodeMetadataAccount(fields: MetadataFields): Uint8Array {
  const parts: number[] = [];
  const push = (...bytes: number[]) => parts.push(...bytes);
  const u16 = (n: number) => push(n & 0xff, (n >> 8) & 0xff);
  const u32 = (n: number) =>
    push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
  const u64 = (n: bigint) => {
    for (let i = 0n; i < 8n; i++) push(Number((n >> (8n * i)) & 0xffn));
  };
  const key = (address: Address) =>
    push(...getAddressEncoder().encode(address));
  const padded = (text: string, length: number) => {
    const bytes = new TextEncoder().encode(text);
    const out = new Uint8Array(Math.max(length, bytes.length));
    out.set(bytes);
    u32(out.length);
    push(...out);
  };
  push(fields.key ?? 4);
  key(fields.updateAuthority);
  key(fields.mint);
  padded(fields.name, 32);
  padded(fields.symbol, 10);
  padded(fields.uri, 200);
  u16(fields.sellerFeeBasisPoints ?? 0);
  if (fields.creators) {
    push(1);
    u32(fields.creators.length);
    for (const creator of fields.creators) {
      key(creator.address);
      push(creator.verified ? 1 : 0, creator.share);
    }
  } else {
    push(0);
  }
  push(0); // primary_sale_happened
  push(fields.isMutable ? 1 : 0);
  push(1, 254); // edition_nonce: Some
  push(1, 2); // token_standard: Some(Fungible)
  if (fields.collection) {
    push(1, fields.collection.verified ? 1 : 0);
    key(fields.collection.key);
  } else {
    push(0);
  }
  if (fields.uses) {
    push(1, fields.uses.useMethod);
    u64(fields.uses.remaining);
    u64(fields.uses.total);
  } else {
    push(0);
  }
  push(0, 0); // collection_details, programmable_config: None
  const out = new Uint8Array(
    Math.max(fields.size ?? METADATA_ACCOUNT_SIZE, parts.length)
  );
  out.set(parts);
  return out;
}

/** Writes every account create_token makes, exactly as the program does. */
export async function writeToken(
  chain: FakeChain,
  token: { owner: Address; mint: Address; number: number; uri: string },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<void> {
  const [state, stateBump] = await findTokenStatePda(
    { owner: token.owner },
    { programAddress }
  );
  const [record, recordBump] = await findTokenNumberPda(
    { number: token.number },
    { programAddress }
  );
  const [vault, vaultBump] = await findTokenVaultPda(
    { mint: token.mint },
    { programAddress }
  );
  const [saleVault, saleVaultBump] = await findSaleVaultPda(
    { mint: token.mint },
    { programAddress }
  );
  const [metadata] = await findMetadataPda(
    { tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ADDRESS, mint: token.mint },
    { programAddress: TOKEN_METADATA_PROGRAM_ADDRESS }
  );
  chain.set({
    address: state,
    owner: programAddress,
    lamports: rentFor(152),
    executable: false,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        owner: token.owner,
        mint: token.mint,
        number: token.number,
        phase: SalePhase.Open,
        createdAt: 1_800_000_000n,
        bump: stateBump,
        tokenVaultBump: vaultBump,
        saleVaultBump,
        presaleTotal: 0n,
        depositors: 0,
        closedAt: 0n,
        reopenedAt: 0n,
        reserved: new Uint8Array(36),
      })
    ),
  });
  chain.set({
    address: record,
    owner: programAddress,
    lamports: rentFor(41),
    executable: false,
    data: Uint8Array.from(
      getTokenNumberEncoder().encode({ mint: token.mint, bump: recordBump })
    ),
  });
  chain.set({
    address: token.mint,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: rentFor(82),
    executable: false,
    data: Uint8Array.from(
      getMintEncoder().encode({
        mintAuthority: none(),
        supply: TOTAL_SUPPLY,
        decimals: 6,
        isInitialized: true,
        freezeAuthority: none(),
      })
    ),
  });
  chain.set({
    address: vault,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: rentFor(165),
    executable: false,
    data: Uint8Array.from(
      getTokenEncoder().encode({
        mint: token.mint,
        owner: state,
        amount: TOTAL_SUPPLY,
        delegate: none(),
        state: AccountState.Initialized,
        isNative: none(),
        delegatedAmount: 0n,
        closeAuthority: none(),
      })
    ),
  });
  chain.set({
    address: metadata,
    owner: TOKEN_METADATA_PROGRAM_ADDRESS,
    lamports: rentFor(METADATA_ACCOUNT_SIZE),
    executable: false,
    data: encodeMetadataAccount({
      updateAuthority: state,
      mint: token.mint,
      name: tokenName(token.number),
      symbol: tokenSymbol(token.number),
      uri: token.uri,
    }),
  });
  const before = chain.accounts.get(saleVault)?.lamports ?? 0n;
  chain.set({
    address: saleVault,
    owner: SYSTEM_PROGRAM,
    lamports: before > rentFor(0) ? before : rentFor(0),
    executable: false,
    data: new Uint8Array(0),
  });
}

/** The addresses of a token's accounts, to break one in a test. */
export async function tokenAccounts(
  token: { owner: Address; mint: Address; number: number },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
) {
  const [state] = await findTokenStatePda(
    { owner: token.owner },
    { programAddress }
  );
  const [record] = await findTokenNumberPda(
    { number: token.number },
    { programAddress }
  );
  const [vault] = await findTokenVaultPda(
    { mint: token.mint },
    { programAddress }
  );
  const [saleVault] = await findSaleVaultPda(
    { mint: token.mint },
    { programAddress }
  );
  const [metadata] = await findMetadataPda(
    { tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ADDRESS, mint: token.mint },
    { programAddress: TOKEN_METADATA_PROGRAM_ADDRESS }
  );
  return { state, record, vault, saleVault, metadata, mint: token.mint };
}

// ---------------------------------------------------------------- a fake RPC that runs create_token

/** What a sent create_token said, decoded and checked. */
export type SentCreateToken = {
  signature: Signature;
  feePayer: Address;
  version: number;
  config: V1TransactionConfig | undefined;
  blockhash: string;
  owner: Address;
  mint: Address;
  number: number;
  uri: string;
  signers: Address[];
};

/** Decodes a create_token transaction and checks every signature over its message. */
export async function decodeCreateToken(
  wire: Base64EncodedWireTransaction
): Promise<SentCreateToken> {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  const message = decompileTransactionMessage(compiled);
  for (const [address, signature] of Object.entries(transaction.signatures)) {
    if (
      !signature ||
      !(await verifySignature(
        await getPublicKeyFromAddress(address as Address),
        signature,
        transaction.messageBytes
      ))
    ) {
      throw new Error("A signature is missing or invalid");
    }
  }
  const instructions = message.instructions as readonly Instruction[];
  if (instructions.length !== 1) throw new Error("Expected one instruction");
  const [instruction] = instructions;
  const data = instruction.data ?? new Uint8Array();
  if (
    instruction.programAddress !== BENCH_PROGRAM_ADDRESS ||
    !CREATE_TOKEN_DISCRIMINATOR.every((byte, i) => data[i] === byte)
  ) {
    throw new Error("Not a create_token instruction");
  }
  const { number, uri } = getCreateTokenInstructionDataDecoder().decode(data);
  const accounts = instruction.accounts ?? [];
  return {
    signature: getSignatureFromTransaction(transaction),
    feePayer: compiled.staticAccounts[0],
    version: compiled.version as number,
    config:
      "config" in message
        ? (message.config as V1TransactionConfig | undefined)
        : undefined,
    blockhash:
      "blockhash" in message.lifetimeConstraint
        ? message.lifetimeConstraint.blockhash
        : "",
    owner: accounts[2].address,
    mint: accounts[5].address,
    number,
    uri,
    signers: Object.keys(transaction.signatures) as Address[],
  };
}

export type FakeSenderRpcOptions = {
  /** Which send of each token's transaction (by mint, across re-signs) lands, 1-based; 0: none. Default 1. */
  landOnSend?: number;
  /** The landing transaction fails on-chain (its effect doesn't happen). */
  landWithError?: boolean;
  /** Simulations answer this error. */
  simulationError?: unknown;
  /** The first this many simulations answer BlockhashNotFound: a node behind the one that gave the blockhash. */
  unknownBlockhashSimulations?: number;
  /** Blocks a blockhash stays valid for: blockHeight() advances one per call. Default 150. */
  blockhashLifetime?: number;
  /** The landing transaction's status never shows (an RPC that lost it). */
  hideStatus?: boolean;
};

export type FakeSenderRpc = SenderRpc & {
  sends: Base64EncodedWireTransaction[];
  simulations: Base64EncodedWireTransaction[];
  /** Blockhashes handed out. */
  blockhashes: number;
  landed: SentCreateToken[];
  options: FakeSenderRpcOptions;
};

/**
 * Runs create_token on `chain`: simulation fails as the program would (the
 * wallet already has a token, the number is taken, the mint exists) and a
 * landing writes the token's accounts (`writeToken`).
 */
export function createFakeSenderRpc(
  chain: FakeChain,
  options: FakeSenderRpcOptions = {}
): FakeSenderRpc {
  let height = 1_000n;
  const statuses = new Map<Signature, { confirmed: boolean; err: unknown }>();
  const sendsByMint = new Map<Address, number>();
  const rpc: FakeSenderRpc = {
    sends: [],
    simulations: [],
    blockhashes: 0,
    landed: [],
    options,
    async latestBlockhash() {
      const blockhash = testBlockhash(rpc.blockhashes++);
      return {
        blockhash,
        lastValidBlockHeight: height + BigInt(options.blockhashLifetime ?? 150),
      };
    },
    async blockHeight() {
      height += 1n;
      return height;
    },
    async simulate(transaction) {
      rpc.simulations.push(transaction);
      if (rpc.simulations.length <= (options.unknownBlockhashSimulations ?? 0))
        return { err: "BlockhashNotFound", logs: [], unitsConsumed: 0n };
      if (options.simulationError) {
        return {
          err: options.simulationError,
          logs: ["Program log: refused"],
          unitsConsumed: 1_000n,
        };
      }
      const sent = await decodeCreateToken(transaction);
      const blocked = await wouldFail(chain, sent);
      return blocked
        ? {
            err: { InstructionError: [0, { Custom: 0 }] },
            logs: [blocked],
            unitsConsumed: 5_000n,
          }
        : {
            err: null,
            logs: ["Program log: Instruction: CreateToken"],
            unitsConsumed: UNITS_CONSUMED,
          };
    },
    async send(transaction) {
      rpc.sends.push(transaction);
      const sent = await decodeCreateToken(transaction);
      const count = (sendsByMint.get(sent.mint) ?? 0) + 1;
      sendsByMint.set(sent.mint, count);
      const landOn = options.landOnSend ?? 1;
      if (landOn === 0 || count !== landOn) return;
      if (options.landWithError || (await wouldFail(chain, sent))) {
        statuses.set(sent.signature, {
          confirmed: true,
          err: { InstructionError: [0, { Custom: 0 }] },
        });
        return;
      }
      await writeToken(chain, sent);
      rpc.landed.push(sent);
      if (!options.hideStatus)
        statuses.set(sent.signature, { confirmed: true, err: null });
    },
    async signatureStatus(signature) {
      return statuses.get(signature) ?? null;
    },
  };
  return rpc;
}

async function wouldFail(
  chain: FakeChain,
  sent: SentCreateToken
): Promise<string | null> {
  const accounts = await tokenAccounts(sent);
  if (chain.accounts.get(accounts.state)?.owner === BENCH_PROGRAM_ADDRESS)
    return "Program log: the wallet already has a token";
  if (chain.accounts.get(accounts.record)?.owner === BENCH_PROGRAM_ADDRESS)
    return "Program log: the number is taken";
  if (chain.accounts.has(accounts.mint)) return "Program log: the mint exists";
  return null;
}
