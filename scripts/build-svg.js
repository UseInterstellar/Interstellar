import chalk from "chalk";
import { cloakDefaults, frameCloak, prepareCloak } from "./cloak-svg.js";
import { cloakBody, iconLink, plainBody, xml } from "./frame-page.js";
import { buildSingleFile } from "./singlefile.js";

const args = process.argv.slice(2);
const flag = args.findIndex(arg => arg === "--cloak" || arg.startsWith("--cloak="));
const cloak = flag === -1 ? null : args[flag].includes("=") ? args[flag].split("=")[1] : args[flag + 1];
if (flag !== -1 && (!cloak || cloak.startsWith("--"))) {
  console.error("build-svg: --cloak needs a name, e.g. pnpm build:svg --cloak nginx");
  process.exit(1);
}
if (cloak) prepareCloak(cloak);

const defaults = cloak ? cloakDefaults(cloak) : null;
const bundle = cloak ? frameCloak(cloak) : null;

const wrap = options => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">${defaults?.icon ? `\n<head xmlns="http://www.w3.org/1999/xhtml">${iconLink(defaults.icon)}</head>` : ""}
<title>${xml(defaults?.title || "Loading")}</title>
<foreignObject x="0" y="0" width="100%" height="100%">
${bundle ? cloakBody({ ...options, bundle, defaults, ext: "svg" }) : plainBody({ ...options, defaults })}
</foreignObject>
</svg>
`;

if (cloak) {
  await buildSingleFile({ kind: "svg", wrap, outSub: cloak });
  console.log(chalk.gray(`The .svg also holds the ${bundle.pages.length} cloak page(s), so singlefile/svg/${cloak}/ is just that file and its .js.`));
  process.exit(0);
}
await buildSingleFile({ kind: "svg", wrap });
