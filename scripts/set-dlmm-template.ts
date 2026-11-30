/**
 * Sets the template (`set_dlmm_template`, signed by the admin): the starting
 * market cap M0 every token launches at and its exact starting price, the
 * tick spacing of the pools, the floor tick (the grid price nearest M0's),
 * the fee scheduler's step counted from that floor, and the size of a pull's
 * temporary order (docs/creator-withdrawal-model.md, Template;
 * docs/dlmm-pro.md, section 2, item 1). The script works it all out from M0
 * with the app's own functions (app/lib/dlmm/bench-settings.ts:
 * dlmmTemplateArguments) and prints what it will send. What the program
 * would refuse (`InvalidDlmmTemplate`) it refuses first, with the reason,
 * and sends nothing: a starting market cap above 97,867.749250274 SOL, for
 * one, leaves the fee's schedule no step of its own. The program checks
 * the rest, works out what follows itself, and the script compares what it
 * stored. A token really starts at the floor's market cap: 100.017 SOL for
 * M0 = 100 SOL at tick spacing 32. The admin can run it again until the
 * template is frozen (freeze-template.ts).
 *
 *   bun scripts/set-dlmm-template.ts <rpc-url> <admin-keypair.json> <M0 in SOL> <tick spacing> [order lamports]
 *   bun scripts/set-dlmm-template.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json 100 32
 *   bun scripts/set-dlmm-template.ts <rpc-url> --squads <vault address> <M0 in SOL> <tick spacing> [order lamports]
 *   bun scripts/set-dlmm-template.ts <rpc-url> --squads <vault address> <M0 in SOL> <tick spacing> [order lamports] --freeze --irreversible
 *
 * The order defaults to 0.001 SOL (1,000,000 lamports; decided 2026-11-20).
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee (and the rent of the settings account, the first time).
 *
 * With `--squads` the admin is a multisig's vault. The script makes the same
 * checks with the vault in the admin's place, reads no key file and sends
 * nothing: it simulates the transaction and prints it for the Squads app
 * (scripts/lib/squads-export.ts). It refuses first if the vault holds too
 * little for the settings account's rent, which the instruction takes from
 * the vault the first time. With `--freeze --irreversible` at the end, the
 * one transaction holds `set_dlmm_template` and then `freeze_template`
 * (the outside audit's F-10 and F-13: the freeze takes whatever template is
 * set, and CAN'T BE UNDONE). Nothing is stored until the multisig has sent
 * it, so the script compares nothing afterwards:
 * `scripts/checks/settings.ts --template "<M0 in SOL> <tick spacing>"` does.
 */
import { createSolanaRpc } from "@solana/kit";
import {
  findDlmmSettingsPda,
  getDlmmSettingsSize,
  getFreezeTemplateInstructionAsync,
  getSetDlmmTemplateInstructionAsync,
} from "../app/generated/bench";
import { dlmmTemplateArguments } from "../app/lib/dlmm/bench-settings";
import { solToLamports } from "../app/lib/launch-template";
import { lamportsToSol } from "../app/lib/market/numbers";
import {
  dlmmSettingsOutput,
  launchSettings,
  loadAdmin,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { storedTemplate } from "./lib/settings-check";
import {
  printForSquads,
  rentShortfall,
  requireAdminArgument,
} from "./lib/squads-export";

const USAGE =
  "usage: bun scripts/set-dlmm-template.ts <rpc-url> <admin-keypair.json> <M0 in SOL> <tick spacing> [order lamports]\n" +
  "       bun scripts/set-dlmm-template.ts <rpc-url> --squads <vault address> <M0 in SOL> <tick spacing> [order lamports] [--freeze --irreversible]";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
const given = who?.rest ?? [];
// `--freeze --irreversible`, at the end and with --squads only: the freeze
// goes into the same transaction. With a key file it is freeze-template.ts.
const freezeAt = given.indexOf("--freeze");
const freeze = freezeAt >= 0;
if (
  freeze &&
  (who?.mode !== "squads" ||
    freezeAt !== given.length - 2 ||
    given[freezeAt + 1] !== "--irreversible")
) {
  console.error(
    `${USAGE}\n` +
      "--freeze goes with --squads, and freezing the template can't be undone: end the command with --freeze --irreversible to confirm."
  );
  process.exit(1);
}
const [startingMarketCapSol, spacingArg, orderArg] = freeze
  ? given.slice(0, freezeAt)
  : given;
if (!rpcUrl || !who || !startingMarketCapSol || !spacingArg) {
  console.error(USAGE);
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
const tickSpacing = Number(spacingArg);
if (!/^[0-9]+$/.test(spacingArg) || !Number.isSafeInteger(tickSpacing)) {
  console.error("the tick spacing is a whole number");
  process.exit(1);
}
if (orderArg !== undefined && !/^[0-9]+$/.test(orderArg)) {
  console.error("the order is a whole number of lamports");
  process.exit(1);
}

// What the program accepts, worked out the program's way: throws, with the
// program's reason, for a template it would refuse. Nothing is sent then.
const values = dlmmTemplateArguments({
  startingMarketCap: solToLamports(startingMarketCapSol),
  tickSpacing,
  orderLamports: orderArg === undefined ? undefined : BigInt(orderArg),
});
const sending = {
  startingMarketCap: values.startingMarketCap,
  startingSqrtPrice: values.startingSqrtPrice,
  tickSpacing: values.tickSpacing,
  floorTick: values.floorTick,
  feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
  orderLamports: values.orderLamports,
};
const action = freeze
  ? "set_dlmm_template, freeze_template"
  : "set_dlmm_template";
console.log(
  JSON.stringify(
    {
      // With a key file the script sends it; for a multisig it only prepares it.
      [who.mode === "squads" ? "preparing" : "sending"]: action,
      ...Object.fromEntries(
        Object.entries(sending).map(([field, value]) => [field, String(value)])
      ),
    },
    null,
    2
  )
);

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
const before = await readGlobalAsAdmin(rpc, admin.signer.address, admin.label);
if (before.data.templateFrozen)
  throw new Error("the template is frozen and can't change anymore");

const instruction = await getSetDlmmTemplateInstructionAsync({
  admin: admin.signer,
  ...sending,
});

if (admin.mode === "squads") {
  // The settings account is created the first time, at the vault's cost.
  const [settings] = await findDlmmSettingsPda();
  const created = (await readDlmmSettings(rpc)) === null;
  await printForSquads(rpc, {
    action,
    vault: admin.vault,
    instructions: freeze
      ? [
          instruction,
          await getFreezeTemplateInstructionAsync({ admin: admin.signer }),
        ]
      : [instruction],
    takes: {
      lamports: created
        ? await rentShortfall(rpc, settings, getDlmmSettingsSize())
        : 0n,
      purpose: "the rent of the DLMM Pro settings account",
    },
  });
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);

  // The program works the rest out itself: it must be the same numbers.
  const after = await readGlobal(rpc);
  const stored = await readDlmmSettings(rpc);
  const { template } = values;
  const expected = storedTemplate(values);
  for (const [field, value] of Object.entries(expected)) {
    const got = stored?.[field as keyof typeof expected];
    if (got !== value)
      throw new Error(
        `the program stored ${field} ${String(got)}, the script worked out ${String(value)}`
      );
  }
  console.log(
    JSON.stringify(
      {
        action: "set_dlmm_template",
        signature,
        tokensStartAt: `${lamportsToSol(template.snappedStartingMarketCap)} SOL of market cap`,
        ...launchSettings(after),
        dlmm: dlmmSettingsOutput(stored),
      },
      null,
      2
    )
  );
}
