/**
 * 26-squads-devnet-handover
 *
 * The dress rehearsal on devnet: the admin role of Bench's devnet settings
 * handed to the vault of a Squads multisig and back. The two halves that
 * are the vault's (it confirms; it names the old admin again) are printed
 * by scripts/set-admin.ts with `--squads <vault>` and run through devnet's
 * Squads v4 program, the same program as mainnet's, by a multisig this
 * script makes there: 2 of 3, its members' keys in spike/.keys/. When it
 * ends, devnet's admin is the key it was, with nobody waiting: nothing on
 * devnet has changed but the multisig's own accounts.
 *
 * Script 25 runs the whole go-live on a local copy of mainnet; this one
 * shows the same printed transactions landing on a live cluster, on Bench's
 * own devnet deployment. Neither shows the Squads app's import screen.
 *
 *   RPC_URL=<devnet's RPC> npx ts-node scripts/26-squads-devnet-handover.ts
 *
 * Needs `bun` on the PATH (or BUN) and devnet's admin key file
 * (anchor/keys/bench-devnet-upgrade-authority-keypair.json, or
 * DEVNET_ADMIN_KEYPAIR). It moves 0.3 devnet SOL from that key to the first
 * member and 0.01 to the vault where they hold less. If a run stops while
 * the vault is the admin, the next run takes it from there: the members'
 * keys are kept.
 */
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { KEYS_DIR, RPC_URL, SPIKE_DIR, connectDevnet } from "../lib/env";
import { Report, run } from "../lib/report";
import {
  importedInstructions,
  sendAndRead,
  squadsDocument,
  throughSquads,
} from "../lib/squads";

const REPO = path.resolve(SPIKE_DIR, "..");
const BENCH = new PublicKey("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");
const ADMIN_KEYPAIR =
  process.env.DEVNET_ADMIN_KEYPAIR ??
  path.join(REPO, "anchor/keys/bench-devnet-upgrade-authority-keypair.json");
const BUN = process.env.BUN ?? "bun";
const NOBODY = PublicKey.default;

const readKey = (file: string) =>
  Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
/** A key of this script's own in spike/.keys/, made once and kept. */
function ownKey(name: string): Keypair {
  const file = path.join(KEYS_DIR, `squads-${name}-keypair.json`);
  if (fs.existsSync(file)) return readKey(file);
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const made = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify([...made.secretKey]), {
    mode: 0o600,
    flag: "wx",
  });
  return made;
}

async function main() {
  const report = new Report("26-squads-devnet-handover");
  const connection = await connectDevnet();
  const admin = readKey(ADMIN_KEYPAIR);
  const members = ["member-1", "member-2", "member-3"].map(ownKey);
  const [member1, member2] = members;
  const createKey = ownKey("create-key");
  const [multisigPda] = multisig.getMultisigPda({
    createKey: createKey.publicKey,
  });
  const [vault] = multisig.getVaultPda({ multisigPda, index: 0 });
  const [global] = PublicKey.findProgramAddressSync(
    [Buffer.from("global")],
    BENCH
  );
  /** The settings' admin and whoever is named to take the role (bytes 8..40 and 313..345 of the account). */
  const roles = async () => {
    const found = (await connection.getAccountInfo(global))!;
    return {
      admin: new PublicKey(found.data.subarray(8, 40)),
      pending: new PublicKey(found.data.subarray(313, 345)),
    };
  };
  /** An admin script, run from the repository root: the RPC's URL is its argument and is never printed here. */
  const adminScript = (args: string[]) => {
    const done = spawnSync(BUN, ["scripts/set-admin.ts", RPC_URL, ...args], {
      cwd: REPO,
      encoding: "utf8",
    });
    return { code: done.status, stdout: done.stdout ?? "" };
  };
  const pay = async (to: PublicKey, sol: number, least: number) => {
    if ((await connection.getBalance(to)) >= least * LAMPORTS_PER_SOL) return;
    await sendAndRead(
      connection,
      "devnet SOL",
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: admin.publicKey,
          toPubkey: to,
          lamports: sol * LAMPORTS_PER_SOL,
        })
      ),
      [admin]
    );
  };

  // ------------------------------------------------------------ the multisig
  await pay(member1.publicKey, 0.3, 0.15);
  if (!(await connection.getAccountInfo(multisigPda))) {
    const [programConfig] = multisig.getProgramConfigPda({});
    const config = await multisig.accounts.ProgramConfig.fromAccountAddress(
      connection,
      programConfig
    );
    const made = await sendAndRead(
      connection,
      "multisig",
      new Transaction().add(
        multisig.instructions.multisigCreateV2({
          createKey: createKey.publicKey,
          creator: member1.publicKey,
          multisigPda,
          configAuthority: null,
          timeLock: 0,
          threshold: 2,
          members: members.map((member) => ({
            key: member.publicKey,
            permissions: multisig.types.Permissions.all(),
          })),
          treasury: config.treasury,
          rentCollector: null,
        })
      ),
      [member1, createKey]
    );
    report.check(
      "multisig",
      "made on devnet",
      !made.err,
      made.err ? made.logs.slice(-3).join(" | ") : made.signature
    );
  }
  const squad = await multisig.accounts.Multisig.fromAccountAddress(
    connection,
    multisigPda
  );
  report.check(
    "multisig",
    "two of three, no time lock, no authority over it but its members",
    squad.threshold === 2 &&
      squad.members.length === 3 &&
      squad.timeLock === 0 &&
      squad.configAuthority.equals(NOBODY),
    `multisig ${multisigPda.toBase58()}, vault ${vault.toBase58()}`
  );
  await pay(vault, 0.01, 0.005);

  /** One half that is the vault's: its script's printed transaction, through Squads with two of three. */
  const vaultHalf = async (what: string, args: string[]) => {
    const printed = adminScript(args);
    if (printed.code !== 0)
      return report.check("handover", what, false, "the script refused");
    const document = squadsDocument(printed.stdout);
    const ran = await throughSquads(connection, {
      multisigPda,
      vault,
      creator: member1,
      approvers: [member1, member2],
      instructions: importedInstructions(document, vault),
    });
    return report.check(
      "handover",
      what,
      ran.executed,
      ran.executed
        ? `${document.action}: Squads transaction ${ran.transactionIndex}, executed in ${ran.steps[2].signature}`
        : `${document.action}: ${ran.status}; ${ran.steps[ran.steps.length - 1].logs.slice(-4).join(" | ")}`,
      {
        action: document.action,
        signatures: ran.steps.map(({ label, signature }) => ({
          label,
          signature,
        })),
      }
    );
  };

  // ------------------------------------------------------------ there
  let now = await roles();
  if (now.admin.equals(admin.publicKey)) {
    report.check(
      "handover",
      "before: devnet's admin is its own key, nobody waiting",
      now.pending.equals(NOBODY),
      now.admin.toBase58()
    );
    const named = adminScript([ADMIN_KEYPAIR, "--name", vault.toBase58()]);
    now = await roles();
    report.check(
      "handover",
      "the admin names the vault",
      named.code === 0 && now.pending.equals(vault),
      "the vault is named and waiting"
    );
    await vaultHalf("the vault confirms through Squads", [
      "--confirm",
      "--squads",
      vault.toBase58(),
    ]);
    now = await roles();
    report.check(
      "handover",
      "the vault is devnet's admin",
      now.admin.equals(vault) && now.pending.equals(NOBODY),
      now.admin.toBase58()
    );
  } else if (now.admin.equals(vault)) {
    report.info(
      "handover",
      "an earlier run stopped here",
      "the vault is the admin: this run hands the role back"
    );
  } else {
    throw new Error("Devnet's admin is neither its key nor this vault.");
  }

  // ------------------------------------------------------------ and back
  if (!now.pending.equals(admin.publicKey))
    await vaultHalf("the vault names the old admin through Squads", [
      "--squads",
      vault.toBase58(),
      "--name",
      admin.publicKey.toBase58(),
    ]);
  const back = adminScript(["--confirm", ADMIN_KEYPAIR]);
  now = await roles();
  report.check(
    "handover",
    "the old admin confirms: devnet's admin is its own key again, nobody waiting",
    back.code === 0 &&
      now.admin.equals(admin.publicKey) &&
      now.pending.equals(NOBODY),
    now.admin.toBase58()
  );
  report.finish({
    multisig: multisigPda.toBase58(),
    vault: vault.toBase58(),
    members: members.map((member) => member.publicKey.toBase58()),
  });
}

run(main);
