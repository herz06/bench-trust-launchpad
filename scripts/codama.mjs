// Generates a program's TypeScript client from a Codama config, like
// `codama run js --config <file>`. The Codama CLI can't load config files on
// Windows (it passes an absolute C:\ path to import()), so this reads the same
// config and calls Codama's API directly.
//
// Usage: node scripts/codama.mjs codama.bench.json
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createFromRoot } from "codama";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import renderJs from "@codama/renderers-js";

const configPath = resolve(process.argv[2] ?? "codama.json");
const base = dirname(configPath);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const idl = JSON.parse(readFileSync(resolve(base, config.idl), "utf8"));
const codama = createFromRoot(rootNodeFromAnchor(idl));

for (const script of config.scripts?.js ?? []) {
  if (script.from !== "@codama/renderers-js") {
    throw new Error(`Unsupported Codama script: ${script.from}`);
  }
  // Renderer 2.x: the package folder first, the output under `generatedFolder`.
  const [packageFolder, options] = script.args;
  await codama.accept(renderJs(resolve(base, packageFolder), options));
  console.log(`[codama] ${config.idl} -> ${options?.generatedFolder}`);
}
