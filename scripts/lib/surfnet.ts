/**
 * Surfpool cheatcodes for local surfnets: loading a program at a fixed address,
 * as `solana-test-validator --upgradeable-program` did, and writing an account.
 * Used by `scripts/surfnet-load-program.ts`, `scripts/surfnet-load-dlmm.ts`
 * and the end-to-end tests. The cheatcodes exist only on a surfnet, never on
 * devnet or mainnet.
 */
import { readFileSync } from "node:fs";
import {
  AccountRole,
  address,
  createSolanaRpc,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU128Encoder,
  getU16Encoder,
  getU64Encoder,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../app/generated/bench";
import { LARGEST_ACCOUNT_DATA_SIZE } from "../../app/lib/chain/loaded-data";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import { sendAdminInstruction } from "./admin-transaction";

/** Rent per byte of account data, plus 128 bytes of overhead per account. */
const LAMPORTS_PER_BYTE = 5_080n;

/** Bytes per call: well under the surfnet's request size limit once hex-encoded. */
const CHUNK_BYTES = 512 * 1024;

/** Calls one surfnet JSON-RPC method; throws its error message. */
export async function surfnetCall(
  rpcUrl: string,
  method: string,
  params: unknown[]
): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as {
    result?: unknown;
    error?: { message: string };
  };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/**
 * Writes a program's ELF to `programId` with `surfnet_writeProgram`, upgradeable
 * with `upgradeAuthority`: no program keypair needed. For a fresh surfnet, where
 * no larger program sits at that address already.
 */
export async function writeProgram(
  rpcUrl: string,
  programId: Address,
  program: Uint8Array,
  upgradeAuthority: Address
): Promise<void> {
  for (let offset = 0; offset < program.length; offset += CHUNK_BYTES) {
    const chunk = Buffer.from(program.subarray(offset, offset + CHUNK_BYTES));
    await surfnetCall(rpcUrl, "surfnet_writeProgram", [
      programId,
      chunk.toString("hex"),
      offset,
      upgradeAuthority,
    ]);
  }
}

/** The loader's own bytes in front of a program's code, in the account that holds it. */
const PROGRAM_DATA_HEADER = 45;

/**
 * Makes the account a program's code lives in the largest an account can be,
 * as any wallet can on a real cluster (app/lib/chain/loaded-data.ts): one
 * zero written at its last byte, and the surfnet fills what lies between
 * with zeros. The code in it stays as it is. The end-to-end tests load the
 * programs so, and every transaction then meets the most it may ever have
 * to load.
 */
export async function enlargeProgram(
  rpcUrl: string,
  programId: Address,
  upgradeAuthority: Address
): Promise<void> {
  await surfnetCall(rpcUrl, "surfnet_writeProgram", [
    programId,
    "00",
    LARGEST_ACCOUNT_DATA_SIZE - PROGRAM_DATA_HEADER - 1,
    upgradeAuthority,
  ]);
}

/** Writes an account's lamports, owner and data with `surfnet_setAccount`. */
export async function writeAccount(
  rpcUrl: string,
  account: Address,
  contents: { owner: Address; data: Uint8Array; lamports?: bigint }
): Promise<void> {
  const lamports =
    contents.lamports ?? BigInt(contents.data.length + 128) * LAMPORTS_PER_BYTE;
  await surfnetCall(rpcUrl, "surfnet_setAccount", [
    account,
    {
      lamports: Number(lamports),
      data: Buffer.from(contents.data).toString("hex"),
      owner: contents.owner,
      executable: false,
    },
  ]);
}

/** Whether anything lives at `account` on the surfnet. */
async function accountExists(rpcUrl: string, account: Address) {
  return (
    (
      (await surfnetCall(rpcUrl, "getAccountInfo", [
        account,
        { encoding: "base64", dataSlice: { offset: 0, length: 0 } },
      ])) as { value: unknown }
    ).value !== null
  );
}

/** Meteora DLMM Pro (the same address on mainnet and devnet). */
export const DLMM_PRO_PROGRAM = address(
  "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n"
);
/** Mainnet's DLMM Pro build (anchor/programs/bench/tests/fixtures/README.md). */
export const DLMM_PRO_FIXTURE =
  "anchor/programs/bench/tests/fixtures/dlmm_pro.so";
/** DLMM Pro's interface file: the SDK's own, unchanged. */
export const DLMM_PRO_INTERFACE = "anchor/idls/dlmm_pro.json";
/** SPL Memo, which every DLMM Pro instruction of Bench's names. */
export const MEMO_PROGRAM = address(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

/** The parts of DLMM Pro's interface file read here. */
type DlmmInterface = {
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string; writable?: boolean; signer?: boolean }[];
  }[];
  accounts: { name: string; discriminator: number[] }[];
};

const seed = (text: string): ReadonlyUint8Array =>
  new TextEncoder().encode(text);

const readDlmmInterface = (): DlmmInterface =>
  JSON.parse(readFileSync(DLMM_PRO_INTERFACE, "utf8")) as DlmmInterface;

/**
 * An operator's permissions are bits of its account's `permission`, one per
 * kind of call, numbered as the SDK numbers them (`OperatorPermission`):
 * creating a config is 0, setting a pool's status 2.
 */
export const DLMM_OPERATOR_CREATES_CONFIGS = 1n << 0n;
export const DLMM_OPERATOR_SETS_POOL_STATUS = 1n << 2n;

/**
 * The number Meteora gave Bench's config on DLMM Pro, for the program's PDA
 * `["dlmm_pool_creator"]`: config 3031 of that PDA is
 * DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2, on mainnet and devnet alike
 * (the program's tests make it the same way: tests/common/dlmm.rs).
 */
export const BENCH_DLMM_CONFIG_INDEX = 3031n;

/** A dynamic config of DLMM Pro's: `["d_config", pool creator authority, index]`, the index a u64. */
export async function findDlmmDynamicConfigAddress(
  poolCreatorAuthority: Address,
  index: bigint
): Promise<Address> {
  const [config] = await getProgramDerivedAddress({
    programAddress: DLMM_PRO_PROGRAM,
    seeds: [
      seed("d_config"),
      getAddressEncoder().encode(poolCreatorAuthority),
      getU64Encoder().encode(index),
    ],
  });
  return config;
}

/** One of Meteora's operators, as a stand-in: its account and the key that signs for it. */
export type DlmmStandInOperator = {
  operator: Address;
  signer: KeyPairSigner;
};

/**
 * A stand-in for one of Meteora's operators, which only Meteora has: an
 * account of DLMM Pro's at ["operator", key] naming a new key, with
 * `permissions` (the bits above), laid out as the interface file has it
 * (discriminator, key, permission as a u128).
 */
export async function writeDlmmStandInOperator(
  rpcUrl: string,
  permissions: bigint
): Promise<DlmmStandInOperator> {
  const discriminator = readDlmmInterface().accounts.find(
    ({ name }) => name === "Operator"
  )?.discriminator;
  if (!discriminator)
    throw new Error("DLMM Pro's interface file has no Operator account");
  const signer = await generateKeyPairSigner();
  const key = getAddressEncoder().encode(signer.address);
  const [operator] = await getProgramDerivedAddress({
    programAddress: DLMM_PRO_PROGRAM,
    seeds: [seed("operator"), key],
  });
  const data = new Uint8Array(8 + 32 + 16);
  data.set(discriminator, 0);
  data.set(key, 8);
  data.set(getU128Encoder().encode(permissions), 40);
  await writeAccount(rpcUrl, operator, { owner: DLMM_PRO_PROGRAM, data });
  return { operator, signer };
}

/**
 * One of DLMM Pro's instructions as its interface file has it: the
 * discriminator, then `args`; each account by its name in `named`, with the
 * file's roles, and the signer given for each signing account.
 */
function dlmmInterfaceInstruction(
  name: string,
  named: Record<string, Address>,
  signers: Record<string, KeyPairSigner>,
  args: readonly number[]
): Instruction {
  const found = readDlmmInterface().instructions.find(
    (instruction) => instruction.name === name
  );
  if (!found)
    throw new Error(`DLMM Pro's interface file has no ${name} instruction`);
  return {
    programAddress: DLMM_PRO_PROGRAM,
    accounts: found.accounts.map((meta) => {
      const at = named[meta.name];
      if (!at)
        throw new Error(
          `${name} names an account this loader doesn't know: ${meta.name}`
        );
      const role = meta.signer
        ? meta.writable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : meta.writable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY;
      const signer = meta.signer ? signers[meta.name] : undefined;
      return signer ? { address: at, role, signer } : { address: at, role };
    }),
    data: new Uint8Array([...found.discriminator, ...args]),
  };
}

/** A wallet that pays a call's fee and rent, written with `lamports`. */
async function throwawayPayer(
  rpcUrl: string,
  lamports: bigint
): Promise<KeyPairSigner> {
  const payer = await generateKeyPairSigner();
  await writeAccount(rpcUrl, payer.address, {
    owner: SYSTEM_PROGRAM,
    data: new Uint8Array(0),
    lamports,
  });
  return payer;
}

/**
 * What Meteora's operator does to pause a pool: DLMM Pro's own
 * `set_pool_status`, signed by a stand-in operator that may set a pool's
 * status (`DLMM_OPERATOR_SETS_POOL_STATUS`). `status` is a set of bits, each
 * of which switches something off: swaps (bit 0) and adding liquidity
 * (bit 1); 0 switches both on again (app/lib/dlmm/program.ts).
 */
export async function setDlmmPoolStatus(
  rpcUrl: string,
  pool: Address,
  status: number,
  { operator, signer }: DlmmStandInOperator
): Promise<void> {
  const [eventAuthority] = await getProgramDerivedAddress({
    programAddress: DLMM_PRO_PROGRAM,
    seeds: [seed("__event_authority")],
  });
  await sendAdminInstruction(
    createSolanaRpc(rpcUrl),
    await throwawayPayer(rpcUrl, 1_000_000_000n),
    dlmmInterfaceInstruction(
      "set_pool_status",
      {
        pool,
        operator,
        signer: signer.address,
        event_authority: eventAuthority,
        program: DLMM_PRO_PROGRAM,
      },
      { signer },
      [...getU16Encoder().encode(status)]
    )
  );
}

/**
 * What a DLMM Pro launch needs besides Bench's program, on a surfnet that
 * doesn't fork a cluster: Meteora DLMM Pro (the fixture, mainnet's build)
 * at its program ID, and Bench's config, whose only pool creator is
 * `benchProgram`'s `["dlmm_pool_creator"]`, made the way Meteora made it
 * (as the program's own tests do: tests/common/dlmm.rs): a stand-in for
 * Meteora's operator account, written here, with permission to create
 * configs, then DLMM Pro's real `create_dynamic_config`, number 3031,
 * permission 0, no partner fee. For Bench's own program that is the address
 * of Bench's config on mainnet and devnet. Both are taken from DLMM Pro's
 * interface file. A throwaway wallet pays for it. Skips what is there
 * already. Bench's settings name the config once the admin sets it
 * (scripts/set-dlmm-config.ts).
 *
 * Returns what it loaded, the config's address, and whether SPL Memo is on
 * the surfnet (`memo`): DLMM Pro's instructions as Bench sends them name it.
 */
export async function writeDlmmFixtures(
  rpcUrl: string,
  upgradeAuthority: Address,
  benchProgram: Address = BENCH_PROGRAM_ADDRESS
): Promise<{
  program: boolean;
  config: Address;
  configCreated: boolean;
  memo: boolean;
}> {
  let program = false;
  if (!(await accountExists(rpcUrl, DLMM_PRO_PROGRAM))) {
    await writeProgram(
      rpcUrl,
      DLMM_PRO_PROGRAM,
      readFileSync(DLMM_PRO_FIXTURE),
      upgradeAuthority
    );
    program = true;
  }

  const poolCreator = await findDlmmPoolCreatorAddress(benchProgram);
  const config = await findDlmmDynamicConfigAddress(
    poolCreator,
    BENCH_DLMM_CONFIG_INDEX
  );
  let configCreated = false;
  if (!(await accountExists(rpcUrl, config))) {
    // Meteora's operator, as a stand-in, with permission to create configs.
    const { operator, signer } = await writeDlmmStandInOperator(
      rpcUrl,
      DLMM_OPERATOR_CREATES_CONFIGS
    );
    // A wallet that pays the config's rent, written with some SOL.
    const payer = await throwawayPayer(rpcUrl, 10_000_000_000n);
    const [eventAuthority] = await getProgramDerivedAddress({
      programAddress: DLMM_PRO_PROGRAM,
      seeds: [seed("__event_authority")],
    });
    await sendAdminInstruction(
      createSolanaRpc(rpcUrl),
      payer,
      dlmmInterfaceInstruction(
        "create_dynamic_config",
        {
          config,
          operator,
          signer: signer.address,
          payer: payer.address,
          system_program: SYSTEM_PROGRAM,
          pool_creator_authority: poolCreator,
          event_authority: eventAuthority,
          program: DLMM_PRO_PROGRAM,
        },
        { signer, payer },
        // The index, then DynamicConfigParameters { permission: 0, partner_fee_bps: 0 }.
        [
          ...getU64Encoder().encode(BENCH_DLMM_CONFIG_INDEX),
          ...getU128Encoder().encode(0n),
          ...getU16Encoder().encode(0),
        ]
      )
    );
    configCreated = true;
  }
  return {
    program,
    config,
    configCreated,
    memo: await accountExists(rpcUrl, MEMO_PROGRAM),
  };
}
