import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import mime from "mime";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DECOY = path.join(ROOT, "static", "decoy");

const escapeAttr = text =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r/g, "&#13;").replace(/\n/g, "&#10;").replace(/\t/g, "&#9;");

function walkHtml(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walkHtml(full, base, out);
    else if (/\.html?$/i.test(name)) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

const svgName = rel => rel.replace(/\.html?$/i, ".svg");

const LOCATION_SHIM = `<script>window.__loc=new Proxy({},{get(_,k){const l=parent.location,v=l[k];return typeof v==="function"?v.bind(l):v},set(_,k,v){parent.location[k]=v;return true}});</script>`;
const LOCATION_USE = /(?<![.\w$])(?:window\.|self\.|globalThis\.)?location(?=\s*\.\s*(?:href|assign|search|pathname|origin|hash|host|hostname|replace|reload|protocol|port)\b)/g;
const patchScript = code => code.replace(LOCATION_USE, "__loc");

const INTERSTELLAR_REF = /\b[a-z]{3,10}-[a-z]{3,10}-[a-z]{3,10}\.svg\b/g;
const isInterstellarSvg = file => /id="p"/.test(readFileSync(file, "latin1").slice(0, 2048));

function inlinePage(html, rel, dir, pages, interstellar) {
  const pageDir = path.posix.dirname(rel);
  const resolve = ref => {
    if (!ref || /^([a-z][a-z0-9+.-]*:|\/\/|#|data:)/i.test(ref)) return null;
    const clean = ref.split(/[?#]/)[0];
    const target = clean.startsWith("/") ? clean.slice(1) : path.posix.normalize(path.posix.join(pageDir, clean));
    const file = path.join(dir, target);
    return existsSync(file) && statSync(file).isFile() ? { target, file } : null;
  };
  const dataUri = file => `data:${mime.getType(file) ?? "application/octet-stream"};base64,${readFileSync(file).toString("base64")}`;
  const pageLink = ref => {
    const clean = ref.split(/[?#]/)[0];
    const suffix = ref.slice(clean.length);
    if (clean === "/" || clean === "") return null;
    const hit = resolve(clean);
    if (hit && pages.has(hit.target)) return `${path.posix.relative(pageDir, svgName(hit.target)) || svgName(hit.target)}${suffix}`;
    return null;
  };

  let out = html;
  out = out.replace(/<link\b[^>]*>/gi, tag => {
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag)?.slice(1).find(Boolean)?.toLowerCase() ?? "";
    if (!/stylesheet|icon/.test(rel)) return tag;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    const hit = href && resolve(href);
    if (!hit) return tag;
    if (rel.includes("stylesheet")) {
      const css = readFileSync(hit.file, "utf8").replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/g, (whole, q, ref) => {
        const asset = ref.startsWith("/") ? path.join(dir, ref.slice(1)) : path.join(path.dirname(hit.file), ref);
        return /^(data:|https?:|\/\/)/i.test(ref) || !existsSync(asset) ? whole : `url("${dataUri(asset)}")`;
      });
      return `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>`;
    }
    return tag.replace(href, dataUri(hit.file));
  });
  out = out.replace(/<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (tag, before, src, after) => {
    const hit = resolve(src);
    if (!hit) return tag;
    return `<script${before}${after}>${patchScript(readFileSync(hit.file, "utf8")).replace(/<\/script/gi, "<\\/script")}</script>`;
  });
  out = out.replace(/(<script\b(?![^>]*\bsrc\s*=)[^>]*>)([\s\S]*?)(<\/script>)/gi, (whole, open, code, close) => open + patchScript(code) + close);
  out = /<head\b[^>]*>/i.test(out) ? out.replace(/<head\b[^>]*>/i, tag => tag + LOCATION_SHIM) : LOCATION_SHIM + out;
  if (interstellar) {
    out = out.replace(INTERSTELLAR_REF, ref => {
      const file = path.join(dir, path.posix.dirname(rel), ref);
      return existsSync(file) && !isInterstellarSvg(file) ? ref : interstellar;
    });
  }
  out = out.replace(/(<(?:img|source|video|audio)\b[^>]*?\bsrc\s*=\s*["'])([^"']+)(["'])/gi, (whole, a, src, b) => {
    const hit = resolve(src);
    return hit ? `${a}${dataUri(hit.file)}${b}` : whole;
  });
  out = out.replace(/(<a\b[^>]*?\bhref\s*=\s*["'])([^"']*)(["'][^>]*>)/gi, (whole, a, href, b) => {
    if (href === "/" || href === "./") {
      const index = pages.has("index.html") ? "index.svg" : null;
      return index ? `${a}${path.posix.relative(pageDir, index)}${b}`.replace(/>$/, / target=/i.test(whole) ? ">" : ' target="_top">') : whole;
    }
    const link = pageLink(href);
    return link ? `${a}${link}${b}`.replace(/>$/, / target=/i.test(whole) ? ">" : ' target="_top">') : whole;
  });
  return out;
}

function pageIcon(html) {
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel\s*=\s*["'](?:shortcut )?icon["']/i.test(tag)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (href && /^(data|https?):/i.test(href)) return href;
  }
  return null;
}

const wrap = (html, title, icon = pageIcon(html)) => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">${icon ? `\n<head xmlns="http://www.w3.org/1999/xhtml"><link rel="icon"${icon.startsWith("data:image/svg+xml") ? ' type="image/svg+xml"' : ""} href="${escapeAttr(icon.replace(/&amp;/g, "&"))}"/></head>` : ""}
<title>${title.replace(/\s+/g, " ").replace(/&(?!#?\w+;)/g, "&amp;").replace(/</g, "&lt;").replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)(\w+);/gi, "&amp;$1;")}</title>
<foreignObject x="0" y="0" width="100%" height="100%">
<body xmlns="http://www.w3.org/1999/xhtml" style="margin:0">
<iframe srcdoc="${escapeAttr(html)}" style="position:fixed;top:0;left:0;width:100%;height:100%;border:0;margin:0"></iframe>
</body>
</foreignObject>
</svg>
`;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", middot: "·", copy: "©" };
const decodeEntities = text => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => (body[0] === "#" ? String.fromCodePoint(Number(body[1].toLowerCase() === "x" ? `0${body.slice(1)}` : body.slice(1))) : (ENTITIES[body] ?? whole)));

export function cloakDefaults(name) {
  const dir = path.join(DECOY, name);
  const index = path.join(dir, "index.html");
  if (!existsSync(index)) {
    console.log(chalk.yellow(`Note: static/decoy/${name}/ has no index.html, so Interstellar keeps its own default title and icon.`));
    return null;
  }
  const html = readFileSync(index, "utf8");
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const icon = pageIcon(inlinePage(html, "index.html", dir, new Set(), null));
  return { title: title ? decodeEntities(title.replace(/\s+/g, " ").trim()) : null, icon: icon ? decodeEntities(icon) : null };
}

export function prepareCloak(name, kind = "svg") {
  const dir = path.join(DECOY, name);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    const known = existsSync(DECOY) ? readdirSync(DECOY).filter(entry => statSync(path.join(DECOY, entry)).isDirectory()) : [];
    console.error(chalk.red(`build-${kind}: no cloak named "${name}" in static/decoy/. Available: ${known.join(", ") || "none"}`));
    process.exit(1);
  }
  if (!walkHtml(dir).length) {
    console.error(chalk.red(`build-${kind}: static/decoy/${name}/ has no .html files`));
    process.exit(1);
  }
  const outDir = path.join(ROOT, "singlefile", kind, name);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  return outDir;
}

export function buildCloak(name, interstellar) {
  const dir = path.join(DECOY, name);
  const outDir = path.join(ROOT, "singlefile", "svg", name);
  const pages = walkHtml(dir);
  const pageSet = new Set(pages);
  let linked = 0;
  for (const rel of pages) {
    const html = readFileSync(path.join(dir, rel), "utf8");
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1].trim() ?? name;
    const target = path.join(outDir, svgName(rel));
    mkdirSync(path.dirname(target), { recursive: true });
    const svg = wrap(inlinePage(html, rel, dir, pageSet, interstellar), title);
    if (interstellar && svg.includes(escapeAttr(interstellar)) ) linked++;
    writeFileSync(target, svg);
    console.log(chalk.green(`  ${rel} -> singlefile/svg/${name}/${svgName(rel)} (${(statSync(target).size / 1024).toFixed(1)} KB)`));
  }
  console.log(chalk.gray(`\nConverted ${pages.length} page(s). Upload the folder as it is; links between pages stay relative.`));
  if (interstellar && !linked) console.log(chalk.yellow(`Note: no page in static/decoy/${name}/ references an Interstellar .svg, so nothing opens ${interstellar}. Point your cloak's script at it.`));
}

const HTML_INTERSTELLAR_REF = /\b[a-z]{3,10}-[a-z]{3,10}-[a-z]{3,10}\.(?:svg|html)\b/g;
const ENTRY = "__entry__";
const ENTRY_QUERY = "_";
const LINK_SHIM = `<script>addEventListener("DOMContentLoaded",()=>focus());document.addEventListener("click",e=>{const a=e.target.closest&&e.target.closest("a[href]");if(a&&!e.defaultPrevented&&parent.__go(a.getAttribute("href"),document))e.preventDefault()});</script>`;

const SHARED_PARTS = [/<style\b[^>]*>[\s\S]*?<\/style>|<script\b[^>]*>[\s\S]*?<\/script>/gi, /data:[a-z0-9.+\/-]+;base64,[A-Za-z0-9+\/=]{100,}/gi];

function sharePageParts(pages) {
  const list = Object.values(pages);
  const shared = [];
  for (const pattern of SHARED_PARTS) {
    const seen = new Map();
    for (const page of list) {
      for (const [part] of [...page.html.matchAll(pattern), ...(page.icon ?? "").matchAll(pattern)]) seen.set(part, (seen.get(part) ?? 0) + 1);
    }
    const index = new Map();
    for (const [part, times] of seen) if (times > 1) index.set(part, shared.push(part) - 1);
    const share = text => text.replace(pattern, part => (index.has(part) ? `%%isv${index.get(part)}%%` : part));
    for (const page of list) {
      page.html = share(page.html);
      if (page.icon) page.icon = share(page.icon);
    }
  }
  return shared;
}

function cloakRuntime(pages, start, shared) {
  const literal = value => JSON.stringify(value).replace(/<\//g, "<\\/").replace(/<!--/g, "<\\!--");
  return `const S = ${literal(shared)}, P = ${literal(pages)}, START = ${JSON.stringify(start)};
const full = text => text.replace(/%%isv(\\d+)%%/g, (_, i) => S[i]);
const file = location.pathname.split("/").pop() || "index.html";
const named = () => { let n = ""; try { n = decodeURIComponent(location.hash.slice(2)); } catch {} return Object.hasOwn(P, n) ? n : START; };
let frame = document.getElementById("f"), current;
document.documentElement.setAttribute("data-entry", "");
document.body.style.background = "#fff";
const show = () => {
  const name = named();
  if (name === current) return;
  current = name;
  const page = P[name];
  document.title = page.title;
  let icon = document.querySelector('link[rel~="icon"]');
  if (page.icon) {
    if (!icon) { icon = document.head.appendChild(document.createElement("link")); icon.rel = "icon"; }
    icon.removeAttribute("type");
    icon.href = full(page.icon);
  }
  // A new frame for each page, so switching pages adds no extra history entry.
  const next = frame.cloneNode(false);
  next.srcdoc = full(page.html).split("${ENTRY}").join(file + "?${ENTRY_QUERY}=1");
  frame.replaceWith(next);
  frame = next;
};
window.__go = (href, doc) => {
  if (!href || /^([a-z][a-z0-9+.-]*:|\\/\\/)/i.test(href)) return false;
  if (href[0] === "#") { doc.getElementById(href.slice(1))?.scrollIntoView(); return true; }
  const url = new URL(href, "https://cloak.invalid/" + current);
  const name = url.pathname === "/" ? START : decodeURIComponent(url.pathname.slice(1));
  if (!Object.hasOwn(P, name)) return false;
  location.hash = "/" + name;
  return true;
};
// Key presses made before the page has been clicked land here; pass them on to the cloak page.
addEventListener("keydown", event => {
  const view = frame.contentWindow;
  const copy = new view.KeyboardEvent("keydown", { key: event.key, code: event.code, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, bubbles: true, cancelable: true });
  if (!view.document.dispatchEvent(copy)) event.preventDefault();
});
addEventListener("hashchange", show);
show();`;
}

export function htmlCloak(name) {
  const dir = path.join(DECOY, name);
  const files = walkHtml(dir);
  const start = files.includes("index.html") ? "index.html" : files[0];
  const pages = {};
  let linked = 0;
  for (const rel of files) {
    const source = readFileSync(path.join(dir, rel), "utf8");
    let html = inlinePage(source, rel, dir, new Set(), null).replace(HTML_INTERSTELLAR_REF, ref => {
      const file = path.join(dir, path.posix.dirname(rel), ref);
      if (existsSync(file) && !(ref.endsWith(".svg") && isInterstellarSvg(file))) return ref;
      linked++;
      return ENTRY;
    });
    html = html.replace(LOCATION_SHIM, () => LOCATION_SHIM + LINK_SHIM);
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1];
    const icon = pageIcon(html);
    pages[rel] = { title: title ? decodeEntities(title.replace(/\s+/g, " ").trim()) : name, icon: icon ? decodeEntities(icon) : null, html };
  }
  if (!linked) console.log(chalk.yellow(`Note: no page in static/decoy/${name}/ references an Interstellar file, so nothing in the cloak opens it.`));
  const shared = sharePageParts(pages);
  return { count: files.length, query: ENTRY_QUERY, script: cloakRuntime(pages, start, shared) };
}
