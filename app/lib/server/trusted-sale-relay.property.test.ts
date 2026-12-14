import "./test-env";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  findTokenStatePda,
  getPresaleDepositInstruction,
  getPresaleWithdrawInstruction,
  getTicketEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { tokensWaitingSeal } from "../chain/ticket-seal";
import { NO_LIMIT, sealOf, toHex } from "../trusted-sale/seal";
import { propertyOptions } from "../property-testing";
import {
  anchorDiscriminator,
  createSurvey,
  describeOutcome,
  judge,
  outcomeOf,
  PROPERTY_TIMEOUT_MS,
  recordingSigner,
  remembered,
  sentAsSigned,
  signedBy,
  SURVEY,
  testKey,
  type Verdict,
} from "../testing/relay-harness";
import {
  applyChange,
  CHANGE_CASES,
  changeArbitrary,
  describeChange,
  ED25519_PROGRAM,
  SECP256R1_PROGRAM,
  type Change,
  type ChangeContext,
} from "../testing/relay-mutations";
import {
  addressAt,
  addressesOf,
  encodeV1,
  isSigner,
  isWritable,
  KNOWN_CONFIG_BITS,
  parseV1,
  resign,
  resignLoosely,
  sameBytes,
  wellFormed,
  type TestKey,
} from "../testing/v1-wire";
import {
  approvalInstruction,
  approvalMessage,
  signApproval,
} from "./approval-signer";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
import { createMemoryTrustLevels } from "./trust-levels";
import type { DepositRequester } from "./trusted-sale-access";
import {
  DEPOSIT_EXPIRY_MARGIN,
  relayTrustedSaleTransaction,
  TrustedSaleError,
  type TrustedSaleDependencies,
} from "./trusted-sale-relay";

/**
 * The trusted-sale relay against an independent statement of what it allows
 * (docs/creator-withdrawal-model.md, Connections; docs/connections-and-
 * approvals.md §5; the relay's own comments). A signed-in member, connected
 * to some owners and not to others, builds a deposit or a withdrawal, with
 * any approval they can get hold of (Bench's for themselves or for others,
 * as the chain shows them, or one they signed themselves), naming any seal
 * (their own order's, one Bench never stored, another member's, none), for
 * any amount (0 changes an order's level), changes it in any way the
 * catalogue knows, signs it again with their own wallet (or not), and sends
 * it.
 */

// ---------------------------------------------------------------- the world: members, tokens, connections

const NOW = 1_800_000_000n;
const MIN_DEPOSIT = 1_000_000n;
/** Since the second review's H-11 a deposit opens the member's token account too: about 43,500 at the most, and a wide margin. */
const DEPOSIT_CU_CAP = 100_000;
const WITHDRAW_CU_CAP = 40_000;
const LOADED_CAP = 12 * 1024 * 1024;
/** The cap the relays had until 2026-11-13: still a value worth trying. */
const PRIORITY_CAP = 20_000n;
const MAX_LIFETIME = 900n;
const SYSVAR_INSTRUCTIONS = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const SYSTEM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = address(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);
const URI = `https://arweave.net/${"C".repeat(43)}`;

type Name = "buyer" | "other" | "stranger" | "owner" | "owner2" | "owner3";
const NAMES: Name[] = [
  "buyer",
  "other",
  "stranger",
  "owner",
  "owner2",
  "owner3",
];
const ID: Record<Name, string> = {
  buyer: "22222222-2222-4222-8222-222222222222",
  other: "33333333-3333-4333-8333-333333333333",
  stranger: "44444444-4444-4444-8444-444444444444",
  owner: "11111111-1111-4111-8111-111111111111",
  owner2: "12121212-1212-4121-8121-121212121212",
  owner3: "13131313-1313-4131-8131-131313131313",
};
/** Who is connected to whom: only these pairs. */
const CONNECTED: Array<[Name, Name]> = [
  ["buyer", "owner"],
  ["buyer", "owner2"],
  ["buyer", "owner3"],
  ["other", "owner"],
];
/** The tokens: mint 1 and 2 open, mint 3 closed (not lapsed). The buyer holds SOL in mint 1's sale only. */
type Mint = "mint1" | "mint2" | "mint3";
const OWNER_OF: Record<Mint, Name> = {
  mint1: "owner",
  mint2: "owner2",
  mint3: "owner3",
};

let keys: Record<Name, TestKey>;
let payerKey: TestKey;
let approvalKey: TestKey;
let forgedKey: TestKey;
let mints: Record<Mint, Address>;
let chain: FakeChain;
let global: Address;
/** The orders' levels Bench holds (trust-levels.ts, in memory): prepare stores there, the relay reads there. */
let levels: ReturnType<typeof createMemoryTrustLevels>;
/** The statement's own record of what Bench holds: each stored seal's mint and depositor. */
const held = new Map<string, { mint: Address; wallet: Address }>();
/** The buyer's deposit in mint 1's sale, so a deposit of 0 there changes a level. */
const BUYER_DEPOSIT = 5_000_000n;
let context: (wallet: Address, action: "deposit" | "withdraw") => ChangeContext;

const connected = (a: Name, b: Name) =>
  CONNECTED.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
const nameOf = (wallet: Address) =>
  NAMES.find((name) => keys[name].address === wallet) ?? null;

/** Where things live, worked out once per address: program addresses take a while. */
const stateOf = remembered(
  async (owner: Address) => (await findTokenStatePda({ owner }))[0]
);
const vaultOf = remembered(
  async (mint: Address) => (await findSaleVaultPda({ mint }))[0]
);
const ticketOf = remembered(async function ticketOf(
  mint: Address,
  wallet: Address
) {
  const encoder = getAddressEncoder();
  const [ticket] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [
      new TextEncoder().encode("ticket"),
      encoder.encode(mint),
      encoder.encode(wallet),
    ],
  });
  return ticket;
});
/** `wallet`'s associated token account of `mint`: the account a deposit opens (H-11). */
const ataOf = remembered(async function ataOf(mint: Address, wallet: Address) {
  const [ata] = await findAssociatedTokenPda({
    owner: wallet,
    mint,
    tokenProgram: TOKEN_PROGRAM,
  });
  return ata;
});

beforeAll(async () => {
  keys = Object.fromEntries(
    await Promise.all(
      NAMES.map(async (name, i) => [name, await testKey(100 + i)] as const)
    )
  ) as Record<Name, TestKey>;
  payerKey = await testKey(1);
  approvalKey = await testKey(2);
  forgedKey = await testKey(3);
  mints = {
    mint1: (await testKey(201)).address,
    mint2: (await testKey(202)).address,
    mint3: (await testKey(203)).address,
  };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  for (const [mint, number] of [
    ["mint1", 41],
    ["mint2", 42],
    ["mint3", 43],
  ] as const) {
    await writeToken(chain, {
      owner: keys[OWNER_OF[mint]].address,
      mint: mints[mint],
      number,
      uri: URI,
    });
  }
  // Mint 3's sale closed a moment ago: its launch follows, nothing more goes in or out.
  const [state3] = await findTokenStatePda({ owner: keys.owner3.address });
  const account = chain.accounts.get(state3)!;
  chain.set({
    ...account,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(account.data),
        phase: SalePhase.Closed,
        closedAt: NOW,
      })
    ),
  });
  [global] = await findGlobalPda();
  levels = createMemoryTrustLevels();
  {
    const encoder = getAddressEncoder();
    const [ticket, bump] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [
        new TextEncoder().encode("ticket"),
        encoder.encode(mints.mint1),
        encoder.encode(keys.buyer.address),
      ],
    });
    chain.set({
      address: ticket,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(121),
      executable: false,
      data: Uint8Array.from(
        getTicketEncoder().encode({
          depositor: keys.buyer.address,
          mint: mints.mint1,
          amount: BUYER_DEPOSIT,
          lastApprovalExpiresAt: NOW - 1n,
          bump,
          seal: new Uint8Array(32).fill(3),
        })
      ),
    });
  }

  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
    TOKEN_PROGRAM,
    ASSOCIATED_TOKEN_PROGRAM,
  ];
  const addresses: Address[] = [
    payerKey.address,
    approvalKey.address,
    global,
    SYSVAR_INSTRUCTIONS,
    ...programs,
    ...NAMES.map((name) => keys[name].address),
  ];
  for (const mint of Object.values(mints)) {
    addresses.push(mint, (await findSaleVaultPda({ mint }))[0]);
    for (const name of ["buyer", "other"] as const)
      addresses.push(
        await ticketOf(mint, keys[name].address),
        await ataOf(mint, keys[name].address)
      );
  }
  for (const name of ["owner", "owner2", "owner3"] as const)
    addresses.push((await findTokenStatePda({ owner: keys[name].address }))[0]);
  context = (wallet, action) => ({
    payer: payerKey.address,
    member: wallet,
    caps: {
      // The cap of the action's own budget, so that "edge" and "over" land on it.
      computeUnitLimit: action === "deposit" ? DEPOSIT_CU_CAP : WITHDRAW_CU_CAP,
      loadedAccountsDataSizeLimit: LOADED_CAP,
      priorityFee: Number(PRIORITY_CAP),
      heapSize: 256 * 1024,
    },
    pool: { addresses, programs },
  });
});

// ---------------------------------------------------------------- the statement

/** The token whose state is at `tokenState`, if it is one of the world's. */
async function tokenAt(tokenState: Address) {
  for (const mint of Object.keys(mints) as Mint[]) {
    const owner = keys[OWNER_OF[mint]].address;
    const state = await stateOf(owner);
    if (state === tokenState) return { mint, owner, state };
  }
  return null;
}

/** The token minted at `mint`, if it is one of the world's. */
function tokenOfMint(mintAddress: Address) {
  return (Object.keys(mints) as Mint[]).find((m) => mints[m] === mintAddress);
}

/**
 * An Ed25519 check's data read as the program reads it: exactly one
 * signature, its signature, key and message inside the instruction (every
 * instruction index 0xFFFF) and within the data. Null for anything else.
 */
function readCheck(data: Uint8Array) {
  if (data.length < 16 || data[0] !== 1) return null;
  const u16 = (at: number) => data[at] | (data[at + 1] << 8);
  if (u16(4) !== 0xffff || u16(8) !== 0xffff || u16(14) !== 0xffff) return null;
  const [signature, key, message, length] = [u16(2), u16(6), u16(10), u16(12)];
  if (signature + 64 > data.length || key + 32 > data.length) return null;
  if (message + length > data.length) return null;
  return {
    signature: data.slice(signature, signature + 64),
    key: addressAt(data.slice(key, key + 32)),
    message: data.slice(message, message + length),
  };
}

/** The approval's 153 bytes: "bench-approval-v2", program, wallet, mint, expires_at (i64 LE), seal. */
function readTerms(message: Uint8Array) {
  if (message.length !== 153) return null;
  if (new TextDecoder().decode(message.subarray(0, 17)) !== "bench-approval-v2")
    return null;
  return {
    program: addressAt(message.slice(17, 49)),
    wallet: addressAt(message.slice(49, 81)),
    mint: addressAt(message.slice(81, 113)),
    expiresAt: new DataView(message.buffer, message.byteOffset).getBigInt64(
      113,
      true
    ),
    seal: message.slice(121, 153),
  };
}

/** Whether `wallet`'s ticket in `mint`'s sale holds SOL: the program's account, read at its offsets. */
async function holdsSol(mint: Address, wallet: Address) {
  const account = chain.accounts.get(await ticketOf(mint, wallet));
  if (!account || account.owner !== BENCH_PROGRAM_ADDRESS) return false;
  const data = account.data;
  if (data.length !== 121) return false;
  if (addressAt(data.slice(8, 40)) !== wallet) return false;
  if (addressAt(data.slice(40, 72)) !== mint) return false;
  return new DataView(data.buffer, data.byteOffset).getBigUint64(72, true) > 0n;
}

const no = (why: string): Verdict => ({ allowed: false, why });

/**
 * What the relay may sign for `member` (their wallet `wallet`): a version 1
 * transaction a cluster can take, paid by Bench's payer, its budget set and
 * within the action's caps and nothing else in its config, and either
 * - exactly [the member's token account's creation, Ed25519 check,
 *   presale_deposit], or [Ed25519 check, presale_deposit] without the
 *   creation (where the account is there: the verification round's
 *   R-H-04-V1): the creation, where there is one, the associated token
 *   program's idempotent one (data [1]) of the member's own associated token
 *   account of the deposit's token, paid by the member's wallet, the account
 *   writable (since the second review's H-11); the check one signature by Bench's
 *   approval key, valid, over an approval for this program, the member's
 *   own wallet and a token, expiring between now and 900 seconds from now;
 *   a token the member may deposit into (a Bench token whose sale is open,
 *   not their own, of an owner they are connected to); an amount, read in
 *   full, of at least 0.001 SOL, or 0 where the member's ticket in that sale
 *   holds SOL; a seal that is neither all zero, nor all 0xFF, nor 24 bytes
 *   of 0xFE first (a state a payout leaves), of an order Bench holds for
 *   that token and the member's own wallet; and exactly the deposit's
 *   accounts for that wallet and token;
 * - or exactly [presale_withdraw]: no argument, exactly the withdrawal's
 *   accounts for the member's wallet and a Bench token whose sale is open;
 * no account the action doesn't use; signers exactly Bench's payer and the
 * wallet; nothing writable but the wallet, the payer, the token state, the
 * sale's vault, the ticket and (a deposit's) the member's token account;
 * Bench's payer's slot empty; and the wallet's signature valid.
 */
async function allowed(wire: Uint8Array, member: Name): Promise<Verdict> {
  const wallet = keys[member].address;
  const payer = payerKey.address;
  if (wire.length > 4096) return no("too large");
  const parsed = parseV1(wire);
  if (!parsed.ok) return no(parsed.why);
  const tx = parsed.tx;
  const badShape = wellFormed(tx);
  if (badShape) return no(badShape);
  if (tx.configMask & ~KNOWN_CONFIG_BITS) return no("unknown config bits");
  const accounts = addressesOf(tx);
  if (accounts[0] !== payer) return no("fee payer");
  const ixs = tx.instructions;
  const last = ixs[ixs.length - 1];
  if (!last || accounts[last.program] !== BENCH_PROGRAM_ADDRESS)
    return no("not ending with Bench's program");
  const deposit = sameBytes(
    last.data.subarray(0, 8),
    anchorDiscriminator("presale_deposit")
  );
  const withdraw = sameBytes(
    last.data.subarray(0, 8),
    anchorDiscriminator("presale_withdraw")
  );
  if (!deposit && !withdraw) return no("not a deposit or a withdrawal");

  const { computeUnitLimit, loadedAccountsDataSizeLimit, priorityFee } =
    tx.config;
  const cap = deposit ? DEPOSIT_CU_CAP : WITHDRAW_CU_CAP;
  if (!computeUnitLimit || computeUnitLimit > cap)
    return no("compute unit limit");
  if (!loadedAccountsDataSizeLimit || loadedAccountsDataSizeLimit > LOADED_CAP)
    return no("loaded accounts data size limit");
  if (priorityFee !== undefined) return no("priority fee");
  if (tx.config.heapSize !== undefined) return no("heap");

  let want: Address[];
  /** A deposit's: the member's token account, and the mint it is of. */
  let opened: { ata: Address; mint: Address } | null = null;
  if (deposit) {
    if (ixs.length !== 3 && ixs.length !== 2) return no("deposit instructions");
    const creation = ixs.length === 3 ? ixs[0] : null;
    const check = ixs[ixs.length - 2];
    if (accounts[check.program] !== ED25519_PROGRAM) return no("no approval");
    if (check.accounts.length) return no("approval with accounts");
    const approval = readCheck(check.data);
    if (!approval) return no("approval layout");
    if (approval.key !== approvalKey.address) return no("approval key");
    if (!(await signedBy(approval.key, approval.signature, approval.message)))
      return no("approval signature");
    const terms = readTerms(approval.message);
    if (!terms) return no("approval message");
    if (terms.program !== BENCH_PROGRAM_ADDRESS) return no("approval program");
    if (terms.wallet !== wallet) return no("approval wallet");
    // At least the margin left (the verification round's N-21): this chain
    // has no clock of its own, so the server's decides.
    if (
      terms.expiresAt < NOW + DEPOSIT_EXPIRY_MARGIN ||
      terms.expiresAt > NOW + MAX_LIFETIME
    )
      return no("approval time");
    if (
      terms.seal.every((byte) => byte === 0) ||
      terms.seal.every((byte) => byte === 0xff) ||
      terms.seal.subarray(0, 24).every((byte) => byte === 0xfe)
    )
      return no("no order's seal");
    if (last.data.length !== 16) return no("deposit data");
    const amount = new DataView(
      last.data.buffer,
      last.data.byteOffset
    ).getBigUint64(8, true);
    if (amount !== 0n && amount < MIN_DEPOSIT) return no("below the minimum");
    const mint = tokenOfMint(terms.mint);
    if (!mint) return no("not a Bench token");
    if (mint === "mint3") return no("sale not open");
    const owner = OWNER_OF[mint];
    if (owner === member) return no("own token");
    if (!connected(member, owner)) return no("not connected");
    if (amount === 0n && !(await holdsSol(terms.mint, wallet)))
      return no("a level change without a deposit");
    const order = held.get(toHex(terms.seal));
    if (!order || order.mint !== terms.mint || order.wallet !== wallet)
      return no("a seal Bench doesn't hold for this order");
    // The member's own token account of this token, paid by their wallet,
    // where the deposit creates it.
    if (creation) {
      const ata = await ataOf(terms.mint, wallet);
      if (accounts[creation.program] !== ASSOCIATED_TOKEN_PROGRAM)
        return no("no token account's creation");
      if (creation.data.length !== 1 || creation.data[0] !== 1)
        return no("not the idempotent creation");
      const created = creation.accounts.map((index) => accounts[index]);
      const wantCreated = [
        wallet,
        ata,
        wallet,
        terms.mint,
        SYSTEM,
        TOKEN_PROGRAM,
      ];
      if (
        created.length !== wantCreated.length ||
        created.some((account, i) => account !== wantCreated[i])
      )
        return no("another token account's creation");
      // The wallet pays the account's rent: it signs (below) and is writable.
      if (
        !isWritable(tx, accounts.indexOf(ata)) ||
        !isWritable(tx, accounts.indexOf(wallet))
      )
        return no("the token account or the wallet read-only");
      opened = { ata, mint: terms.mint };
    }
    const state = await stateOf(keys[owner].address);
    want = [
      wallet,
      payer,
      global,
      state,
      await vaultOf(terms.mint),
      await ticketOf(terms.mint, wallet),
      SYSVAR_INSTRUCTIONS,
      SYSTEM,
    ];
  } else {
    if (ixs.length !== 1) return no("withdrawal instructions");
    if (last.data.length !== 8) return no("withdrawal data");
    const token =
      last.accounts.length === 7
        ? await tokenAt(accounts[last.accounts[3]])
        : null;
    if (!token) return no("not a Bench token's state");
    if (token.mint === "mint3") return no("sale not open");
    const mint = mints[token.mint];
    want = [
      wallet,
      payer,
      global,
      token.state,
      await vaultOf(mint),
      await ticketOf(mint, wallet),
      SYSTEM,
    ];
  }
  const named = last.accounts.map((index) => accounts[index]);
  if (
    named.length !== want.length ||
    named.some((account, i) => account !== want[i])
  )
    return no("instruction accounts");
  const allowedAccounts = new Set<Address>([
    ...want,
    BENCH_PROGRAM_ADDRESS,
    ...(deposit ? [address(ED25519_PROGRAM)] : []),
    ...(deposit && opened
      ? [ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAM, opened.mint, opened.ata]
      : []),
  ]);
  if (accounts.some((account) => !allowedAccounts.has(account)))
    return no("an account it doesn't use");
  const signers = accounts.filter((_, i) => isSigner(tx, i));
  if (
    signers.length !== 2 ||
    !signers.includes(payer) ||
    !signers.includes(wallet)
  )
    return no("signers");
  const writable = new Set([
    wallet,
    payer,
    want[3],
    want[4],
    want[5],
    ...(opened ? [opened.ata] : []),
  ]);
  if (
    accounts.some((account, i) => isWritable(tx, i) && !writable.has(account))
  )
    return no("writable");
  const message = wire.subarray(0, parsed.messageLength);
  if (tx.signatures[accounts.indexOf(payer)].some((byte) => byte !== 0))
    return no("Bench's payer's slot filled");
  if (
    !(await signedBy(wallet, tx.signatures[accounts.indexOf(wallet)], message))
  )
    return no("the wallet's signature");
  return { allowed: true, why: deposit ? "deposit" : "withdraw" };
}

// ---------------------------------------------------------------- the relay

const requester = (name: Name): DepositRequester => ({
  id: ID[name],
  onboardedAt: new Date("2026-01-01T00:00:00Z"),
  walletCiphertext: "sealed",
});

function bench() {
  const payer = recordingSigner(payerKey);
  const approvals = recordingSigner(approvalKey);
  const seen = { simulated: [] as string[], sent: [] as string[] };
  const idOf = (wallet: Address) => {
    const name = nameOf(wallet);
    return name ? ID[name] : null;
  };
  const nameOfId = (id: string) =>
    NAMES.find((name) => ID[name] === id) ?? null;
  const deps: TrustedSaleDependencies = {
    accounts: chain.reader,
    memberBarred: async () => false,
    memberIdForWallet: async (wallet) => idOf(wallet),
    areConnected: async (a, b) => {
      const [x, y] = [nameOfId(a), nameOfId(b)];
      return !!x && !!y && connected(x, y);
    },
    acceptedTerms: async () => true,
    memberWallet: async (id) => {
      const name = nameOfId(id);
      return name ? keys[name].address : null;
    },
    allow: () => true,
    benchPayer: payer,
    approvalKey: async () => approvals,
    trustLevels: levels,
    now: () => NOW,
    rpc: {
      latestBlockhash: async () => ({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 1_000n,
      }),
      simulate: async (wire) => {
        seen.simulated.push(wire);
        return { err: null, logs: [] };
      },
      send: async (wire) => {
        seen.sent.push(wire);
      },
      confirm: async () => ({ err: null }),
    },
  };
  return { deps, payer, approvals, seen };
}

const send = (name: Name, wire: Uint8Array, deps: TrustedSaleDependencies) =>
  outcomeOf(
    () =>
      relayTrustedSaleTransaction(
        requester(name),
        getBase64Decoder().decode(wire),
        deps
      ),
    (error): error is TrustedSaleError => error instanceof TrustedSaleError
  );

// ---------------------------------------------------------------- what a member can send

const bytes = (length: number) =>
  fc.uint8Array({ minLength: length, maxLength: length });

/**
 * What may vary: who sends it, deposit or withdrawal, which token, how much,
 * and the approval: Bench's for any wallet and token (approvals are public
 * on the chain once used) or the member's own forgery, expiring from before
 * now to beyond the limit; the budget within the caps; the blockhash.
 */
/** What a member may vary on its own, one thing at a time: each is checked by itself. */
const ODD = [
  "another member: connected to one owner only",
  "another member: connected to nobody",
  "the owner, into their own sale",
  "a closed sale",
  "below the minimum",
  "an approval for another wallet",
  "an approval for another token",
  "an expired approval",
  "an approval valid for too long",
  "an approval signed with another key",
  "an approval whose signature doesn't verify",
  "an approval check pointing past its data",
  "an approval check whose message runs past its data",
  "an approval for another program",
  "an approval naming a seal Bench doesn't hold",
  "an approval naming another member's order",
  "an approval naming no order's seal",
  "a level change without a deposit",
  "another sale's vault",
  "another wallet's ticket",
  "no token account's creation",
  "a token account's creation paid by Bench's payer",
  "another wallet's token account's creation",
  "a token account's creation of another token",
  "the classic creation, not the idempotent one",
] as const;
type Odd = (typeof ODD)[number] | "nothing";

/** The odd things only a deposit has: its amount and its approval. */
const DEPOSIT_ONLY: readonly Odd[] = [
  "below the minimum",
  "an approval for another wallet",
  "an approval for another token",
  "an expired approval",
  "an approval valid for too long",
  "an approval signed with another key",
  "an approval whose signature doesn't verify",
  "an approval check pointing past its data",
  "an approval check whose message runs past its data",
  "an approval for another program",
  "an approval naming a seal Bench doesn't hold",
  "an approval naming another member's order",
  "an approval naming no order's seal",
  "a level change without a deposit",
  "no token account's creation",
  "a token account's creation paid by Bench's payer",
  "another wallet's token account's creation",
  "a token account's creation of another token",
  "the classic creation, not the idempotent one",
];

/** A transaction as a member builds it, with `odd` the one thing that isn't as Bench prepares it. */
function transactions(oddOnes: fc.Arbitrary<Odd>) {
  return fc
    .record({
      odd: oddOnes,
      action: fc.oneof(
        { weight: 2, arbitrary: fc.constant("deposit" as const) },
        { weight: 1, arbitrary: fc.constant("withdraw" as const) }
      ),
      mint: fc.constantFrom<Mint>("mint1", "mint2"),
      // Now and then 0: a new level for an order that holds SOL.
      amount: fc.oneof(
        {
          weight: 6,
          arbitrary: fc.bigInt({ min: MIN_DEPOSIT, max: 10n ** 12n }),
        },
        { weight: 1, arbitrary: fc.constant(0n) }
      ),
      below: fc.bigInt({ min: 1n, max: MIN_DEPOSIT - 1n }),
      level: fc.oneof(
        fc.constant(NO_LIMIT),
        fc.bigInt({ min: MIN_DEPOSIT, max: 10n ** 13n })
      ),
      secret: bytes(32),
      /** Which seal names no order: all zero, all 0xFF, or tokens waiting. */
      noSeal: fc.constantFrom(
        "all zero" as const,
        "all 0xFF" as const,
        "tokens waiting" as const
      ),
      // An approval the relay takes has at least the margin left (N-21).
      expiresIn: fc.bigInt({ min: DEPOSIT_EXPIRY_MARGIN, max: MAX_LIFETIME }),
      late: fc.bigInt({ min: 1n, max: 100n }),
      computeUnitLimit: fc.integer({ min: 1, max: WITHDRAW_CU_CAP }),
      loaded: fc.integer({ min: 1, max: LOADED_CAP }),
      // Bench's pages set no priority fee, and the relay takes none (decided
      // 2026-11-13); the budget changes try them.
      priorityFee: fc.constant(undefined),
      blockhash: bytes(32),
    })
    .map(({ odd, below, late, level, secret, noSeal, ...usual }) => {
      const other = usual.mint === "mint1" ? "mint2" : "mint1";
      const member = (
        odd === "another member: connected to one owner only"
          ? "other"
          : odd === "another member: connected to nobody"
            ? "stranger"
            : odd === "the owner, into their own sale"
              ? "owner"
              : "buyer"
      ) as Name;
      // The owner's own sale is mint 1's; "other" is connected to its owner only.
      const mint = (
        odd === "a closed sale"
          ? "mint3"
          : odd === "a level change without a deposit"
            ? "mint2"
            : odd === "the owner, into their own sale" ||
                odd === "another member: connected to one owner only"
              ? odd === "another member: connected to one owner only"
                ? "mint2"
                : "mint1"
              : usual.mint
      ) as Mint;
      return {
        ...usual,
        action: DEPOSIT_ONLY.includes(odd)
          ? ("deposit" as const)
          : usual.action,
        odd,
        member,
        mint,
        // 0 only where it is a level change Bench would prepare (the
        // buyer's order in mint 1 holds SOL), or where that is the odd thing.
        amount:
          odd === "below the minimum"
            ? below
            : odd === "a level change without a deposit"
              ? 0n
              : usual.amount === 0n && (member !== "buyer" || mint !== "mint1")
                ? MIN_DEPOSIT
                : usual.amount,
        approval: {
          forWallet: (odd === "an approval for another wallet"
            ? "other"
            : "self") as Name | "self",
          forMint: (odd === "an approval for another token"
            ? other
            : "same") as Mint | "same",
          expiresIn:
            odd === "an expired approval"
              ? -late
              : odd === "an approval valid for too long"
                ? MAX_LIFETIME + late
                : usual.expiresIn,
          forgedKey: odd === "an approval signed with another key",
          /** Bench's key and terms, the signature's bytes tampered with. */
          tampered: odd === "an approval whose signature doesn't verify",
          /** The key's offset past the end of the check's data. */
          pastItsData: odd === "an approval check pointing past its data",
          /** The message's length beyond the data: what is left is still the 153 bytes. */
          messagePastItsData:
            odd === "an approval check whose message runs past its data",
          /** One Bench's key signed for another deployment of the program. */
          otherProgram: odd === "an approval for another program",
          /** The order the approval's seal is of, and whether Bench holds it. */
          level,
          secret,
          seal: (odd === "an approval naming a seal Bench doesn't hold"
            ? "not held"
            : odd === "an approval naming another member's order"
              ? "another member's"
              : odd === "an approval naming no order's seal"
                ? noSeal
                : "held") as
            | "held"
            | "not held"
            | "another member's"
            | "all zero"
            | "all 0xFF"
            | "tokens waiting",
        },
        /** The first instruction: the member's own token account's creation, or what stands in for it. */
        creation: (odd === "no token account's creation"
          ? "none"
          : odd === "a token account's creation paid by Bench's payer"
            ? "paid by Bench"
            : odd === "another wallet's token account's creation"
              ? "another wallet's"
              : odd === "a token account's creation of another token"
                ? "another token's"
                : odd === "the classic creation, not the idempotent one"
                  ? "classic"
                  : "own") as
          | "own"
          | "none"
          | "paid by Bench"
          | "another wallet's"
          | "another token's"
          | "classic",
        vault: (odd === "another sale's vault" ? other : "same") as
          Mint | "same",
        ticket: (odd === "another wallet's ticket" ? "other" : "self") as
          Name | "self",
      };
    });
}

/** Mostly what Bench would prepare, so that the change decides. */
const transactionOfTheirs = transactions(
  fc.oneof(
    { weight: 12, arbitrary: fc.constant<Odd>("nothing") },
    { weight: 1, arbitrary: fc.constantFrom<Odd>(...ODD) }
  )
);
type TransactionOfTheirs =
  typeof transactionOfTheirs extends fc.Arbitrary<infer T> ? T : never;

async function build(input: TransactionOfTheirs): Promise<Uint8Array> {
  const wallet = keys[input.member].address;
  const mint = mints[input.mint];
  const saleVault = await vaultOf(
    input.vault === "same" ? mint : mints[input.vault]
  );
  const tokenState = await stateOf(keys[OWNER_OF[input.mint]].address);
  const ticket = await ticketOf(
    mint,
    input.ticket === "self" ? wallet : keys[input.ticket].address
  );
  let instructions;
  if (input.action === "deposit") {
    const approvalWallet =
      input.approval.forWallet === "self"
        ? wallet
        : keys[input.approval.forWallet].address;
    const approvalMint =
      input.approval.forMint === "same" ? mint : mints[input.approval.forMint];
    // The seal of the approval's own order, as prepare makes it: stored, as
    // prepare stores it, unless the member made it up. Another member's is
    // one Bench holds for that member.
    const sealWallet =
      input.approval.seal === "another member's"
        ? keys[approvalWallet === keys.other.address ? "buyer" : "other"]
            .address
        : approvalWallet;
    const seal: Uint8Array =
      input.approval.seal === "all zero"
        ? new Uint8Array(32)
        : input.approval.seal === "all 0xFF"
          ? new Uint8Array(32).fill(0xff)
          : input.approval.seal === "tokens waiting"
            ? tokensWaitingSeal(2_687_000_000n)
            : await sealOf(
                approvalMint,
                sealWallet,
                input.approval.level,
                input.approval.secret
              );
    if (
      input.approval.seal === "held" ||
      input.approval.seal === "another member's"
    ) {
      await levels.store({
        mint: approvalMint,
        seal,
        level: input.approval.level,
        secret: input.approval.secret,
        typed: null,
      });
      held.set(toHex(seal), { mint: approvalMint, wallet: sealWallet });
    }
    const terms = {
      wallet: approvalWallet,
      mint: approvalMint,
      expiresAt: NOW + input.approval.expiresIn,
      seal,
      ...(input.approval.otherProgram ? { programId: forgedKey.address } : {}),
    };
    const signer = recordingSigner(
      input.approval.forgedKey ? forgedKey : approvalKey
    );
    // signApproval refuses a seal the program would refuse: one is signed
    // here as anyone holding the key could sign it.
    const approval =
      input.approval.seal === "all zero" ||
      input.approval.seal === "all 0xFF" ||
      input.approval.seal === "tokens waiting"
        ? {
            message: approvalMessage(terms),
            signature: await signer.sign(approvalMessage(terms)),
            signer: signer.address,
          }
        : await signApproval(terms, signer);
    const check = approvalInstruction(approval);
    const data = Uint8Array.from(check.data!);
    // In approvalInstruction's layout: the signature at 48, the key at 16.
    if (input.approval.tampered) data[48 + (data[200] % 64)] ^= 0x01;
    if (input.approval.pastItsData)
      new DataView(data.buffer).setUint16(6, data.length - 16, true);
    if (input.approval.messagePastItsData)
      new DataView(data.buffer).setUint16(12, 0xffff, true);
    // The member's own token account of the deposit's token, paid by their
    // wallet, as prepare builds it (H-11), or what the odd thing puts there.
    const creationOf = async (of: {
      payer: Address;
      owner: Address;
      mint: Address;
    }): Promise<Instruction> =>
      getCreateAssociatedTokenIdempotentInstruction({
        payer: createNoopSigner(of.payer),
        ata: await ataOf(of.mint, of.owner),
        owner: of.owner,
        mint: of.mint,
      });
    const own = { payer: wallet, owner: wallet, mint };
    const creation: Instruction[] =
      input.creation === "none"
        ? []
        : input.creation === "paid by Bench"
          ? [await creationOf({ ...own, payer: payerKey.address })]
          : input.creation === "another wallet's"
            ? [
                await creationOf({
                  ...own,
                  owner:
                    keys[input.member === "other" ? "buyer" : "other"].address,
                }),
              ]
            : input.creation === "another token's"
              ? [
                  await creationOf({
                    ...own,
                    mint: mints[input.mint === "mint1" ? "mint2" : "mint1"],
                  }),
                ]
              : input.creation === "classic"
                ? [{ ...(await creationOf(own)), data: new Uint8Array([0]) }]
                : [await creationOf(own)];
    instructions = [
      ...creation,
      { ...check, data },
      getPresaleDepositInstruction({
        depositor: createNoopSigner(wallet),
        benchPayer: createNoopSigner(payerKey.address),
        global,
        tokenState,
        saleVault,
        ticket,
        amount: input.amount,
      }),
    ];
  } else {
    instructions = [
      getPresaleWithdrawInstruction({
        depositor: createNoopSigner(wallet),
        benchPayer: payerKey.address,
        global,
        tokenState,
        saleVault,
        ticket,
      }),
    ];
  }
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(payerKey.address),
        m
      ),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: addressAt(input.blockhash) as string as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: input.computeUnitLimit,
          loadedAccountsDataSizeLimit: input.loaded,
          ...(input.priorityFee === undefined
            ? {}
            : { priorityFeeLamports: input.priorityFee }),
        },
        m
      )
  );
  const parsed = parseV1(
    Uint8Array.from(
      getBase64Encoder().encode(
        getBase64EncodedWireTransaction(compileTransaction(message))
      )
    )
  );
  if (!parsed.ok)
    throw new Error(`kit wrote what v1-wire can't read: ${parsed.why}`);
  return encodeV1(await resign(parsed.tx, [keys[input.member]]));
}

// ---------------------------------------------------------------- the properties

const survey = createSurvey("trusted-sale relay");
afterAll(() => survey.print());

/**
 * One case: a member's deposit or withdrawal, then `change`, then signed
 * again by the member (or not). The relay must do exactly what the
 * statement says. Returns what went wrong, or null.
 */
async function oneCase(
  input: TransactionOfTheirs,
  change: Change,
  signAgain: boolean
): Promise<string | null> {
  const member = keys[input.member];
  let wire = applyChange(
    await build(input),
    change,
    context(member.address, input.action)
  );
  if (signAgain) {
    const parsed = parseV1(wire);
    wire = parsed.ok
      ? encodeV1(await resign(parsed.tx, [member]))
      : await resignLoosely(wire, member);
  }
  const verdict = await allowed(wire, input.member);
  const { deps, payer, approvals, seen } = bench();
  const outcome = await send(input.member, wire, deps);
  survey.count(verdict.allowed ? `allowed ${verdict.why}` : verdict.why);
  const wrong =
    judge(verdict, outcome, {
      signed: payer.signed.length + approvals.signed.length,
      simulated: seen.simulated.length,
      sent: seen.sent.length,
    }) ??
    (outcome.kind === "accepted"
      ? await sentAsSigned(seen.sent, wire, payerKey.address)
      : null);
  if (!wrong) return null;
  const report = `${wrong}: ${input.member} ${input.action} ${input.mint} (${input.odd}) ${describeChange(change)} signAgain=${signAgain} → statement: ${verdict.allowed ? "allowed" : `refused (${verdict.why})`}; relay: ${describeOutcome(outcome)}`;
  survey.note(
    `${wrong} | ${change.kind} | ${verdict.why} | ${outcome.kind === "refused" ? outcome.code : outcome.kind}`,
    report
  );
  return SURVEY ? null : report;
}

/** Cases of each kind of change, by default: 48 cases of change, 960 in all. */
const RUNS_PER_KIND = 20;

describe("the trusted-sale relay, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `a member's deposit or withdrawal, then ${kind}, signed again: Bench signs exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(
            transactionOfTheirs,
            arbitrary,
            fc.constant(true),
            async (input, change, signAgain) => {
              const wrong = await oneCase(input, change, signAgain);
              if (wrong) throw new Error(wrong);
            }
          ),
          propertyOptions(RUNS_PER_KIND)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }

  test(
    "a member's deposit or withdrawal, changed in any way and not signed again: the member's signature no longer matches, so nothing changed may be signed",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          transactionOfTheirs,
          // Any change, and often one in the signatures alone, which leaves
          // the message as it was: then only the signature check refuses.
          changeArbitrary({ signatureSlot: 30 }),
          async (input, change) => {
            const wrong = await oneCase(input, change, false);
            if (wrong) throw new Error(wrong);
          }
        ),
        propertyOptions(200)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the statement allows what Bench's own prepare would build for a connected member",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          transactionOfTheirs.filter((input) => input.odd === "nothing"),
          async (input) => {
            const wire = await build(input);
            expect(await allowed(wire, "buyer")).toEqual({
              allowed: true,
              why: input.action,
            });
            const { deps } = bench();
            expect((await send("buyer", wire, deps)).kind).toBe("accepted");
          }
        ),
        propertyOptions(40)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  for (const odd of ODD) {
    test(
      `what a member builds with ${odd}, unchanged: relayed exactly when the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(transactions(fc.constant(odd)), async (input) => {
            const wrong = await oneCase(input, { kind: "none" }, true);
            if (wrong) throw new Error(wrong);
          }),
          propertyOptions(12)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }
});
