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
const ENDINGS = ["html", "htm", "shtml", "shtm"];
const extFlag = args.findIndex(arg => arg === "--ext" || arg.startsWith("--ext="));
const ext = (extFlag === -1 ? "html" : args[extFlag].includes("=") ? args[extFlag].split("=")[1] : (args[extFlag + 1] ?? "")).replace(/^\./, "").toLowerCase();
if (!ENDINGS.includes(ext)) {
  console.error(`build-html: --ext must be one of ${ENDINGS.join(", ")}. For .xml, .xhtml or .xht use pnpm build:xml.`);
  process.exit(1);
}
if (cloak) prepareCloak(cloak, "html");

const defaults = cloak ? cloakDefaults(cloak) : null;
const bundle = cloak ? htmlCloak(cloak) : null;
const FRAME_ALLOW = "fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; encrypted-media; gamepad";
const FILL = "position:fixed;top:0;left:0;width:100%;height:100%;border:0;margin:0";

const cloakScript = (boot, entryQuery) => `(() => {
const START = ${JSON.stringify(bundle.start)}, ENTRY = ${JSON.stringify(entryQuery)};
const payload = document.getElementById("isv-payload");
const pages = new Map([...document.querySelectorAll("template[data-isv-page]")].map(page => [page.dataset.isvPage, page]));
const styles = [...document.head.querySelectorAll("style")];
const home = document.createDocumentFragment(), startTitle = document.title;
for (const node of document.body.childNodes) {
  if (node === payload) break;
  if (!node.dataset?.isvPage) home.append(node.cloneNode(true));
}
let current = START, opened = false;
const show = name => {
  if (opened || name === current || (name !== START && !pages.has(name))) return;
  current = name;
  const page = pages.get(name);
  document.title = page ? page.dataset.isvTitle : startTitle;
  for (const style of styles) style.media = page?.hasAttribute("data-isv-styles") ? "not all" : "";
  document.body.replaceChildren(document.importNode(page ? page.content : home, true));
  scrollTo(0, 0);
};
const fromHash = () => {
  if (!location.hash) show(START);
  else if (location.hash.startsWith("#/")) show(decodeURIComponent(location.hash.slice(2)));
};
const onClick = event => {
  const href = event.target.closest?.("a[href]")?.getAttribute("href");
  if (opened || event.defaultPrevented || !href || /^(#|[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(href)) return;
  const url = new URL(href, "https://cloak.invalid/" + current);
  const name = url.pathname === "/" ? START : decodeURIComponent(url.pathname.slice(1));
  if (name !== START && !pages.has(name)) return;
  event.preventDefault();
  location.hash = "/" + name;
};
const openApp = () => {
  if (opened) return;
  opened = true;
  watcher.disconnect();
  document.documentElement.setAttribute("data-singlefile", "");
  document.body.dataset.shell = "true";
  const cover = document.createElement("div");
  cover.style.cssText = ${JSON.stringify(`${FILL};z-index:2147483647;background:#000;color:#ccc;font:14px sans-serif`)};
  const frame = document.createElement("iframe");
  frame.id = "f";
  frame.allow = ${JSON.stringify(FRAME_ALLOW)};
  frame.style.cssText = ${JSON.stringify(FILL)};
  frame.addEventListener("load", () => frame.focus());
  const message = document.createElement("div");
  message.id = "m";
  message.style.cssText = "position:fixed;top:0;left:0;right:0;padding:16px;display:none";
  payload.id = "p";
  cover.append(frame, message, payload);
  document.body.append(cover);
  document.documentElement.style.overflow = document.body.style.overflow = "hidden";
${boot}
};
// The cloak opens the app by adding a frame for it. The app opens here instead, so this file is not loaded twice.
const watcher = new MutationObserver(records => {
  for (const node of records.flatMap(record => [...record.addedNodes])) {
    if (node.nodeType !== 1) continue;
    const frames = [node, ...node.querySelectorAll("iframe")].filter(item => item.tagName === "IFRAME" && item.getAttribute("src")?.endsWith(ENTRY));
    if (!frames.length) continue;
    frames.forEach(item => item.remove());
    openApp();
    return;
  }
});
watcher.observe(document.documentElement, { childList: true, subtree: true });
addEventListener("hashchange", fromHash);
document.addEventListener("click", onClick);
if (new URLSearchParams(location.search).has("_")) openApp();
else fromHash();
})();`;

const wrapCloak = ({ name, payload, ...options }) => {
  const entryUrl = `${name}.${ext}?_=1`;
  const boot = bootScript({ ...options, defaults });
  const enter = text => text.split(bundle.entry).join(entryUrl);
  let page = enter(bundle.html);
  if (/\sid\s*=\s*["'](?:f|m|p|isv-payload)["']/.test(page + bundle.templates)) throw new Error('build-html: the cloak uses an id the app needs ("f", "m", "p" or "isv-payload")');
  if (!/<meta[^>]+charset/i.test(page)) page = page.replace(/<head\b[^>]*>/i, tag => `${tag}<meta charset="utf-8">`);
  const added = `${enter(bundle.templates)}
<pre id="isv-payload" style="display:none">${payload}</pre>
<script>
${cloakScript(boot, entryUrl.slice(entryUrl.indexOf("?")))}
</script>
`;
  const end = page.toLowerCase().lastIndexOf("</body>");
  return end < 0 ? page + added : page.slice(0, end) + added + page.slice(end);
};

const wrapPlain = ({ payload, cacheName, loaderName, count, external }) => `<!doctype html>
<html lang="en" data-singlefile>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loading</title>
</head>
<body data-shell="true" style="margin:0;background:#000;color:#ccc;font:14px sans-serif">
<iframe id="f" allow="${FRAME_ALLOW}" style="${FILL}"></iframe>
<div id="m" style="position:fixed;top:0;left:0;right:0;padding:16px;display:none"></div>
<pre id="p" style="display:none">${payload}</pre>
<script>
${bootScript({ cacheName, loaderName, count, defaults, external })}
</script>
</body>
</html>
`;

const wrap = bundle ? wrapCloak : wrapPlain;

if (cloak) {
  await buildSingleFile({ kind: "html", ext, wrap, outSub: cloak });
  console.log(chalk.gray(`The .${ext} also holds the ${bundle.count} cloak page(s), so singlefile/html/${cloak}/ is just that file and its .js.`));
  process.exit(0);
}
await buildSingleFile({ kind: "html", ext, wrap });
