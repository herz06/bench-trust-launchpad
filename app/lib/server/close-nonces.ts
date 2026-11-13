import {
  AccountRole,
  addEncoderSizePrefix,
  address,
  createSolanaRpc,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getStructDecoder,
  getStructEncoder,
  getU32Decoder,
  getU32Encoder,
  getU64Decoder,
  getU64Encoder,
  getUtf8Encoder,
  type Address,
  type Instruction,
  type Nonce,
} from "@solana/kit";
import {
  CLOSE_NONCE_SEED_PREFIX,
  closeNonceAddress,
  closeNonceAddresses,
  closeNonceSeed,
  MAX_CLOSE_NONCES,
} from "../close-sale/nonce-accounts";
import type { AccountReader, ChainAccount } from "./token-chain";

/**
 * Bench's durable nonce accounts for `close_sale`
 * (docs/creator-withdrawal-model.md, Launch reliability, item 1): the owner
 * signs their close once, and its durable nonce lets Bench resend that same
 * signed transaction until it lands.
 *
 * - The pool is derived, not stored: account i sits at
 *   `createAccountWithSeed(bench_payer, "close-nonce-<i>", System Program)`,
 *   so it needs no key of its own and follows from bench_payer's address.
 *   The derivation is browser-safe (../close-sale/nonce-accounts.ts): an
 *   owner's browser holds a close to the same pool.
 *   `scripts/create-close-nonces.ts` creates the accounts.
 * - bench_payer is each account's nonce authority: it signs every close as
 *   the fee payer anyway, so the nonce needs no further signer.
 * - A nonce account holds one value at a time, so it carries one unlanded
 *   close at a time (the `pending_closes` table claims it).
 *
 * No secrets and no server state here: pure helpers, public constants and
 * chain reads, so the script runs them under plain bun like the other admin
 * scripts. The System Program's two instructions are encoded by hand (the app
 * has no client for it); close-nonces.test.ts pins them to the bytes
 * @solana-program/system 0.16.0 and web3.js 1.x produce.
 */

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
export const RECENT_BLOCKHASHES_SYSVAR_ADDRESS = address(
  "SysvarRecentB1ockHashes11111111111111111111"
);
const RENT_SYSVAR_ADDRESS = address(
  "SysvarRent111111111111111111111111111111111"
);

// Where the pool lives is worked out in one place, which an owner's browser
// uses too (../close-sale/nonce-accounts.ts).
export {
  CLOSE_NONCE_SEED_PREFIX,
  closeNonceAddress,
  closeNonceAddresses,
  closeNonceSeed,
  MAX_CLOSE_NONCES,
};
/** A nonce account: version (4), state (4), authority (32), nonce (32), fee per signature (8). */
export const NONCE_ACCOUNT_SIZE = 80;

/** `Versions::Current`: a legacy nonce account can't carry a durable transaction. */
const NONCE_VERSION_CURRENT = 1;
/** `State::Initialized`. */
const NONCE_STATE_INITIALIZED = 1;
/** The System Program's instruction indexes (a u32, little-endian). */
const CREATE_ACCOUNT_WITH_SEED = 3;
const INITIALIZE_NONCE_ACCOUNT = 6;

/** What an initialized nonce account says. */
export type NonceAccount = {
  /** Whoever may advance the nonce: its signature makes a durable transaction valid. */
  authority: Address;
  /** The current value: a durable transaction names it where a blockhash would go. */
  nonce: Nonce;
};

const nonceAccountDecoder = getStructDecoder([
  ["version", getU32Decoder()],
  ["state", getU32Decoder()],
  ["authority", getAddressDecoder()],
  // A 32-byte hash, written in base58 like a blockhash.
  ["nonce", getAddressDecoder()],
  ["lamportsPerSignature", getU64Decoder()],
]);

/**
 * Reads `account` as a nonce account a durable transaction can use: owned by
 * the System Program, 80 bytes, the current version, initialized. Null for
 * anything else (no account, lamports someone sent to the address, a legacy
 * or uninitialized nonce account).
 */
export function decodeNonceAccount(
  account: Pick<ChainAccount, "owner" | "data"> | null
): NonceAccount | null {
  if (
    !account ||
    account.owner !== SYSTEM_PROGRAM_ADDRESS ||
    account.data.length !== NONCE_ACCOUNT_SIZE
  )
    return null;
  const decoded = nonceAccountDecoder.decode(account.data);
  if (
    decoded.version !== NONCE_VERSION_CURRENT ||
    decoded.state !== NONCE_STATE_INITIALIZED
  )
    return null;
  return {
    authority: decoded.authority,
    nonce: decoded.nonce as string as Nonce,
  };
}

/** The nonce account at `address` as the chain has it now; null if it isn't a usable one. */
export async function readNonceAccount(
  accounts: Pick<AccountReader, "getAccount">,
  address: Address
): Promise<NonceAccount | null> {
  return decodeNonceAccount(await accounts.getAccount(address));
}

/** Reads several accounts in one request; tests replace it. */
export type AccountsReader = {
  /** In `addresses`' order, null where no account exists. At "confirmed". */
  getAccounts(addresses: readonly Address[]): Promise<(ChainAccount | null)[]>;
};

/** AccountsReader for SOLANA_RPC_URL (may carry an API key: never put its errors in a log or a result). */
export function createAccountsReader(rpcUrl: string): AccountsReader {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  return {
    async getAccounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await rpc
        .getMultipleAccounts([...addresses], {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send();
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
  };
}

/** One of the pool's usable accounts, with its current value. */
export type CloseNonce = { address: Address; index: number; nonce: Nonce };

/**
 * The pool's usable accounts, in index order: initialized nonce accounts at
 * the derived addresses whose authority is bench_payer, each with its
 * current value. One read for the whole pool. An index that was never
 * created, or that isn't Bench's nonce account, is left out; the others work
 * without it.
 */
export async function listCloseNonces(
  reader: AccountsReader,
  benchPayer: Address
): Promise<CloseNonce[]> {
  const addresses = await closeNonceAddresses(benchPayer);
  const accounts = await reader.getAccounts(addresses);
  const pool: CloseNonce[] = [];
  addresses.forEach((address, index) => {
    const account = decodeNonceAccount(accounts[index] ?? null);
    if (account && account.authority === benchPayer)
      pool.push({ address, index, nonce: account.nonce });
  });
  return pool;
}

const createAccountWithSeedEncoder = getStructEncoder([
  ["instruction", getU32Encoder()],
  ["base", getAddressEncoder()],
  // A Rust String as bincode writes it: its length as a u64, then UTF-8.
  ["seed", addEncoderSizePrefix(getUtf8Encoder(), getU64Encoder())],
  ["lamports", getU64Encoder()],
  ["space", getU64Encoder()],
  ["owner", getAddressEncoder()],
]);

const initializeNonceAccountEncoder = getStructEncoder([
  ["instruction", getU32Encoder()],
  ["authority", getAddressEncoder()],
]);

/**
 * The two System Program instructions that create the pool's account `index`
 * and make it a nonce account with bench_payer as its authority:
 * `CreateAccountWithSeed` (bench_payer funds it with `lamports`, the rent of
 * 80 bytes, and is the base, so it is the only signer) and
 * `InitializeNonceAccount`. They go in one transaction, so the account never
 * exists uninitialized.
 */
export async function buildCreateCloseNonceInstructions(input: {
  benchPayer: Address;
  index: number;
  /** The rent-exempt minimum for NONCE_ACCOUNT_SIZE bytes on this cluster. */
  lamports: bigint;
}): Promise<{ address: Address; instructions: [Instruction, Instruction] }> {
  const { benchPayer, index, lamports } = input;
  const nonceAccount = await closeNonceAddress(benchPayer, index);
  const create: Instruction = {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      { address: benchPayer, role: AccountRole.WRITABLE_SIGNER },
      { address: nonceAccount, role: AccountRole.WRITABLE },
      // A base other than the funder would follow here, as a signer.
    ],
    data: createAccountWithSeedEncoder.encode({
      instruction: CREATE_ACCOUNT_WITH_SEED,
      base: benchPayer,
      seed: closeNonceSeed(index),
      lamports,
      space: BigInt(NONCE_ACCOUNT_SIZE),
      owner: SYSTEM_PROGRAM_ADDRESS,
    }),
  };
  const initialize: Instruction = {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      { address: nonceAccount, role: AccountRole.WRITABLE },
      {
        address: RECENT_BLOCKHASHES_SYSVAR_ADDRESS,
        role: AccountRole.READONLY,
      },
      { address: RENT_SYSVAR_ADDRESS, role: AccountRole.READONLY },
    ],
    data: initializeNonceAccountEncoder.encode({
      instruction: INITIALIZE_NONCE_ACCOUNT,
      authority: benchPayer,
    }),
  };
  return { address: nonceAccount, instructions: [create, initialize] };
}
