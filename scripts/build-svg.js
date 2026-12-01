import { buildCloak, cloakDefaults, prepareCloak } from "./cloak-svg.js";
import { bootScript, buildSingleFile } from "./singlefile.js";


const args = process.argv.slice(2);
const flag = args.findIndex(arg => arg === "--cloak" || arg.startsWith("--cloak="));
const cloak = flag === -1 ? null : args[flag].includes("=") ? args[flag].split("=")[1] : args[flag + 1];
if (flag !== -1 && (!cloak || cloak.startsWith("--"))) {
  console.error("build-svg: --cloak needs a name, e.g. pnpm build:svg --cloak nginx");
  process.exit(1);
}
if (cloak) prepareCloak(cloak);

const defaults = cloak ? cloakDefaults(cloak) : null;
const xml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const wrap = ({ payload, cacheName, loaderName, count, external }) => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">${defaults?.icon ? `\n<head xmlns="http://www.w3.org/1999/xhtml"><link rel="icon" href="${xml(defaults.icon)}"/></head>` : ""}
<title>${xml(defaults?.title || "Loading")}</title>
<foreignObject x="0" y="0" width="100%" height="100%">
<body xmlns="http://www.w3.org/1999/xhtml" style="margin:0;background:#000;color:#ccc;font:14px sans-serif">
<iframe id="f" allow="fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; encrypted-media; gamepad" style="position:fixed;top:0;left:0;width:100%;height:100%;border:0;margin:0"></iframe>
<div id="m" style="position:fixed;top:0;left:0;right:0;padding:16px;display:none"></div>
<pre id="p" style="display:none">${payload}</pre>
<script><![CDATA[
${bootScript({ cacheName, loaderName, count, defaults, external })}
]]></script>
</body>
</foreignObject>
</svg>
`;

if (cloak) {
  const built = await buildSingleFile({ kind: "svg", wrap, outSub: cloak });
  buildCloak(cloak, built.name);
  process.exit(0);
}
await buildSingleFile({ kind: "svg", wrap });
