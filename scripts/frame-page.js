import { bootScript } from "./singlefile.js";

export const xml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cdata = text => `<![CDATA[${text.split("]]>").join("]]]]><![CDATA[>")}]]>`;
const FRAME_ALLOW = "fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; encrypted-media; gamepad";
const FILL = "position:fixed;top:0;left:0;width:100%;height:100%;border:0;margin:0";

export const plainBody = ({ payload, cacheName, loaderName, count, external, defaults }) => `<body xmlns="http://www.w3.org/1999/xhtml" style="margin:0;background:#000;color:#ccc;font:14px sans-serif">
<iframe id="f" allow="${FRAME_ALLOW}" style="${FILL}"></iframe>
<div id="m" style="position:fixed;top:0;left:0;right:0;padding:16px;display:none"></div>
<pre id="p" style="display:none">${payload}</pre>
<script><![CDATA[
${bootScript({ cacheName, loaderName, count, defaults, external })}
]]></script>
</body>`;

const cloakScript = (bundle, boot, entryQuery) => `(() => {
const START = ${JSON.stringify(bundle.start)}, ENTRY = ${JSON.stringify(entryQuery)};
const payload = document.getElementById("p"), cover = document.getElementById("c"), decoy = document.getElementById("d");
const pages = new Map([...document.querySelectorAll("script[data-isv-page]")].map(page => [page.getAttribute("data-isv-page"), page]));
let current = null, opened = false;
const show = name => {
  if (opened || name === current || !pages.has(name)) return;
  current = name;
  const page = pages.get(name);
  document.title = page.getAttribute("data-isv-title");
  decoy.srcdoc = page.textContent;
};
const fromHash = () => {
  if (!location.hash) show(START);
  else if (location.hash.startsWith("#/")) show(decodeURIComponent(location.hash.slice(2)));
};
const onClick = event => {
  const href = event.target.closest?.("a[href]")?.getAttribute("href");
  if (opened || event.defaultPrevented || !href) return;
  if (href.endsWith(ENTRY)) {
    event.preventDefault();
    openApp();
    return;
  }
  if (/^(#|[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(href)) return;
  const url = new URL(href, "https://cloak.invalid/" + current);
  const name = url.pathname === "/" ? START : decodeURIComponent(url.pathname.slice(1));
  if (!pages.has(name)) return;
  event.preventDefault();
  location.hash = "/" + name;
};
const isEntry = node => node.nodeType === 1 && node.tagName === "IFRAME" && node.getAttribute("src")?.endsWith(ENTRY);
const openApp = () => {
  if (opened) return;
  opened = true;
  watcher.disconnect();
  const body = cover.parentNode;
  body.setAttribute("data-shell", "true");
  body.style.overflow = "hidden";
  cover.style.display = "block";
${boot}
};
// The cloak opens the app by adding a frame for it. The app opens here instead, so this file is not loaded twice.
const watcher = new MutationObserver(records => {
  for (const node of records.flatMap(record => [...record.addedNodes])) {
    if (node.nodeType !== 1) continue;
    const frames = [node, ...node.querySelectorAll("iframe")].filter(isEntry);
    if (!frames.length) continue;
    frames.forEach(item => item.remove());
    openApp();
    return;
  }
});
decoy.addEventListener("load", () => {
  let doc = null;
  try { doc = decoy.contentDocument; } catch {}
  if (!doc || opened) return;
  doc.addEventListener("click", onClick);
  watcher.observe(doc.documentElement, { childList: true, subtree: true });
  const present = [...doc.querySelectorAll("iframe")].filter(isEntry);
  if (present.length) {
    present.forEach(item => item.remove());
    openApp();
  }
});
addEventListener("hashchange", fromHash);
if (new URLSearchParams(location.search).has("_")) openApp();
else fromHash();
})();`;

export const cloakBody = ({ bundle, defaults, ext, name, payload, boot, ...options }) => {
  const entryUrl = `${name}.${ext}?_=1`;
  const enter = text => text.split(bundle.entry).join(entryUrl);
  const pages = bundle.pages.map(page => `<script type="text/html" data-isv-page="${xml(page.rel)}" data-isv-title="${xml(page.title)}">${cdata(enter(page.html))}</script>`).join("\n");
  return `<body xmlns="http://www.w3.org/1999/xhtml" style="margin:0;background:#fff">
<iframe id="d" style="${FILL}"></iframe>
<div id="c" style="${FILL};z-index:2147483647;background:#000;color:#ccc;font:14px sans-serif;display:none">
<iframe id="f" allow="${FRAME_ALLOW}" style="${FILL}"></iframe>
<div id="m" style="position:fixed;top:0;left:0;right:0;padding:16px;display:none"></div>
<pre id="p" style="display:none">${payload}</pre>
</div>
${pages}
<script><![CDATA[
${cloakScript(bundle, boot ?? bootScript({ ...options, defaults }), entryUrl.slice(entryUrl.indexOf("?")))}
]]></script>
</body>`;
};

export const iconLink = icon => (icon ? `<link rel="icon"${icon.startsWith("data:image/svg+xml") ? ' type="image/svg+xml"' : ""} href="${xml(icon)}"/>` : "");
