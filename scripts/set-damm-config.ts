/**
 * Sets Bench's dedicated DAMM v2 config in the global settings
 * (`set_damm_config`, signed by the admin): the config every launch creates
 * its pool through (docs/creator-withdrawal-model.md, Token creation, rule 9).
 * Its pool creator authority must be this program's PDA `["damm_pool_creator"]`,
 * so only Bench's program can create pools with it, and it must be a dynamic
 * config, the kind the launch creates its pool through. The script checks both
 * before sending, and the program checks them again.
 *
 *   bun scripts/set-damm-config.ts <rpc-url> <admin-keypair.json> <config address>
 *   bun scripts/set-damm-config.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json \
 *     63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 */
import {
  createSolanaRpc,
  getAddressDecoder,
  getBase64Encoder,
  isAddress,
  type Address,
} from "@solana/kit";
import {
  findPoolCreatorPda,
  getSetDammConfigInstructionAsync,
} from "../app/generated/bench";
import {
  launchSettings,
  loadKeypair,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";

/** Meteora DAMM v2. */
const DAMM_V2_PROGRAM =
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG" as Address;

const [rpcUrl, keypairPath, config] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !config) {
  console.error(
    "usage: bun scripts/set-damm-config.ts <rpc-url> <admin-keypair.json> <config address>"
  );
  process.exit(1);
}
if (!isAddress(config)) {
  console.error("the config must be a Solana address");
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);

// The same checks the program makes, for a clear message up front.
const { value: account } = await rpc
  .getAccountInfo(config, { encoding: "base64" })
  .send();
if (!account) throw new Error("the config account doesn't exist");
if (account.owner !== DAMM_V2_PROGRAM)
  throw new Error("the config isn't an account of DAMM v2");
const data = getBase64Encoder().encode(account.data[0]);
const [poolCreator] = await findPoolCreatorPda();
if (
  data.length < 72 ||
  getAddressDecoder().decode(data.subarray(40, 72)) !== poolCreator
)
  throw new Error(
    `the config's pool creator authority isn't this program's PDA ${poolCreator}`
  );
// Byte 202 is the config's kind: 0 static, 1 dynamic.
if (data.length <= 202 || data[202] !== 1)
  throw new Error(
    "the config isn't a dynamic one: the launch can only create its pool through a dynamic config"
  );

const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getSetDammConfigInstructionAsync({ admin, dammConfig: config })
);
console.log(
  JSON.stringify(
    {
      action: "set_damm_config",
      signature,
      global: before.address,
      poolCreator,
      previousDammConfig: launchSettings(before.data).dammConfig,
      ...launchSettings(await readGlobal(rpc)),
    },
    null,
    2
  )
);
