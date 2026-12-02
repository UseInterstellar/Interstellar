import chalk from "chalk";
import { cloakDefaults, frameCloak, prepareCloak } from "./cloak-svg.js";
import { cloakBody, iconLink, plainBody, xml } from "./frame-page.js";
import { buildSingleFile } from "./singlefile.js";

const ENDINGS = ["xml", "xhtml", "xht"];
const args = process.argv.slice(2);
const option = name => {
  const at = args.findIndex(arg => arg === `--${name}` || arg.startsWith(`--${name}=`));
  if (at === -1) return null;
  const value = args[at].includes("=") ? args[at].split("=")[1] : args[at + 1];
  if (!value || value.startsWith("--")) {
    console.error(`build-xml: --${name} needs a value, e.g. pnpm build:xml --${name} ${name === "ext" ? "xhtml" : "nginx"}`);
    process.exit(1);
  }
  return value;
};
const cloak = option("cloak");
const ext = (option("ext") ?? "xml").replace(/^\./, "").toLowerCase();
if (!ENDINGS.includes(ext)) {
  console.error(`build-xml: --ext must be one of ${ENDINGS.join(", ")}. For .html, .htm or .shtml use pnpm build:html --ext.`);
  process.exit(1);
}
if (cloak) prepareCloak(cloak, "xml");

const defaults = cloak ? cloakDefaults(cloak) : null;
const bundle = cloak ? frameCloak(cloak) : null;

const wrap = options => `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${xml(defaults?.title || "Loading")}</title>
${iconLink(defaults?.icon)}
</head>
${bundle ? cloakBody({ ...options, bundle, defaults, ext }) : plainBody({ ...options, defaults })}
</html>
`;

if (cloak) {
  await buildSingleFile({ kind: "xml", ext, wrap, outSub: cloak });
  console.log(chalk.gray(`The .${ext} also holds the ${bundle.pages.length} cloak page(s), so singlefile/xml/${cloak}/ is just that file and its .js.`));
  process.exit(0);
}
await buildSingleFile({ kind: "xml", ext, wrap });
