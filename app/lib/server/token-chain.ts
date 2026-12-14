import "server-only";
import {
  address,
  createNoopSigner,
  createSolanaRpc,
  getAddressDecoder,
  getBase64Encoder,
  isSome,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AccountState,
  getMintDecoder,
  getMintSize,
  getTokenDecoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findMetadataPda,
  findSaleVaultPda,
  findTokenNumberPda,
  findTokenStatePda,
  findTokenVaultPda,
  getCreateTokenInstructionAsync,
  getGlobalDecoder,
  getGlobalSize,
  getTokenNumberDecoder,
  getTokenNumberSize,
  getTokenStateDecoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  SalePhase,
  TOKEN_DECIMALS,
  TOKEN_NUMBER_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
  TOTAL_SUPPLY,
} from "../../generated/bench";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "../chain/loaded-data";
import { sortsBeforeWsol } from "./mint-grinding";
import {
  isPermanentMetadataUri,
  tokenName,
  tokenSymbol,
} from "./token-metadata";

/**
 * A token on the chain: what the opener, the read-back and the go-live job
 * read (docs/connections-and-approvals.md §4; docs/creator-withdrawal-model.md,
 * Token creation), and the create_token instruction.
 *
 * Results and reasons never name an address: callers report them next to a
 * member id.
 */

export type ChainAccount = {
  address: Address;
  owner: Address;
  lamports: bigint;
  executable: boolean;
  data: Uint8Array;
};

/** The accounts the opener, verifier and job read; tests replace it. */
export type AccountReader = {
  /** null if the account doesn't exist. At "confirmed". */
  getAccount(address: Address): Promise<ChainAccount | null>;
  /**
   * Several accounts as they were at one moment: one request, so none is
   * from a later slot than another. For numbers that are worked out from
   * more than one account (fee-chain.ts). In `addresses`' order, null where
   * no account exists. At "confirmed".
   */
  getAccounts(addresses: readonly Address[]): Promise<(ChainAccount | null)[]>;
  /** The rent-exempt minimum for `space` bytes, on this cluster. */
  minimumBalance(space: number): Promise<bigint>;
};

/**
 * AccountReader for SOLANA_RPC_URL (may carry an API key: never put its
 * errors in a log or a result). With `timeoutMs`, a read the node hasn't
 * answered by then is aborted and fails: for a relay that holds a member's
 * request (and its one-at-a-time guard) while it reads, so a node that hangs
 * can't hold it for minutes.
 */
export function createAccountReader(
  rpcUrl: string,
  options: { timeoutMs?: number } = {}
): AccountReader {
  const rpc = createSolanaRpc(rpcUrl);
  const limit = () =>
    options.timeoutMs === undefined
      ? {}
      : { abortSignal: AbortSignal.timeout(options.timeoutMs) };
  const base64 = getBase64Encoder();
  // Rent doesn't change within a run.
  const minimums = new Map<number, Promise<bigint>>();
  return {
    async getAccount(account) {
      const { value } = await rpc
        .getAccountInfo(account, {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send(limit());
      if (!value) return null;
      return {
        address: account,
        owner: value.owner,
        lamports: value.lamports,
        executable: value.executable,
        data: new Uint8Array(base64.encode(value.data[0])),
      };
    },
    async getAccounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await rpc
        .getMultipleAccounts([...addresses], {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send(limit());
      return value.map((account, index) =>
        account
          ? {
              address: addresses[index],
              owner: account.owner,
              lamports: account.lamports,
              executable: account.executable,
              data: new Uint8Array(base64.encode(account.data[0])),
            }
          : null
      );
    },
    minimumBalance(space) {
      let minimum = minimums.get(space);
      if (!minimum) {
        minimum = rpc
          .getMinimumBalanceForRentExemption(BigInt(space), {
            commitment: "confirmed",
          })
          .send(limit())
          .then((lamports) => BigInt(lamports));
        minimum.catch(() => minimums.delete(space));
        minimums.set(space, minimum);
      }
      return minimum;
    },
  };
}

/** Metaplex Token Metadata (the same address on every cluster). */
export const TOKEN_METADATA_PROGRAM_ADDRESS = address(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);
const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
/** Pubkey::default(), as an unset key reads (the same 32 zero bytes as the System Program's address). */
const UNSET_ADDRESS = SYSTEM_PROGRAM_ADDRESS;

/**
 * create_token's v1 budget. Measured 2026-11-09 on a surfnet (Surfpool 1.7.0,
 * offline) with Bench's program and Metaplex's mainnet build
 * (tests/fixtures/mpl_token_metadata.so):
 * - compute: 80,138 CU landed; 85,661 and 95,160 in simulations for other
 *   owners and mints (the PDA bumps' searches vary). LiteSVM: 84,452.
 * - loaded account data: 1,278,130 bytes (Kit's estimator), mostly the two
 *   programs' data: Bench's 382,589 and Metaplex's 794,036 bytes.
 * So the compute limit keeps twice the room, and the loaded data's fits both
 * programs at the largest anybody can make their accounts
 * (../chain/loaded-data.ts): on v1 a limit set high costs nothing (no
 * priority fee is set), one set too low fails the transaction.
 */
export const CREATE_TOKEN_COMPUTE_UNIT_LIMIT = 200_000;
export const CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =
  SEVERAL_PROGRAMS_LOADED_DATA_LIMIT;

/** Metaplex's protocol fee for CreateMetadataAccountV3: 0.01 SOL. */
export const METAPLEX_CREATE_FEE_LAMPORTS = 10_000_000n;
/** The base fee per signature; create_token has two (bench_payer, the mint). */
export const LAMPORTS_PER_SIGNATURE = 5_000n;
/**
 * A token's metadata account as Metaplex creates it (name, symbol and URI
 * padded to their maximum lengths): 607 bytes with the mainnet build on a
 * surfnet (2026-11-09), as the spike measured with devnet's.
 */
export const METADATA_ACCOUNT_SIZE = 607;

/** The program owns it, it has the account's size, and its discriminator. */
function isProgramAccount(
  account: ChainAccount | null,
  programAddress: Address,
  size: number,
  discriminator: ReadonlyUint8Array
): account is ChainAccount {
  return (
    account !== null &&
    account.owner === programAddress &&
    account.data.length === size &&
    discriminator.every((byte, i) => account.data[i] === byte)
  );
}

/**
 * Where a member's token stands. The wallet's token state and the number's
 * record are read in separate requests, never one request naming both.
 */
export type ChainState =
  | { kind: "none" } // no token state for the wallet; the number is free
  | { kind: "open" } // the wallet's token state exists (then verifyToken)
  | { kind: "number-taken" }; // no token state for the wallet, but the number's record exists

/**
 * Reads where a member's token stands. A token state or number record is one
 * the program owns with its discriminator: lamports someone sent to a future
 * address (a system account) don't count, as they don't stop creation.
 */
export async function readChainState(
  reader: AccountReader,
  owner: { wallet: Address; number: number },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<ChainState> {
  const [state] = await findTokenStatePda(
    { owner: owner.wallet },
    { programAddress }
  );
  if (
    isProgramAccount(
      await reader.getAccount(state),
      programAddress,
      getTokenStateSize(),
      TOKEN_STATE_DISCRIMINATOR
    )
  ) {
    return { kind: "open" };
  }
  const [record] = await findTokenNumberPda(
    { number: owner.number },
    { programAddress }
  );
  return isProgramAccount(
    await reader.getAccount(record),
    programAddress,
    getTokenNumberSize(),
    TOKEN_NUMBER_DISCRIMINATOR
  )
    ? { kind: "number-taken" }
    : { kind: "none" };
}

/** Token number records a request reads at the most (getMultipleAccounts' limit). */
const ACCOUNTS_PER_REQUEST = 100;

/**
 * Which of `numbers` have their token: the number's record exists. Number
 * records only, 100 to a request, never a wallet (the go-live job's
 * `--prepare-files`, open-tokens-job.ts).
 */
export async function tokenNumbersTaken(
  reader: AccountReader,
  numbers: readonly number[],
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Set<number>> {
  const taken = new Set<number>();
  for (let start = 0; start < numbers.length; start += ACCOUNTS_PER_REQUEST) {
    const chunk = numbers.slice(start, start + ACCOUNTS_PER_REQUEST);
    const records = await Promise.all(
      chunk.map(
        async (number) =>
          (await findTokenNumberPda({ number }, { programAddress }))[0]
      )
    );
    const accounts = await reader.getAccounts(records);
    chunk.forEach((number, i) => {
      if (
        isProgramAccount(
          accounts[i] ?? null,
          programAddress,
          getTokenNumberSize(),
          TOKEN_NUMBER_DISCRIMINATOR
        )
      )
        taken.add(number);
    });
  }
  return taken;
}

/** The create_token instruction (generated client); `mint` signs. */
export async function buildCreateTokenInstruction(
  input: {
    benchPayer: Address;
    owner: Address;
    mint: KeyPairSigner;
    number: number;
    uri: string;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  return await getCreateTokenInstructionAsync(
    {
      // The sender signs for bench_payer; the no-op signer only marks the role.
      benchPayer: createNoopSigner(input.benchPayer),
      owner: input.owner,
      mint: input.mint,
      number: input.number,
      uri: input.uri,
    },
    { programAddress }
  );
}

// ---------------------------------------------------------------- Metaplex metadata

/** Metaplex's `Key::MetadataV1`, the first byte of every metadata account. */
const METADATA_V1_KEY = 4;

/** A Metaplex metadata account, as far as Bench reads it. Strings without their zero padding. */
export type MetadataAccount = {
  key: number;
  updateAuthority: Address;
  mint: Address;
  name: string;
  symbol: string;
  uri: string;
  sellerFeeBasisPoints: number;
  creators: { address: Address; verified: boolean; share: number }[] | null;
  primarySaleHappened: boolean;
  isMutable: boolean;
  editionNonce: number | null;
  tokenStandard: number | null;
  collection: { verified: boolean; key: Address } | null;
  uses: { useMethod: number; remaining: bigint; total: bigint } | null;
};

/**
 * Decodes a metadata account (Borsh, Token Metadata's `Metadata`): key,
 * update authority, mint, name, symbol, URI (each padded with zero bytes,
 * stripped here), royalties, creators, primary sale, mutability, then the
 * optional edition nonce, token standard, collection and uses. Fields past
 * the account's end read as absent, as in older accounts. Throws on bytes
 * that aren't such an account.
 */
export function decodeMetadataAccount(data: Uint8Array): MetadataAccount {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const addressDecoder = getAddressDecoder();
  let offset = 0;
  const need = (bytes: number) => {
    if (offset + bytes > data.length)
      throw new Error("The metadata account is too short");
  };
  const u8 = () => {
    need(1);
    return data[offset++];
  };
  const bool = () => {
    const value = u8();
    if (value > 1) throw new Error("The metadata account has a bad boolean");
    return value === 1;
  };
  const u16 = () => {
    need(2);
    const value = view.getUint16(offset, true);
    offset += 2;
    return value;
  };
  const u32 = () => {
    need(4);
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  const u64 = () => {
    need(8);
    const value = view.getBigUint64(offset, true);
    offset += 8;
    return value;
  };
  const pubkey = () => {
    need(32);
    const value = addressDecoder.decode(data.subarray(offset, offset + 32));
    offset += 32;
    return value;
  };
  const string = () => {
    const length = u32();
    need(length);
    const bytes = data.subarray(offset, offset + length);
    offset += length;
    return new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .replace(/\0+$/, "");
  };
  /** An Option's tag; past the end of the account, absent. */
  const option = () => {
    if (offset >= data.length) return false;
    return bool();
  };

  const key = u8();
  if (key !== METADATA_V1_KEY) throw new Error("Not a metadata account");
  const updateAuthority = pubkey();
  const mint = pubkey();
  const name = string();
  const symbol = string();
  const uri = string();
  const sellerFeeBasisPoints = u16();
  let creators: MetadataAccount["creators"] = null;
  if (bool()) {
    const count = u32();
    if (count > 5)
      throw new Error("The metadata account has too many creators");
    creators = [];
    for (let i = 0; i < count; i++) {
      creators.push({ address: pubkey(), verified: bool(), share: u8() });
    }
  }
  const primarySaleHappened = bool();
  const isMutable = bool();
  const editionNonce = option() ? u8() : null;
  const tokenStandard = option() ? u8() : null;
  const collection = option() ? { verified: bool(), key: pubkey() } : null;
  const uses = option()
    ? { useMethod: u8(), remaining: u64(), total: u64() }
    : null;
  return {
    key,
    updateAuthority,
    mint,
    name,
    symbol,
    uri,
    sellerFeeBasisPoints,
    creators,
    primarySaleHappened,
    isMutable,
    editionNonce,
    tokenStandard,
    collection,
    uses,
  };
}

// ---------------------------------------------------------------- the read-back

export type TokenCheckItem =
  | "token-state"
  | "token-number"
  | "mint"
  | "token-vault"
  | "metadata"
  | "sale-vault";
export type VerifyResult =
  | { ok: true; mint: Address }
  | { ok: false; item: TokenCheckItem; reason: string }; // reason names no address

/**
 * The read-back (docs §4.4; plan §2.6), exported for steps 4 and 8: token
 * state (owner, number, mint), number record → that mint, mint (supply,
 * decimals, no authorities), vault (amount, mint, owner), metadata (name,
 * symbol, URI, immutable, update authority), sale vault (system-owned, no
 * data, rent-exempt). `uri` when known (right after creation) must match;
 * otherwise the URI must have the permanent form.
 *
 * Until its launch the vault holds the full supply. The launch moves the
 * supply into the pool, so a live token's vault holds whatever isn't there
 * or with holders: nothing, or what a pull's price drop didn't sell.
 */
export async function verifyToken(
  reader: AccountReader,
  expected: { wallet: Address; number: number; uri?: string },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<VerifyResult> {
  const fail = (item: TokenCheckItem, reason: string): VerifyResult => ({
    ok: false,
    item,
    reason,
  });

  // The token state: one per wallet, at the wallet's PDA.
  const [statePda, stateBump] = await findTokenStatePda(
    { owner: expected.wallet },
    { programAddress }
  );
  const stateAccount = await reader.getAccount(statePda);
  if (
    !isProgramAccount(
      stateAccount,
      programAddress,
      getTokenStateSize(),
      TOKEN_STATE_DISCRIMINATOR
    )
  ) {
    return fail("token-state", "The wallet has no token state");
  }
  const state = getTokenStateDecoder().decode(stateAccount.data);
  if (state.owner !== expected.wallet)
    return fail("token-state", "The token state names another owner");
  if (state.number !== expected.number)
    return fail("token-state", "The token state has another number");
  if (state.bump !== stateBump)
    return fail("token-state", "The token state's bump is wrong");
  const mint = state.mint;

  // The number's record points to that mint.
  const [recordPda, recordBump] = await findTokenNumberPda(
    { number: expected.number },
    { programAddress }
  );
  const recordAccount = await reader.getAccount(recordPda);
  if (
    !isProgramAccount(
      recordAccount,
      programAddress,
      getTokenNumberSize(),
      TOKEN_NUMBER_DISCRIMINATOR
    )
  ) {
    return fail("token-number", "The number has no record");
  }
  const record = getTokenNumberDecoder().decode(recordAccount.data);
  if (record.mint !== mint)
    return fail("token-number", "The number's record names another mint");
  if (record.bump !== recordBump)
    return fail("token-number", "The number record's bump is wrong");

  // The mint: classic SPL Token, 6 decimals, the full supply, no authorities.
  const mintAccount = await reader.getAccount(mint);
  if (
    !mintAccount ||
    mintAccount.owner !== TOKEN_PROGRAM_ADDRESS ||
    mintAccount.data.length !== getMintSize()
  ) {
    return fail("mint", "The mint isn't an SPL Token mint");
  }
  const mintData = getMintDecoder().decode(mintAccount.data);
  if (!mintData.isInitialized)
    return fail("mint", "The mint isn't initialized");
  if (mintData.decimals !== TOKEN_DECIMALS)
    return fail("mint", "The mint has other decimals");
  if (mintData.supply !== TOTAL_SUPPLY)
    return fail("mint", "The mint has another supply");
  if (isSome(mintData.mintAuthority))
    return fail("mint", "The mint still has a mint authority");
  if (isSome(mintData.freezeAuthority))
    return fail("mint", "The mint has a freeze authority");
  if (!sortsBeforeWsol(mint))
    return fail("mint", "The mint doesn't sort before wrapped SOL");

  // The vault holds the full supply, for the token state.
  const [vaultPda, vaultBump] = await findTokenVaultPda(
    { mint },
    { programAddress }
  );
  const vaultAccount = await reader.getAccount(vaultPda);
  if (
    !vaultAccount ||
    vaultAccount.owner !== TOKEN_PROGRAM_ADDRESS ||
    vaultAccount.data.length !== getTokenSize()
  ) {
    return fail("token-vault", "The vault isn't an SPL Token account");
  }
  const vault = getTokenDecoder().decode(vaultAccount.data);
  if (vault.mint !== mint)
    return fail("token-vault", "The vault holds another mint");
  if (vault.owner !== statePda)
    return fail("token-vault", "The vault has another owner");
  if (
    state.phase === SalePhase.Live
      ? vault.amount > TOTAL_SUPPLY
      : vault.amount !== TOTAL_SUPPLY
  )
    return fail("token-vault", "The vault doesn't hold the full supply");
  if (vault.state !== AccountState.Initialized)
    return fail("token-vault", "The vault isn't initialized, or is frozen");
  if (
    isSome(vault.delegate) ||
    isSome(vault.closeAuthority) ||
    isSome(vault.isNative)
  ) {
    return fail(
      "token-vault",
      "The vault has a delegate, a close authority or is native"
    );
  }
  if (state.tokenVaultBump !== vaultBump)
    return fail("token-state", "The token state's vault bump is wrong");

  // The metadata: Metaplex's, unchangeable, with the name the number gives.
  const [metadataPda] = await findMetadataPda(
    { tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ADDRESS, mint },
    { programAddress: TOKEN_METADATA_PROGRAM_ADDRESS }
  );
  const metadataAccount = await reader.getAccount(metadataPda);
  if (
    !metadataAccount ||
    metadataAccount.owner !== TOKEN_METADATA_PROGRAM_ADDRESS
  )
    return fail("metadata", "The mint has no Metaplex metadata");
  let metadata: MetadataAccount;
  try {
    metadata = decodeMetadataAccount(metadataAccount.data);
  } catch {
    return fail("metadata", "The metadata can't be read");
  }
  if (metadata.mint !== mint)
    return fail("metadata", "The metadata names another mint");
  if (metadata.updateAuthority !== statePda)
    return fail("metadata", "The metadata has another update authority");
  if (metadata.name !== tokenName(expected.number))
    return fail("metadata", "The metadata has another name");
  if (metadata.symbol !== tokenSymbol(expected.number))
    return fail("metadata", "The metadata has another symbol");
  if (expected.uri !== undefined) {
    if (metadata.uri !== expected.uri)
      return fail("metadata", "The metadata links another file");
  } else if (!isPermanentMetadataUri(metadata.uri)) {
    return fail(
      "metadata",
      "The metadata's link isn't a permanent Arweave URI"
    );
  }
  if (metadata.isMutable)
    return fail("metadata", "The metadata can be changed");
  if (
    metadata.sellerFeeBasisPoints !== 0 ||
    metadata.creators !== null ||
    metadata.collection !== null ||
    metadata.uses !== null
  ) {
    return fail(
      "metadata",
      "The metadata has royalties, creators, a collection or uses"
    );
  }

  // The trusted sale's SOL vault: system-owned, no data, rent-exempt.
  const [saleVaultPda, saleVaultBump] = await findSaleVaultPda(
    { mint },
    { programAddress }
  );
  const saleVault = await reader.getAccount(saleVaultPda);
  if (
    !saleVault ||
    saleVault.owner !== SYSTEM_PROGRAM_ADDRESS ||
    saleVault.data.length !== 0
  ) {
    return fail(
      "sale-vault",
      "The sale vault isn't a system account without data"
    );
  }
  if (saleVault.lamports < (await reader.minimumBalance(0)))
    return fail("sale-vault", "The sale vault isn't rent-exempt");
  if (state.saleVaultBump !== saleVaultBump)
    return fail("token-state", "The token state's sale vault bump is wrong");

  return { ok: true, mint };
}

// ---------------------------------------------------------------- the job's checks

/** The job's chain preflight: Global exists and names `benchPayer`; Metaplex and SPL Token are deployed. */
export async function checkTokenPreflight(
  reader: AccountReader,
  expected: { benchPayer: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ ok: true } | { ok: false; problem: string }> {
  const problem = (text: string) => ({ ok: false as const, problem: text });
  if (!(await reader.getAccount(programAddress))?.executable)
    return problem("Bench's program isn't deployed");
  const [globalPda] = await findGlobalPda({ programAddress });
  const global = await reader.getAccount(globalPda);
  if (
    !isProgramAccount(
      global,
      programAddress,
      getGlobalSize(),
      GLOBAL_DISCRIMINATOR
    )
  ) {
    return problem("Bench's global settings don't exist");
  }
  const { benchPayer } = getGlobalDecoder().decode(global.data);
  if (benchPayer === UNSET_ADDRESS)
    return problem("The global settings have no bench_payer (set_bench_payer)");
  if (benchPayer !== expected.benchPayer)
    return problem("The global settings name another bench_payer");
  if (!(await reader.getAccount(TOKEN_METADATA_PROGRAM_ADDRESS))?.executable)
    return problem("Metaplex Token Metadata isn't deployed");
  if (!(await reader.getAccount(TOKEN_PROGRAM_ADDRESS))?.executable)
    return problem("SPL Token isn't deployed");
  return { ok: true };
}

/**
 * One creation's cost to bench_payer in lamports: rent of every new account
 * at this cluster's rent, Metaplex's fee, the transaction fee. An upper bound:
 * the sale vault may already hold lamports someone sent.
 */
export async function estimateTokenCreationLamports(
  reader: AccountReader
): Promise<bigint> {
  const sizes = [
    getTokenStateSize(),
    getTokenNumberSize(),
    getMintSize(),
    getTokenSize(),
    0, // the sale vault
    METADATA_ACCOUNT_SIZE,
  ];
  let total = METAPLEX_CREATE_FEE_LAMPORTS + 2n * LAMPORTS_PER_SIGNATURE;
  for (const size of sizes) total += await reader.minimumBalance(size);
  return total;
}
