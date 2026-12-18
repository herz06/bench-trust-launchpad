/**
 * Hands the program's upgrade to a multisig: the upgradeable loader's
 * `upgrade` instruction as a transaction for the Squads app. On mainnet
 * the program's upgrade authority is the vault of a Squads multisig, an
 * address no key file can sign for (docs/development.md, Going to mainnet,
 * item 4).
 *
 * Before it, any wallet that holds the buffer's rent writes the build into
 * a buffer and hands the buffer to the vault:
 *
 *   solana program write-buffer <bench.so> --keypair <deployer.json> --url <rpc-url> --use-rpc
 *   solana program set-buffer-authority <buffer> --new-buffer-authority <vault address> --keypair <deployer.json> --url <rpc-url>
 *
 * Then, with the SHA-256 of the build that was tested and reviewed (what
 * `sha256sum` prints for its file, and the Verifiable build for its own):
 *
 *   bun scripts/upgrade-program.ts <rpc-url> --squads <vault address> <buffer address> <wallet the SOL comes back to> <the build's SHA-256>
 *
 * It reads no key file and sends nothing. It reads the buffer from the
 * chain and refuses unless:
 * - the vault is the program's upgrade authority, and the buffer's
 *   authority too (the loader takes no other buffer);
 * - the buffer holds that build, byte for byte: its bytes are hashed here,
 *   so nobody has to dump and compare them by hand;
 * - the build fits: through a multisig the program's account can grow by
 *   10,240 bytes in one upgrade and no more. This script's own simulation
 *   can't see that limit, since it runs the upgrade without the multisig
 *   around it (scripts/lib/program-upgrade.ts);
 * - the SOL comes back to a wallet that is on the cluster already. The
 *   upgrade empties the buffer and takes what the program's account holds
 *   above its rent minimum, and pays both to the account it names.
 * Then it says what will happen (the build, the program's account before
 * and after, the SOL that comes back and where to), simulates the upgrade,
 * and prints it as a transaction for the Squads app
 * (scripts/lib/squads-export.ts). The program changes only once the
 * multisig has sent it; afterwards `solana program dump <program> <file>`
 * and `sha256sum <file>` read it back.
 *
 * What it says of the program's account after the upgrade holds where the
 * loader sets the account to the build's size (SIMD-0433: mainnet and
 * devnet since 2026-12).
 *
 * `--program <address>`, at the end, names another program than Bench's:
 * for a rehearsal with a throwaway program.
 *
 * There is no key mode: with a key file the Solana CLI upgrades by itself
 * (`solana program deploy <bench.so> --program-id <program> --upgrade-authority <key.json>`).
 */
import { createSolanaRpc, getBase64Encoder, isAddress } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../app/generated/bench";
import {
  bufferProblem,
  buildOf,
  buildProblem,
  comesBack,
  growthProblem,
  isSha256,
  PROGRAM_DATA_HEADER,
  sha256Of,
  solOf,
  spillProblem,
  UPGRADE_PURPOSE,
  upgradeInstruction,
} from "./lib/program-upgrade";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import {
  asked,
  findProgramDataAddress,
  printForSquads,
  requireAdminArgument,
  upgradeAuthorityProblem,
} from "./lib/squads-export";

const USAGE =
  "usage: bun scripts/upgrade-program.ts <rpc-url> --squads <vault address> <buffer address> <wallet the SOL comes back to> <the build's SHA-256> [--program <program address>]";

const PROGRAM_FLAG = "--program";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
if (who?.mode === "key") {
  console.error(
    "this script is for a multisig's vault alone: with a key file the Solana CLI upgrades by itself (solana program deploy <bench.so> --program-id <program> --upgrade-authority <key.json>)\n" +
      USAGE
  );
  process.exit(1);
}
const [buffer, spill, sha256, flag, named, ...more] = who?.rest ?? [];
if (
  !rpcUrl ||
  !who ||
  !buffer ||
  !spill ||
  !sha256 ||
  (flag !== undefined && (flag !== PROGRAM_FLAG || !named)) ||
  more.length > 0
) {
  console.error(USAGE);
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
const program = named ?? BENCH_PROGRAM_ADDRESS;
if (!isAddress(buffer) || !isAddress(spill) || !isAddress(program)) {
  console.error(
    "the buffer, the wallet the SOL comes back to and the program must be Solana addresses"
  );
  process.exit(1);
}
if (!isSha256(sha256)) {
  console.error(
    "the build's SHA-256 must be 64 hex digits, as sha256sum prints it for the build's file"
  );
  process.exit(1);
}
const { vault } = who;

const rpc = createSolanaRpc(rpcUrl);
const bytesOf = (data: readonly [string, string]) =>
  getBase64Encoder().encode(data[0]);

// The program: the vault is its upgrade authority.
const programData = await findProgramDataAddress(program);
const { value: programDataAccount } = await asked(
  "the program's ProgramData account",
  () =>
    rpc
      .getAccountInfo(programData, {
        encoding: "base64",
        // Its head only: the program's own bytes follow it.
        dataSlice: { offset: 0, length: PROGRAM_DATA_HEADER },
      })
      .send()
);
const authorityProblem = upgradeAuthorityProblem(
  programDataAccount ? bytesOf(programDataAccount.data) : null,
  vault,
  UPGRADE_PURPOSE
);
if (authorityProblem || !programDataAccount)
  throw new Error(authorityProblem ?? "the program isn't on this cluster");

// The buffer: the vault's, and the build in it is the one named.
const { value: bufferAccount } = await asked("the buffer", () =>
  rpc.getAccountInfo(buffer, { encoding: "base64" }).send()
);
const held = bufferAccount
  ? { owner: bufferAccount.owner, data: bytesOf(bufferAccount.data) }
  : null;
const refusal = bufferProblem(held, vault);
if (refusal || !held || !bufferAccount)
  throw new Error(refusal ?? "the buffer can't be read");
const build = buildOf(held);
const otherBuild = buildProblem(build, sha256);
if (otherBuild) throw new Error(otherBuild);

// The build fits through a multisig.
const accountBytes = Number(programDataAccount.space);
const tooLong = growthProblem({
  accountBytes,
  buildBytes: build.length,
  program,
});
if (tooLong) throw new Error(tooLong);

// The SOL comes back to a wallet.
const { value: spillAccount } = await asked(
  "the wallet the SOL comes back to",
  () =>
    rpc
      .getAccountInfo(spill, {
        encoding: "base64",
        dataSlice: { offset: 0, length: 0 },
      })
      .send()
);
const wrongWallet = spillProblem({
  spill,
  account: spillAccount
    ? { owner: spillAccount.owner, lamports: spillAccount.lamports }
    : null,
  program,
  programData,
  buffer,
});
if (wrongWallet) throw new Error(wrongWallet);

const bytesAfter = PROGRAM_DATA_HEADER + build.length;
const rentMinimumAfter = await asked("the rent minimum", () =>
  rpc.getMinimumBalanceForRentExemption(BigInt(bytesAfter)).send()
);
const back = comesBack({
  bufferLamports: bufferAccount.lamports,
  programDataLamports: programDataAccount.lamports,
  rentMinimumAfter,
});
if (back === null)
  throw new Error(
    `the buffer and the program's account hold ${solOf(bufferAccount.lamports + programDataAccount.lamports)} SOL together, less than the ${solOf(rentMinimumAfter)} SOL the program's account needs at the build's size: the loader refuses the upgrade`
  );

// What the upgrade does, before the node is asked to simulate it.
console.log(
  JSON.stringify(
    {
      preparing: "upgrade",
      program,
      programData,
      buffer,
      build: { bytes: build.length, sha256: sha256Of(build) },
      programAccount: {
        bytesNow: accountBytes,
        bytesAfter,
        solNow: solOf(programDataAccount.lamports),
        solAfter: solOf(rentMinimumAfter),
      },
      comesBack: { to: spill, sol: solOf(back) },
    },
    null,
    2
  )
);

await printForSquads(rpc, {
  action: "upgrade",
  vault,
  instructions: [
    upgradeInstruction({
      program,
      programData,
      buffer,
      spill,
      authority: vault,
    }),
  ],
});
