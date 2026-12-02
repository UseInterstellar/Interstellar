import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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

function inlinePage(html, rel, dir, pages, interstellar, framed = true) {
  const patch = framed ? patchScript : code => code;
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
    return `<script${before}${after}>${patch(readFileSync(hit.file, "utf8")).replace(/<\/script/gi, "<\\/script")}</script>`;
  });
  out = out.replace(/(<script\b(?![^>]*\bsrc\s*=)[^>]*>)([\s\S]*?)(<\/script>)/gi, (whole, open, code, close) => open + patch(code) + close);
  if (framed) out = /<head\b[^>]*>/i.test(out) ? out.replace(/<head\b[^>]*>/i, tag => tag + LOCATION_SHIM) : LOCATION_SHIM + out;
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

const HTML_INTERSTELLAR_REF = /\b[a-z]{3,10}-[a-z]{3,10}-[a-z]{3,10}\.(?:svg|html|htm|shtml|xml|xhtml|xht)\b/g;
const ENTRY = "__entry__";
const STYLE_BLOCK = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
const SCRIPT_BLOCK = /<script\b[^>]*>[\s\S]*?<\/script>/gi;

function pointAtEntry(html, rel, dir, found) {
  return html.replace(HTML_INTERSTELLAR_REF, ref => {
    const file = path.join(dir, path.posix.dirname(rel), ref);
    if (existsSync(file) && !(ref.endsWith(".svg") && isInterstellarSvg(file))) return ref;
    found.count++;
    return ENTRY;
  });
}

function inlineRealPage(source, rel, dir) {
  const deferred = [];
  const rest = source.replace(/<script\b(?=[^>]*\bsrc\s*=)(?=[^>]*\sdefer\b)[^>]*>\s*<\/script>/gi, tag => {
    deferred.push(tag);
    return "";
  });
  const moved = /<\/body>/i.test(rest) ? rest.replace(/<\/body>/i, () => `${deferred.join("")}</body>`) : rest + deferred.join("");
  return inlinePage(moved, rel, dir, new Set(), null, false);
}

export function htmlCloak(name) {
  const dir = path.join(DECOY, name);
  const files = walkHtml(dir);
  const start = files.includes("index.html") ? "index.html" : files[0];
  const found = { count: 0 };
  const build = rel => pointAtEntry(inlineRealPage(readFileSync(path.join(dir, rel), "utf8"), rel, dir), rel, dir, found);
  const headStyles = html => (html.split(/<body\b/i)[0].match(STYLE_BLOCK) ?? []).join("");
  const home = build(start);
  const homeScripts = new Set(home.match(SCRIPT_BLOCK) ?? []);
  const templates = files
    .filter(rel => rel !== start)
    .map(rel => {
      const html = build(rel);
      const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
      const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1].replace(/\s+/g, " ").trim() ?? name;
      const styles = headStyles(html);
      const own = styles !== headStyles(home);
      const markup = body.replace(SCRIPT_BLOCK, script => (homeScripts.has(script) ? "" : script));
      return `<template data-isv-page="${escapeAttr(rel)}" data-isv-title="${title.replace(/"/g, "&quot;")}"${own ? " data-isv-styles" : ""}>${own ? styles : ""}${markup}</template>`;
    });
  if (!found.count) console.log(chalk.yellow(`Note: no page in static/decoy/${name}/ references an Interstellar file, so nothing in the cloak opens it.`));
  return { count: files.length, start, entry: ENTRY, html: home, templates: templates.join("\n") };
}

export function frameCloak(name) {
  const dir = path.join(DECOY, name);
  const files = walkHtml(dir);
  const start = files.includes("index.html") ? "index.html" : files[0];
  const found = { count: 0 };
  const pages = files.map(rel => {
    const source = readFileSync(path.join(dir, rel), "utf8");
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1];
    return { rel, title: title ? decodeEntities(title.replace(/\s+/g, " ").trim()) : name, html: pointAtEntry(inlinePage(source, rel, dir, new Set(), null), rel, dir, found) };
  });
  if (!found.count) console.log(chalk.yellow(`Note: no page in static/decoy/${name}/ references an Interstellar file, so nothing in the cloak opens it.`));
  return { start, entry: ENTRY, pages };
}
