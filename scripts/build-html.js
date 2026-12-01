import { cloakDefaults, htmlCloak, prepareCloak } from "./cloak-svg.js";
import chalk from "chalk";
import { bootScript, buildSingleFile } from "./singlefile.js";

const args = process.argv.slice(2);
const flag = args.findIndex(arg => arg === "--cloak" || arg.startsWith("--cloak="));
const cloak = flag === -1 ? null : args[flag].includes("=") ? args[flag].split("=")[1] : args[flag + 1];
if (flag !== -1 && (!cloak || cloak.startsWith("--"))) {
  console.error("build-html: --cloak needs a name, e.g. pnpm build:html --cloak nginx");
  process.exit(1);
}
if (cloak) prepareCloak(cloak, "html");

const defaults = cloak ? cloakDefaults(cloak) : null;
const bundle = cloak ? htmlCloak(cloak) : null;
const escapeHtml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const startScript = boot =>
  bundle
    ? `if (new URLSearchParams(location.search).has(${JSON.stringify(bundle.query)})) {
document.documentElement.setAttribute("data-singlefile", "");
document.body.dataset.shell = "true";
${boot}
} else {
${bundle.script}
}`
    : boot;

const wrap = ({ payload, cacheName, loaderName, count, external }) => `<!doctype html>
<html lang="en"${bundle ? "" : " data-singlefile"}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(defaults?.title || "Loading")}</title>${defaults?.icon ? `
<link rel="icon" href="${escapeHtml(defaults.icon)}">` : ""}
</head>
<body${bundle ? "" : ' data-shell="true"'} style="margin:0;background:#000;color:#ccc;font:14px sans-serif">
<iframe id="f" allow="fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; encrypted-media; gamepad" style="position:fixed;top:0;left:0;width:100%;height:100%;border:0;margin:0"></iframe>
<div id="m" style="position:fixed;top:0;left:0;right:0;padding:16px;display:none"></div>
<pre id="p" style="display:none">${payload}</pre>
<script>
${startScript(bootScript({ cacheName, loaderName, count, defaults, external }))}
</script>
</body>
</html>
`;

if (cloak) {
  await buildSingleFile({ kind: "html", wrap, outSub: cloak });
  console.log(chalk.gray(`The .html also holds the ${bundle.count} cloak page(s), so singlefile/html/${cloak}/ is just that file and its .js.`));
  process.exit(0);
}
await buildSingleFile({ kind: "html", wrap });
