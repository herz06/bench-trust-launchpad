/**
 * 25-squads-rehearsal
 *
 * The go-live's deploy and settings, rehearsed on a local copy of mainnet
 * with the real Squads v4 program, Bench's real multisig account and its
 * real vault address. Only the keys are stand-ins, made here and gone when
 * the script ends: the multisig's three members (written into the copy's
 * multisig account with `surfnet_setAccount`, so the real vault signs
 * through the real program), a deployer, Bench's payer and approval key.
 *
 * The chain is a fresh local Surfpool fork of mainnet (RPC_URL; any address
 * but this machine's, and any chain that doesn't answer with mainnet's
 * genesis hash, is refused): nothing here can reach mainnet.
 *
 * In the order of go-live day:
 * 1. the audited build deployed at Bench's program address with the real
 *    `solana program deploy`, read back byte for byte, and its upgrade
 *    authority handed to the vault;
 * 2. every setting, each as the transaction its admin script prints with
 *    `--squads <vault>` (scripts/lib/squads-export.ts), taken in the way
 *    the Squads app's "Import base58 encoded tx" takes it and run through
 *    the Squads program: a vault transaction, its proposal, two of three
 *    approvals, the execution. One approval alone must be refused;
 * 3. the settings read back (scripts/checks/settings.ts) before launches
 *    open and after, and that script's mainnet form refusing the copy;
 * 4. the admin's handover there and back, the emergency plan's two
 *    transactions there and back, and an upgrade of the program signed by
 *    the vault.
 *
 * What it doesn't show: the Squads app's own import screen and the real
 * signers (the dress rehearsal on devnet), the real server keys, and
 * mainnet's live conditions for the deploy. A token's whole life on the
 * same copy is the DLMM Pro end-to-end suite, run after this script
 * (README, script 25).
 *
 *   surfpool start --network mainnet --port 8897 --ws-port 8898 --ci --daemon --no-deploy \
 *     --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj
 *   RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/25-squads-rehearsal.ts
 *
 * Needs `solana` and `bun` on the PATH (or SOLANA and BUN), the build at
 * anchor/target/deploy/bench.so (or BENCH_PROGRAM_SO) and the program's key
 * file (anchor/keys/bench-devnet-program-keypair.json, or
 * BENCH_PROGRAM_KEYPAIR), which names the program address and is used on
 * the copy only.
 */
import { spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import {
  MAINNET_GENESIS_HASH,
  RPC_URL,
  SPIKE_DIR,
  isLocalRpcUrl,
} from "../lib/env";
import { Report, run } from "../lib/report";
import {
  confirmed as settled,
  importedInstructions,
  squadsDocument,
  throughSquads as runThroughSquads,
  type Printed,
} from "../lib/squads";

const REPO = path.resolve(SPIKE_DIR, "..");
const BENCH = new PublicKey("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");
/** Bench's Squads v4 multisig on mainnet, and its vault 0: the admin, the upgrade authority and the treasury. */
const MULTISIG = new PublicKey("89EE357A87e1Z36q5TPuBCDae4HrCkJ6g6kTBivLiHW2");
const VAULT = new PublicKey("8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** The audited build (docs/audit.md). */
const AUDITED_SHA256 =
  "945a513291a94b5bdd4bcbd04e73a2ed743daa94cad48390490bdd418dc6034f";
const PROGRAM_SO =
  process.env.BENCH_PROGRAM_SO ??
  path.join(REPO, "anchor/target/deploy/bench.so");
const PROGRAM_KEYPAIR =
  process.env.BENCH_PROGRAM_KEYPAIR ??
  path.join(REPO, "anchor/keys/bench-devnet-program-keypair.json");
const SOLANA = process.env.SOLANA ?? "solana";
const BUN = process.env.BUN ?? "bun";
const ORIGIN = "https://bench.markets";
/** The template of go-live: 100 SOL at tick spacing 32. */
const TEMPLATE = ["100", "32"];

const sol = (lamports: number) => lamports / LAMPORTS_PER_SOL;

async function main() {
  const report = new Report("25-squads-rehearsal");
  if (!isLocalRpcUrl(RPC_URL))
    throw new Error("RPC_URL must be a chain on this machine.");
  const connection = new Connection(RPC_URL, "confirmed");
  if ((await connection.getGenesisHash()) !== MAINNET_GENESIS_HASH)
    throw new Error("The chain at RPC_URL isn't a copy of mainnet.");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-rehearsal-"));
  const keyFile = (name: string, keypair: Keypair) => {
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify([...keypair.secretKey]), {
      mode: 0o600,
    });
    return file;
  };
  /** A command, run from the repository root: its exit code and what it printed. */
  const sh = (
    command: string,
    args: string[],
    env: Record<string, string> = {}
  ) => {
    const done = spawnSync(command, args, {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      code: done.status,
      stdout: done.stdout ?? "",
      stderr: done.stderr ?? "",
    };
  };
  const call = async (method: string, params: unknown[]) => {
    const response = await fetch(RPC_URL, {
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
  };
  const confirmed = (signature: string) => settled(connection, signature);
  const fund = async (key: PublicKey, amount: number) => {
    await confirmed(
      await connection.requestAirdrop(key, amount * LAMPORTS_PER_SOL)
    );
  };

  try {
    // ---------------------------------------------------------- the copy
    report.check(
      "copy",
      "Bench's program address holds nothing yet, as on mainnet",
      (await connection.getAccountInfo(BENCH)) === null,
      BENCH.toBase58()
    );
    report.check(
      "copy",
      "Squads v4 is there",
      (await connection.getAccountInfo(multisig.PROGRAM_ID))?.executable ===
        true,
      multisig.PROGRAM_ID.toBase58()
    );
    const [vault0] = multisig.getVaultPda({ multisigPda: MULTISIG, index: 0 });
    report.check(
      "copy",
      "the vault is vault 0 of the multisig",
      vault0.equals(VAULT),
      VAULT.toBase58()
    );
    const real = await multisig.accounts.Multisig.fromAccountAddress(
      connection,
      MULTISIG
    );
    report.info(
      "copy",
      "the multisig as mainnet has it",
      `${real.threshold} of ${real.members.length}, time lock ${real.timeLock}, ${real.transactionIndex.toString()} transactions so far`
    );

    // Three stand-in members in the real ones' place, in key order as Squads keeps and looks them up.
    const byKey = (a: PublicKey, b: PublicKey) =>
      Buffer.compare(a.toBuffer(), b.toBuffer());
    const members = [
      Keypair.generate(),
      Keypair.generate(),
      Keypair.generate(),
    ].sort((a, b) => byKey(a.publicKey, b.publicKey));
    const account = (await connection.getAccountInfo(MULTISIG))!;
    const data = Buffer.from(account.data);
    real.members.forEach((member, i) => {
      const at = data.indexOf(member.key.toBuffer());
      if (at < 0 || data.indexOf(member.key.toBuffer(), at + 1) >= 0)
        throw new Error("A member's key isn't in the account exactly once.");
      members[i].publicKey.toBuffer().copy(data, at);
    });
    await call("surfnet_setAccount", [
      MULTISIG.toBase58(),
      {
        lamports: account.lamports,
        data: data.toString("hex"),
        owner: account.owner.toBase58(),
        executable: false,
      },
    ]);
    const copy = await multisig.accounts.Multisig.fromAccountAddress(
      connection,
      MULTISIG
    );
    report.check(
      "copy",
      "stand-in members in the real multisig, its threshold and permissions kept",
      copy.threshold === real.threshold &&
        copy.members.length === real.members.length &&
        copy.members.every(
          (member, i) =>
            member.key.equals(members[i].publicKey) &&
            member.permissions.mask === real.members[i].permissions.mask
        ),
      `${copy.threshold} of ${copy.members.length}`
    );
    const [member1, member2] = members;
    const deployer = Keypair.generate();
    const payer = Keypair.generate();
    const approval = Keypair.generate();
    const otherApproval = Keypair.generate();
    const tempAdmin = Keypair.generate();
    await fund(member1.publicKey, 20);
    await fund(member2.publicKey, 2);
    await fund(deployer.publicKey, 20);
    await fund(payer.publicKey, 5);
    await fund(tempAdmin.publicKey, 2);
    const deployerFile = keyFile("deployer", deployer);
    const payerFile = keyFile("payer", payer);
    const tempAdminFile = keyFile("temp-admin", tempAdmin);
    const vaultBefore = await connection.getBalance(VAULT);
    const memberBefore = await connection.getBalance(member1.publicKey);

    // ---------------------------------------------------------- the deploy
    const build = fs.readFileSync(PROGRAM_SO);
    report.check(
      "deploy",
      "the build is the audited one",
      crypto.createHash("sha256").update(build).digest("hex") ===
        AUDITED_SHA256,
      `${build.length} bytes`
    );
    const deployerBefore = await connection.getBalance(deployer.publicKey);
    const started = Date.now();
    const deploy = sh(SOLANA, [
      "program",
      "deploy",
      PROGRAM_SO,
      "--program-id",
      PROGRAM_KEYPAIR,
      "--keypair",
      deployerFile,
      "--upgrade-authority",
      deployerFile,
      "--url",
      RPC_URL,
      "--commitment",
      "confirmed",
      "--use-rpc",
    ]);
    const deployCost =
      deployerBefore - (await connection.getBalance(deployer.publicKey));
    report.check(
      "deploy",
      "solana program deploy, with the program's key file",
      deploy.code === 0,
      `${Math.round((Date.now() - started) / 1000)} s, ${sol(deployCost)} SOL from the deployer`,
      { lamports: deployCost }
    );
    const [programData] = PublicKey.findProgramAddressSync(
      [BENCH.toBuffer()],
      LOADER
    );
    /** The program data account: a 45-byte header (tag, slot, the authority's option and key), then the program. */
    const deployed = async () => {
      const found = (await connection.getAccountInfo(programData))!;
      return {
        authority: new PublicKey(found.data.subarray(13, 45)),
        slot: found.data.readBigUInt64LE(4),
        program: found.data.subarray(45),
        lamports: found.lamports,
      };
    };
    let now = await deployed();
    report.check(
      "deploy",
      "read back, the program is the build byte for byte",
      Buffer.from(now.program).equals(build),
      `${now.program.length} bytes, ${sol(now.lamports)} SOL of rent in the program`
    );
    const handOver = sh(SOLANA, [
      "program",
      "set-upgrade-authority",
      BENCH.toBase58(),
      "--new-upgrade-authority",
      VAULT.toBase58(),
      "--skip-new-upgrade-authority-signer-check",
      "--keypair",
      deployerFile,
      "--url",
      RPC_URL,
    ]);
    now = await deployed();
    report.check(
      "deploy",
      "the upgrade authority handed to the vault",
      handOver.code === 0 && now.authority.equals(VAULT),
      now.authority.toBase58()
    );

    // ---------------------------------------------------------- through Squads
    const imported = (printed: Printed) => importedInstructions(printed, VAULT);
    /** Through Squads as the first member, with `approvals` of the three approving. */
    const throughSquads = (
      instructions: TransactionInstruction[],
      approvals: 1 | 2 = 2
    ) =>
      runThroughSquads(connection, {
        multisigPda: MULTISIG,
        vault: VAULT,
        creator: member1,
        approvers: approvals === 2 ? [member1, member2] : [member1],
        instructions,
      });
    const adminScript = (args: string[]) => sh(BUN, args);
    /** One setting: its script's printed transaction, through Squads with two of three. */
    const setting = async (what: string, args: string[]) => {
      const printed = adminScript(args);
      if (printed.code !== 0) {
        report.check(
          "squads",
          what,
          false,
          `the script refused: ${(printed.stderr || printed.stdout).trim().split("\n")[0]}`
        );
        return false;
      }
      const document = squadsDocument(printed.stdout);
      const ran = await throughSquads(imported(document));
      const [create, , execute] = ran.steps;
      return report.check(
        "squads",
        what,
        ran.executed,
        ran.executed
          ? `${document.action}: Squads transaction ${ran.transactionIndex}, ${create.bytes} bytes to create, ${execute.bytes} bytes and ${execute.units} units to execute`
          : `${document.action}: ${ran.status}; ${ran.steps[ran.steps.length - 1].logs.slice(-4).join(" | ")}`,
        {
          action: document.action,
          transaction: ran.transactionIndex,
          steps: ran.steps.map(({ label, bytes, units }) => ({
            label,
            bytes,
            units,
          })),
        }
      );
    };
    const squadsArgs = (script: string, ...rest: string[]) => [
      `scripts/${script}`,
      RPC_URL,
      "--squads",
      VAULT.toBase58(),
      ...rest,
    ];
    /** The settings' read-back on the copy: every check must pass. */
    const readBack = (what: string, launches: "open" | "closed") => {
      const ran = sh(
        BUN,
        [
          "scripts/checks/settings.ts",
          "--local",
          "--admin",
          VAULT.toBase58(),
          "--payer",
          payer.publicKey.toBase58(),
          "--approval",
          approval.publicKey.toBase58(),
          "--treasury",
          VAULT.toBase58(),
          "--origin",
          ORIGIN,
          "--launches",
          launches,
          "--frozen",
          "yes",
          "--template",
          TEMPLATE.join(" "),
        ],
        { SOLANA_RPC_URL: RPC_URL }
      );
      const lines = ran.stdout.trim().split("\n");
      report.check(
        "read-back",
        what,
        ran.code === 0 && lines[lines.length - 1] === "every check passed",
        `${lines.filter((line) => line.startsWith("ok")).length} checks pass${ran.code === 0 ? "" : `; ${lines.filter((line) => line.startsWith("FAIL")).join("; ")}`}`
      );
    };

    await setting(
      "the settings made by the vault, the site address with them",
      squadsArgs("init-global.ts", ORIGIN)
    );
    // The threshold holds on the copy: one approval executes nothing.
    {
      const printed = adminScript(
        squadsArgs("set-bench-payer.ts", payer.publicKey.toBase58())
      );
      const ran = await throughSquads(
        imported(squadsDocument(printed.stdout)),
        1
      );
      report.check(
        "squads",
        "one approval of three executes nothing",
        !ran.executed && ran.status === "Active" && !!ran.steps[2].err,
        `the proposal stays ${ran.status}; Squads refused the execution`
      );
    }
    await setting(
      "the payer named",
      squadsArgs("set-bench-payer.ts", payer.publicKey.toBase58())
    );
    {
      const ran = adminScript([
        "scripts/set-bench-payer.ts",
        RPC_URL,
        "--confirm",
        payerFile,
      ]);
      report.check(
        "squads",
        "the payer confirms with its own key (no Squads form)",
        ran.code === 0,
        ran.code === 0
          ? "bench_payer is the stand-in"
          : ran.stderr.trim().split("\n")[0]
      );
    }
    await setting(
      "the approval key",
      squadsArgs("set-approval-signer.ts", approval.publicKey.toBase58())
    );
    await setting(
      "the treasury: the vault itself",
      squadsArgs("set-treasury.ts", VAULT.toBase58())
    );
    {
      const ran = adminScript([
        "scripts/create-referral-account.ts",
        RPC_URL,
        payerFile,
      ]);
      report.check(
        "squads",
        "the treasury's wrapped-SOL account, made by any payer",
        ran.code === 0,
        ran.code === 0 ? "in place" : ran.stderr.trim().split("\n")[0]
      );
    }
    await setting(
      "the template and its freeze, one transaction",
      squadsArgs(
        "set-dlmm-template.ts",
        ...TEMPLATE,
        "--freeze",
        "--irreversible"
      )
    );
    readBack("before launches open", "closed");
    await setting(
      "launches opened",
      squadsArgs("open-launches.ts", "--irreversible")
    );
    readBack("after", "open");
    {
      // The read-back's mainnet form must not take the copy for mainnet.
      const ran = sh(BUN, ["scripts/checks/settings.ts", "--mainnet"], {
        MAINNET_RPC_URL: RPC_URL,
      });
      report.check(
        "read-back",
        "its mainnet form refuses the copy",
        ran.code === 2 && ran.stdout === "",
        ran.stderr.trim()
      );
    }

    // ---------------------------------------------------------- the handover, the emergency plan
    await setting(
      "handover: the vault names another admin",
      squadsArgs("set-admin.ts", "--name", tempAdmin.publicKey.toBase58())
    );
    const confirms = adminScript([
      "scripts/set-admin.ts",
      RPC_URL,
      "--confirm",
      tempAdminFile,
    ]);
    const namesBack = adminScript([
      "scripts/set-admin.ts",
      RPC_URL,
      tempAdminFile,
      "--name",
      VAULT.toBase58(),
    ]);
    report.check(
      "squads",
      "handover: that admin confirms with its key, and names the vault",
      confirms.code === 0 && namesBack.code === 0,
      "the vault is named and waiting"
    );
    await setting("handover: the vault confirms", [
      "scripts/set-admin.ts",
      RPC_URL,
      "--confirm",
      "--squads",
      VAULT.toBase58(),
    ]);
    await setting(
      "emergency plan: the site address moved",
      squadsArgs("init-global.ts", "https://emergency.bench.markets")
    );
    await setting(
      "emergency plan: and back",
      squadsArgs("init-global.ts", ORIGIN)
    );
    await setting(
      "emergency plan: the approval key replaced",
      squadsArgs("set-approval-signer.ts", otherApproval.publicKey.toBase58())
    );
    await setting(
      "emergency plan: and back",
      squadsArgs("set-approval-signer.ts", approval.publicKey.toBase58())
    );
    readBack("after the handover and the emergency plan", "open");

    // ---------------------------------------------------------- an upgrade, signed by the vault
    const written = sh(SOLANA, [
      "program",
      "write-buffer",
      PROGRAM_SO,
      "--keypair",
      deployerFile,
      "--url",
      RPC_URL,
      "--use-rpc",
    ]);
    const buffer = /Buffer: ([1-9A-HJ-NP-Za-km-z]+)/.exec(written.stdout)?.[1];
    if (written.code !== 0 || !buffer) {
      report.check(
        "upgrade",
        "the build in a buffer",
        false,
        written.stderr.trim().split("\n")[0]
      );
    } else {
      const named = sh(SOLANA, [
        "program",
        "set-buffer-authority",
        buffer,
        "--new-buffer-authority",
        VAULT.toBase58(),
        "--keypair",
        deployerFile,
        "--url",
        RPC_URL,
      ]);
      // UpgradeableLoaderInstruction::Upgrade is variant 3 and has no fields.
      const upgrade = new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: programData, isSigner: false, isWritable: true },
          { pubkey: BENCH, isSigner: false, isWritable: true },
          { pubkey: new PublicKey(buffer), isSigner: false, isWritable: true },
          { pubkey: deployer.publicKey, isSigner: false, isWritable: true },
          { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: VAULT, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([3, 0, 0, 0]),
      });
      const slotBefore = (await deployed()).slot;
      const ran = await throughSquads([upgrade]);
      now = await deployed();
      report.check(
        "upgrade",
        "the vault upgrades the program through Squads (the same build)",
        named.code === 0 &&
          ran.executed &&
          now.slot > slotBefore &&
          now.authority.equals(VAULT) &&
          Buffer.from(now.program).equals(build),
        ran.executed
          ? `Squads transaction ${ran.transactionIndex}, ${ran.steps[2].units} units; deployed in a later slot, still the build byte for byte`
          : `${ran.status}; ${ran.steps[ran.steps.length - 1].logs.slice(-4).join(" | ")}`
      );
    }

    // ---------------------------------------------------------- what it cost
    report.measure(
      "cost",
      "the vault, for every setting",
      `${sol(vaultBefore - (await connection.getBalance(VAULT)))} SOL of its ${sol(vaultBefore)}`
    );
    const after = await multisig.accounts.Multisig.fromAccountAddress(
      connection,
      MULTISIG
    );
    const made =
      Number(after.transactionIndex.toString()) -
      Number(real.transactionIndex.toString());
    report.measure(
      "cost",
      "the member who creates and executes",
      `${sol(memberBefore - (await connection.getBalance(member1.publicKey)))} SOL for ${made} Squads transactions`
    );
    report.finish({
      vault: VAULT.toBase58(),
      multisig: MULTISIG.toBase58(),
      standIns: {
        members: members.map((member) => member.publicKey.toBase58()),
        payer: payer.publicKey.toBase58(),
        approval: approval.publicKey.toBase58(),
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run(main);
