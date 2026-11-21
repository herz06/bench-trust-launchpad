/**
 * Sets the DLMM Pro template (`set_dlmm_template`, signed by the admin): the
 * tick spacing of the pools, the floor tick (the grid price nearest the
 * starting market cap M0 in the global settings), the fee scheduler's step
 * counted from that floor, and the size of a pull's temporary order
 * (docs/dlmm-pro.md, section 2, item 1). The script works the floor and the
 * step out from M0 with DLMM Pro's own price formula
 * (app/lib/dlmm/launch-template.ts); the program checks them, works the rest
 * out itself, and the script compares what it stored. It prints the market
 * cap a token really starts at: 100.017 SOL for M0 = 100 SOL at tick
 * spacing 32. Refused once the template is frozen. After a change of M0
 * (set-template.ts) it has to run again, or DLMM Pro launches stop.
 *
 *   bun scripts/set-dlmm-template.ts <rpc-url> <admin-keypair.json> <tick spacing> [order lamports]
 *   bun scripts/set-dlmm-template.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json 32
 *
 * The order defaults to 0.001 SOL (1,000,000 lamports; decided 2026-11-20).
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee (and the rent of the DLMM Pro settings account, the first time).
 */
import { createSolanaRpc } from "@solana/kit";
import { getSetDlmmTemplateInstructionAsync } from "../app/generated/bench";
import { dlmmTemplateArguments } from "../app/lib/dlmm/bench-settings";
import { lamportsToSol } from "../app/lib/market/numbers";
import {
  dlmmSettingsOutput,
  launchSettings,
  loadKeypair,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";

const [rpcUrl, keypairPath, spacingArg, orderArg] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !spacingArg) {
  console.error(
    "usage: bun scripts/set-dlmm-template.ts <rpc-url> <admin-keypair.json> <tick spacing> [order lamports]"
  );
  process.exit(1);
}
const tickSpacing = Number(spacingArg);
if (!/^[0-9]+$/.test(spacingArg) || !Number.isSafeInteger(tickSpacing)) {
  console.error("the tick spacing is a whole number");
  process.exit(1);
}
if (orderArg !== undefined && !/^[0-9]+$/.test(orderArg)) {
  console.error("the order is a whole number of lamports");
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);
if (before.data.templateFrozen)
  throw new Error("the template is frozen and can't change anymore");
if (before.data.startingMarketCap === 0n)
  throw new Error(
    "the global settings have no starting market cap yet: run scripts/set-template.ts first"
  );

// What the program accepts, worked out the program's way: throws for a
// template it would refuse.
const values = dlmmTemplateArguments({
  startingMarketCap: before.data.startingMarketCap,
  tickSpacing,
  orderLamports: orderArg === undefined ? undefined : BigInt(orderArg),
});

const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getSetDlmmTemplateInstructionAsync({
    admin,
    tickSpacing: values.tickSpacing,
    floorTick: values.floorTick,
    feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
    orderLamports: values.orderLamports,
  })
);

// The program works the rest out itself: it must be the same numbers.
const after = await readGlobal(rpc);
const stored = await readDlmmSettings(rpc);
const { template } = values;
const expected = {
  startingMarketCap: before.data.startingMarketCap,
  tickSpacing: template.tickSpacing,
  floorTick: template.floorTick,
  topTick: template.topTick,
  floorSqrtPrice: template.floorSqrtPrice,
  targetIncreaseBps: template.targetIncreaseBps,
  feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
  orderLamports: values.orderLamports,
  orderSaleTokens: values.orderSaleTokens,
  floorArrayIndex: template.floorTickArrayIndex,
  topArrayIndex: template.topTickArrayIndex,
};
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
      dlmm: dlmmSettingsOutput(stored, after),
    },
    null,
    2
  )
);
