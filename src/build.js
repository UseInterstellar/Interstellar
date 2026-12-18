import { createHash, randomBytes, randomInt as secureRandomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import "dotenv/config";
import JavaScriptObfuscator from "javascript-obfuscator";
import { minify } from "terser";
import { ghGamesProxies } from "./games.js";
import { FOOTER_TOKEN_COUNT, injectFooterInfo, injectVersionInfo, resolveVersionInfo, VERSION_TOKEN_COUNT } from "./version.js";
import { createShiftedInterFont, createTextFontRuntime } from "./build/interstellar-font.js";

const OBFUSCATOR_PROMO_PATTERN = /\[javascript-obfuscator\]|JavaScript Obfuscator Pro|obfuscator\.io/i;

for (const method of ["log", "info", "warn"]) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    if (args.some(arg => OBFUSCATOR_PROMO_PATTERN.test(String(arg)))) return;
    original(...args);
  };
}

const PLATFORM = process.argv.includes("--cloudflare-pages") ? "cloudflare-pages" : process.argv.includes("--netlify") ? "netlify" : null;
const STATIC_HOST = PLATFORM !== null;
const DYNAMIC_BASE = process.argv.includes("--dynamic-base");
const BASE_PLACEHOLDER = "/__IB__";
const BASE = (() => {
  if (DYNAMIC_BASE) return BASE_PLACEHOLDER;
  const hit = process.argv.find(arg => arg.startsWith("--base="));
  if (!hit) return "";
  const cleaned = hit
    .slice("--base=".length)
    .split("/")
    .filter(Boolean)
    .map(segment => encodeURIComponent(decodeURIComponent(segment)))
    .join("/");
  return cleaned ? `/${cleaned}` : "";
})();
const NETLIFY_HEADERS = "/*\n  Service-Worker-Allowed: /\n";
let ACTIVE_TEXT_FONT_RUNTIME = "";
let ACTIVE_TEXT_FONT_URL = "";
let ACTIVE_FONT_FAMILY = "";
let ACTIVE_FONT_ATTR = "";
let ACTIVE_TITLE_ATTR = "";
let ACTIVE_FONT_ENCODE = new Map();

function readWispUrl(raw, variable) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const fail = reason => {
    console.error(chalk.red(`Invalid ${variable} entry "${text}": ${reason}`));
    process.exit(1);
  };
  const hasScheme = /^wss?:\/\//i.test(text);
  if (/\s/.test(text) || (!hasScheme && /^[a-z][a-z0-9+.-]*:\/\//i.test(text))) fail("use a hostname or a ws:// / wss:// URL");
  let url;
  try {
    url = new URL(hasScheme ? text : `wss://${text}`);
  } catch {
    fail("not a valid hostname or URL");
  }
  if (url.username || url.password || url.search || url.hash) fail("no credentials, query or fragment allowed");
  if (!url.pathname.endsWith("/")) fail(`the path "${url.pathname}" must end with "/"`);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

const readWispList = variable => [
  ...new Set(
    (process.env[variable] ?? "")
      .split(",")
      .map(entry => readWispUrl(entry, variable))
      .filter(Boolean),
  ),
];

function resolveNetlifyWisp() {
  const single = readWispList("WISP_URL");
  if (single.length) return { preferred: single, fallback: [], source: "WISP_URL" };
  const preferred = readWispList("WISP_PREFERRED");
  const fallback = readWispList("WISP_FALLBACK").filter(url => !preferred.includes(url));
  return { preferred, fallback, source: "WISP_PREFERRED / WISP_FALLBACK" };
}

function xorText(text, keyText) {
  let out = "";
  for (let i = 0; i < text.length; i++) out += String.fromCharCode(text.charCodeAt(i) ^ keyText.charCodeAt(i % keyText.length));
  return out;
}

function jsStringLiteral(text) {
  let out = '"';
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code >= 0x20 && code < 0x7f && char !== '"' && char !== "\\" ? char : `\\u${code.toString(16).padStart(4, "0")}`;
  }
  return `${out}"`;
}

function encodeWispUrl(url, keyText) {
  const bytes = Buffer.from(url, "utf8");
  const pieces = [];
  for (let at = 0, index = 0; at < bytes.length; index++) {
    const size = 3 + secureRandomInt(5);
    pieces.push([index, xorText(bytes.subarray(at, at + size).toString("base64"), keyText)]);
    at += size;
  }
  for (let i = pieces.length - 1; i > 0; i--) {
    const j = secureRandomInt(i + 1);
    [pieces[i], pieces[j]] = [pieces[j], pieces[i]];
  }
  const decoded = Buffer.concat([...pieces].sort((a, b) => a[0] - b[0]).map(([, text]) => Buffer.from(xorText(text, keyText), "base64"))).toString("utf8");
  if (decoded !== url) throw new Error("Wisp URL encoding round-trip failed");
  return pieces;
}

function encodeWispLists({ preferred, fallback }) {
  const keyCodes = Array.from({ length: 12 }, () => 1 + secureRandomInt(255));
  const keyText = String.fromCharCode(...keyCodes);
  const list = urls =>
    `[${urls
      .map(url => encodeWispUrl(url, keyText))
      .map(pieces => `[${pieces.map(([index, text]) => `[${index},${jsStringLiteral(text)}]`).join(",")}]`)
      .join(",")}]`;
  return `{k:${jsStringLiteral(keyText)},p:${list(preferred)},f:${list(fallback)}}`;
}

const NETLIFY_WISP = STATIC_HOST ? resolveNetlifyWisp() : { preferred: [], fallback: [], source: null };
const NETLIFY_WISP_COUNT = NETLIFY_WISP.preferred.length + NETLIFY_WISP.fallback.length;

async function removeGhGames(gamesPath) {
  const games = JSON.parse(await readFile(gamesPath, "utf8"));
  if (!Array.isArray(games)) throw new Error(`${gamesPath} is not an array`);
  const kept = games.filter(game => !JSON.stringify(game).includes("/gh-games/"));
  await writeFile(gamesPath, JSON.stringify(kept), "utf8");
  console.log(chalk.yellow(`  cloudflare-pages: removed ${games.length - kept.length} game(s) that need /gh-games/`));
}

function buildRedirects(pageRoutes) {
  // Cloudflare Pages cannot proxy the GitHub game stores
  const rules = PLATFORM === "cloudflare-pages" ? [] : Object.entries(ghGamesProxies()).map(([prefix, target]) => [`${BASE}${prefix}*`, `${target}:splat`, "200"]);
  const tokenFile = token => `${token}.html`;
  rules.push([`${BASE}/`, tokenFile(pageRoutes["/home"]), "200"]);
  rules.push([`${BASE}/play.html`, tokenFile(pageRoutes["/games"]), "200"], [`${BASE}/.runtime/*`, `${BASE}/404.html`, "404!"]);
  return `${rules.map(rule => rule.join(" ")).join("\n")}\n`;
}

const OBFUSCATE = true;
const OBFUSCATE_HTML = true;

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(PROJECT_DIR, "static");
const DIST_DIR = process.argv.includes("--pack-out") ? path.join(PROJECT_DIR, ".packs", "build") : path.join(PROJECT_DIR, "dist");
const JS_DIR = path.join(DIST_DIR, "assets", "js");
const RUNTIME_DIR = path.join(DIST_DIR, ".runtime");

const require = createRequire(import.meta.url);
const { epoxyPath } = require("@mercuryworkshop/epoxy-transport");
const { baremuxPath } = require("@mercuryworkshop/bare-mux/node");
const { libcurlPath } = require("@mercuryworkshop/libcurl-transport");
const { uvPath } = require("@titaniumnetwork-dev/ultraviolet");
const { scramjetPath } = require("@useinterstellar/scramjet/path");

const TERSER_ONLY = new Set();

function createCatalogueKey() {
  return Array.from(randomBytes(16));
}

function encodeCatalogue(json, key) {
  const bytes = Buffer.from(json, "utf8");
  const out = Buffer.alloc(bytes.length);
  for (let index = 0; index < bytes.length; index++) out[index] = bytes[index] ^ key[index % key.length];
  return JSON.stringify(out.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

const UNUSED_JSON = ["apps.json", "games.json"];
const RANDOMIZED_JSON = ["apps.min.json", "games.min.json"];
const UNUSED_CSS = ["assets/css/themes/template.css"];

const VENDOR_DROPPED_CONSOLE = ["console.log", "console.debug", "console.info", "console.warn"];

const VENDOR_SIZE_TOLERANCE = 1;

const RESERVED_GLOBALS =
  "Ultraviolet UVClient UVServiceWorker __uv __uvHook __uv$config __uv$cookies __uv$referrer $scramjetLoadWorker $scramjetLoadController $scramjetLoadClient $scramjetRequire $scramjetVersion __scramjet$config COOKIE WASM BareMuxConnection BareClient BareWebSocket WebSocketFields WorkerConnection browserSupportsTransferringStreams maxRedirects validProtocol epoxyInfo onconnect".split(
    " ",
  );

const INTERNAL_PROPERTY_MANGLE_NAMES = ["locationProxy", "createLocationProxy", "RawProxy", "Proxy", "proxiedCallback"];
const INTERNAL_PROPERTY_MANGLE_REGEX = new RegExp(`^(?:${INTERNAL_PROPERTY_MANGLE_NAMES.join("|")})$`);
const INTERNAL_PROPERTY_SURVIVAL_CHECKS = INTERNAL_PROPERTY_MANGLE_NAMES.filter(name => name !== "Proxy");
const INTERNAL_PROPERTY_NAME_CACHE = { vars: {}, props: {} };
const RESERVED_PROPERTY_NAMES =
  "constructor prototype length name arguments caller encode decode encodeUrl decodeUrl files workerPath config prefix codec globals websocket wisp transport libcurl epoxy baremux baremuxWorker setTransport setManualTransport getTransport importScript importScripts postMessage addEventListener removeEventListener dispatchEvent onconnect onmessage onerror onfetch fetch install activate message serviceWorker controller register unregister ready clients matchAll waitUntil respondWith request response headers body url href origin pathname search hash host hostname protocol port method mode destination referrer credentials cache redirect integrity keepalive signal arrayBuffer blob formData json text ok status statusText type clone".split(
    " ",
  );

function vendorTerserOptions({ module, aggressive, propertyMangle = false }) {
  const mangle = {
    toplevel: Boolean(aggressive),
    reserved: RESERVED_GLOBALS,
  };
  if (propertyMangle) {
    mangle.properties = {
      regex: INTERNAL_PROPERTY_MANGLE_REGEX,
      reserved: RESERVED_PROPERTY_NAMES,
      builtins: true,
      keep_quoted: "strict",
    };
  }
  return {
    ecma: 2020,
    module,
    compress: { passes: 2, pure_funcs: VENDOR_DROPPED_CONSOLE },
    mangle,
    nameCache: INTERNAL_PROPERTY_NAME_CACHE,
    format: { comments: false },
  };
}

const OLD_UV_SCOPE = "/uv/";
const OLD_SCRAMJET_SCOPE = "/uv/scramjet/";

const RETIRED_PUBLIC_PREFIXES = ["/assets/ultraviolet/", "/assets/scramjet/", "/epoxy/", "/libcurl/", "/baremux/"];

const WORDS =
  "api lib src net sys io pkg app mod ext math calc units matrix vector scalar ratio delta sigma alpha beta gamma omega phi theta core util data base node tree heap stack queue graph hash map set list ring chain parse fmt log proc exec init boot load sync async fetch emit bind wrap pool fork dictionary mapping resolver adapter encoder decoder scheduler dispatcher observer registry factory builder transform pipeline middleware handler router broker storage cache buffer stream channel socket bridge monitor profiler tracer validator sanitizer 1 2 3 v1 v2 v3 that was my part of the deal honest we got so familiar spending each day of the year white ferrari good times".split(
    " ",
  );

const FILENAMES_FILE = path.join(PROJECT_DIR, "src", "build", "words.txt");
const FILENAMES = readFileSync(FILENAMES_FILE, "utf8")
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(line => line && !line.startsWith("#"));
for (const word of FILENAMES) {
  if (!/^[a-z0-9]+$/i.test(word)) throw new Error(`words.txt: invalid filename word "${word}"`);
}
if (!FILENAMES.length) throw new Error("words.txt: no filename words found");

function randomItem(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomSegment() {
  if (Math.random() < 0.1) return `${randomItem(WORDS)}-${randomItem(WORDS)}`;
  return randomItem(WORDS);
}

function randomWord() {
  return randomItem(WORDS);
}

function randomFilename() {
  if (Math.random() < 0.1) return `${randomItem(FILENAMES)}-${randomItem(FILENAMES)}`;
  return randomItem(FILENAMES);
}

function replaceAll(content, oldStr, newStr) {
  return content.split(oldStr).join(newStr);
}

class PathRegistry {
  constructor(bust = "") {
    this.paths = new Set();
    this.topDirs = new Set();
    this.bust = bust;
  }

  reserveTopDir(name) {
    this.topDirs.add(name);
  }

  bustSuffix() {
    return this.bust ? `.${this.bust}` : "";
  }

  dir() {
    for (;;) {
      const depth = randomInt(1, 2);
      const segments = Array.from({ length: depth }, randomSegment);
      if (this.topDirs.has(segments[0])) continue;
      return segments.join("/");
    }
  }

  file(ext, baseDir) {
    for (;;) {
      const dir = baseDir ?? this.dir();
      const publicPath = `${BASE}/${dir}/${randomFilename()}${this.bustSuffix()}${ext}`;
      if (this.paths.has(publicPath)) continue;
      this.paths.add(publicPath);
      return publicPath;
    }
  }

  rootFile(ext) {
    for (;;) {
      const publicPath = `${BASE}/${randomFilename()}${this.bustSuffix()}${ext}`;
      if (this.paths.has(publicPath)) continue;
      this.paths.add(publicPath);
      return publicPath;
    }
  }
}

function pathVariants(publicPath, { bare = true, parent = false } = {}) {
  const relative = publicPath.slice(1);
  const variants = [publicPath, `./${relative}`];
  if (parent) variants.push(`../${relative}`);
  if (bare) variants.push(relative);
  return variants;
}

function orderRewrites(map) {
  return [...map.entries()].sort((a, b) => b[0].length - a[0].length);
}

function applyRewrites(content, orderedRewrites) {
  let result = content;
  for (const [from, to] of orderedRewrites) result = replaceAll(result, from, to);
  return result;
}

const URL_CODEC_NAMES = ["xor"];

const URL_CODEC_FUNCTIONS = {
  xor: {
    encode: 'url => url && encodeURIComponent(url.split("").map((char, index) => (index % 2 ? String.fromCharCode(char.charCodeAt(0) ^ 2) : char)).join(""))',
    decode:
      'url => { if (!url) return url; const index = url.search(/[?#]/); const value = index < 0 ? url : url.slice(0, index); const tail = index < 0 ? "" : url.slice(index); return decodeURIComponent(value).split("").map((char, index) => (index % 2 ? String.fromCharCode(char.charCodeAt(0) ^ 2) : char)).join("") + tail; }',
  },
};

function randomXorKey() {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
  const firstChars = "23456789abcdefghijklmnopqrstuvwxyz";
  const length = randomInt(1, 2);
  let key = randomItem(firstChars);
  for (let index = 1; index < length; index++) key += randomItem(chars);
  return key;
}

function xorKeyValue(key) {
  const value = /^\d+$/.test(key) ? Number(key) : parseInt(key, 36);
  return Number.isFinite(value) && value > 1 ? (value % 30) + 2 : 2;
}

function randomCodecSpec(names = URL_CODEC_NAMES, keyed = true) {
  const codec = randomItem(names);
  return keyed && codec === "xor" ? `${codec}:${randomXorKey()}` : codec;
}

function parseCodecSpec(spec) {
  const [codec, ...keyParts] = String(spec).split(":");
  return { codec, key: keyParts.join(":") };
}

function createXorCodec(key) {
  if (!key) return URL_CODEC_FUNCTIONS.xor;

  const encodedKey = xorKeyValue(key);
  const encodeValue = `(url => encodeURIComponent(url.split("").map((char, index) => (index % ${encodedKey} ? String.fromCharCode(char.charCodeAt(0) ^ ${encodedKey}) : char)).join("")))`;
  const decodeValue = `(url => decodeURIComponent(url).split("").map((char, index) => (index % ${encodedKey} ? String.fromCharCode(char.charCodeAt(0) ^ ${encodedKey}) : char)).join(""))`;
  return {
    encode: `url => url && ${encodeValue}(url)`,
    decode: `url => { if (!url) return url; const index = url.search(/[?#]/); const value = index < 0 ? url : url.slice(0, index); const tail = index < 0 ? "" : url.slice(index); return ${decodeValue}(value) + tail; }`,
  };
}

function getUrlCodecFunctions(codec, key) {
  if (codec === "xor") return createXorCodec(key);
  return URL_CODEC_FUNCTIONS[codec];
}

function createProxyCodecs() {
  return {
    uv: randomCodecSpec(URL_CODEC_NAMES),
    scramjet: randomCodecSpec(URL_CODEC_NAMES),
  };
}

class CodecPatchError extends Error {
  constructor(message) {
    super(message);
    this.name = "CodecPatchError";
  }
}

class VerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = "VerificationError";
  }
}

function patchOrFail(content, pattern, replacement, label, required = true) {
  if (!pattern.test(content)) {
    if (!required) return content;
    throw new CodecPatchError(`${label}: pattern no longer matches. Upstream file changed - update the pattern in patchProxyCodecs().`);
  }
  pattern.lastIndex = 0;
  return content.replace(pattern, replacement);
}

const SCRAMJET_GLOBAL_DEFAULTS = {
  wrapfn: "$scramjet$wrap",
  wrappropertybase: "$scramjet__",
  wrappropertyfn: "$scramjet$prop",
  cleanrestfn: "$scramjet$clean",
  importfn: "$scramjet$import",
  rewritefn: "$scramjet$rewrite",
  metafn: "$scramjet$meta",
  setrealmfn: "$scramjet$setrealm",
  pushsourcemapfn: "$scramjet$pushsourcemap",
  trysetfn: "$scramjet$tryset",
  templocid: "$scramjet$temploc",
  tempunusedid: "$scramjet$tempunused",
};

function createScramjetGlobals() {
  const token = randomBytes(4).toString("hex");
  const globals = {};
  let index = 0;
  for (const name of Object.keys(SCRAMJET_GLOBAL_DEFAULTS)) globals[name] = `_${token}$${(index++).toString(36)}${randomBytes(2).toString("hex")}`;
  return globals;
}

const SCRAMJET_DEFAULT_PREFIX = '"/scramjet/"';
const SCRAMJET_DEFAULT_PATH_LITERALS = [
  ['"/scramjet.wasm.wasm"', "sj.wasm"],
  ['"/scramjet.all.js"', "sj.all"],
  ['"/scramjet.sync.js"', "sj.sync"],
];

function applyScramjetDefaults(source, specs, scope) {
  const byId = Object.fromEntries(specs.map(spec => [spec.id, spec.publicPath]));
  const pairs = [[SCRAMJET_DEFAULT_PREFIX, scope], ...SCRAMJET_DEFAULT_PATH_LITERALS.map(([literal, id]) => [literal, byId[id]])];
  let out = source;
  for (const [literal, value] of pairs) {
    if (!value) throw new CodecPatchError(`scramjet.all.js: no emitted value for the default ${literal}.`);
    const found = out.split(literal).length - 1;
    if (found !== 1) throw new CodecPatchError(`scramjet.all.js: expected 1 occurrence of the default ${literal}, found ${found}. Upstream changed.`);
    out = replaceAll(out, literal, JSON.stringify(value));
  }
  for (const [literal] of pairs) {
    if (out.includes(literal)) throw new CodecPatchError(`scramjet.all.js: the default ${literal} survived the rewrite.`);
  }
  return out;
}

const SCRAMJET_BRANDING = [
  /[ \t]*<li>Updating Scramjet<\/li>\n/,
  /[ \t]*<li>Troubleshooting the error on the <a href="https:\/\/github\.com\/MercuryWorkshop\/scramjet"[^>]*>GitHub repository<\/a><\/li>\n/,
  /[ \t]*<p id="version-wrapper"><i>Scramjet v<span id="version"><\/span> \(build <span id="build"><\/span>\)<\/i><\/p>\n/,
  /[ \t]*version\.textContent = \$\{JSON\.stringify\(globalThis\.\$scramjetVersion\?\.version\|\|"unknown"\)\};\n/,
  /[ \t]*build\.textContent = \$\{JSON\.stringify\(globalThis\.\$scramjetVersion\?\.build\|\|"unknown"\)\};\n/,
];
const SCRAMJET_TITLE = "<title>Scramjet</title>";
const SCRAMJET_VERSION_LITERAL = /\{build:"[0-9a-f]{7,40}",version:"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?"\}/;

function stripScramjetBranding(source) {
  let out = source;
  for (const pattern of SCRAMJET_BRANDING) {
    if (!pattern.test(out)) throw new CodecPatchError(`scramjet.all.js branding: ${pattern} no longer matches. Upstream error page changed.`);
    out = out.replace(pattern, "");
  }
  if (!out.includes(SCRAMJET_TITLE)) throw new CodecPatchError(`scramjet.all.js branding: ${SCRAMJET_TITLE} not found. Upstream error page changed.`);
  out = replaceAll(out, SCRAMJET_TITLE, "<title></title>");
  if (!SCRAMJET_VERSION_LITERAL.test(out)) throw new CodecPatchError("scramjet.all.js: the $scramjetVersion value literal no longer matches. Upstream changed.");
  out = out.replace(SCRAMJET_VERSION_LITERAL, '{build:"unknown",version:"unknown"}');
  for (const marker of ["<title>Scramjet", "Updating Scramjet", "MercuryWorkshop", 'id="version-wrapper"', "Scramjet v<span", "version.textContent", "build.textContent"]) {
    if (out.includes(marker)) throw new CodecPatchError(`scramjet.all.js: branding marker ${marker} survived the strip.`);
  }
  return out;
}

const DIAGNOSTIC_STRINGS = [
  '"attempted to initialize a scramjet client, but one is already loaded - this is very bad"',
  '"YOU NEED TO USE `new ScramjetFrame()`! DIRECT IFRAMES WILL NOT WORK"',
  '"ERROR FROM SCRAMJET INTERNALS"',
  '"bare-mux: failed to get a bare-mux SharedWorker MessagePort as all clients returned an invalid MessagePort."',
  '"Unable to get bare-mux workerPath from localStorage."',
  '"there are no bare clients"',
  '"No BareTransport was set. Try creating a BareMuxConnection and calling `setTransport()` or `setManualTransport()` on it before using BareClient."',
  '"The BareTransport provided was invalid. Common causes of this are a default export that is not a class that implements BareTransport if you are using `setTransport()`"',
  '"(direct eval proxy)"',
  '"(indirect eval proxy)"',
  '"(function proxy)"',
];
const DIAGNOSTIC_COUNTS = { "sj.all": 10, "uv.bundle": 2, "uv.client": 2, baremux: 2, "baremux.worker": 3 };

function stripDiagnosticStrings(source, id) {
  let out = source;
  let replaced = 0;
  for (const literal of DIAGNOSTIC_STRINGS) {
    const found = out.split(literal).length - 1;
    if (!found) continue;
    replaced += found;
    out = replaceAll(out, literal, '""');
  }
  if (replaced !== DIAGNOSTIC_COUNTS[id]) throw new CodecPatchError(`${id}: expected ${DIAGNOSTIC_COUNTS[id]} diagnostic strings, replaced ${replaced}. Upstream changed.`);
  for (const literal of DIAGNOSTIC_STRINGS) {
    if (out.includes(literal)) throw new CodecPatchError(`${id}: the diagnostic string ${literal.slice(0, 40)}... survived the strip.`);
  }
  return out;
}

const SCRAMJET_PROTOCOL_DEFAULTS = ["$scramjet$messagetype", "$scramjet$origin", "$scramjet$data", "$scramjet$type", "scramjet$response", "scramjet$request", "scramjet$token", "scramjet$type", "scramjet$port"];
const SCRAMJET_PROTOCOL_COUNTS = { $scramjet$messagetype: 2, $scramjet$origin: 3, $scramjet$data: 4, $scramjet$type: 5, scramjet$response: 3, scramjet$request: 2, scramjet$token: 12, scramjet$type: 25, scramjet$port: 2 };

function createScramjetProtocolKeys() {
  const token = randomBytes(4).toString("hex");
  return SCRAMJET_PROTOCOL_DEFAULTS.map((name, index) => [name, `_${token}${index.toString(36)}${randomBytes(2).toString("hex")}`]);
}

function applyScramjetProtocolKeys(source, protocolKeys) {
  let out = source;
  for (const [from, to] of protocolKeys) {
    const pattern = () => new RegExp(`(?<![\\w$])${escapeRegExp(from)}(?![\\w$])`, "g");
    const found = (out.match(pattern()) || []).length;
    if (found !== SCRAMJET_PROTOCOL_COUNTS[from]) throw new CodecPatchError(`scramjet.all.js: expected ${SCRAMJET_PROTOCOL_COUNTS[from]} occurrences of the protocol key ${from}, found ${found}. Upstream changed.`);
    out = out.replace(pattern(), to);
    if (pattern().test(out)) throw new CodecPatchError(`scramjet.all.js: the protocol key ${from} survived the rewrite.`);
    if ((out.match(new RegExp(`(?<![\\w$])${to}(?![\\w$])`, "g")) || []).length !== found) throw new CodecPatchError(`scramjet.all.js: ${from} -> ${to} did not keep its producer/consumer count.`);
  }
  return out;
}

const BAREMUX_STRING_DEFAULTS = ["bare-mux-worker-", "bare-mux-worker", "bare-mux-remote", "bare-mux-path", "bare-mux", "baremuxinit"];
const BAREMUX_STRING_COUNTS = { "uv.bundle": 14, "uv.client": 17, "uv.handler": 1, "sj.all": 19, baremux: 17, "baremux.worker": 4 };

function createBaremuxStrings() {
  const token = randomBytes(4).toString("hex");
  const name = index => `_${token}${index.toString(36)}${randomBytes(2).toString("hex")}`;
  const worker = name(0);
  return [
    ["bare-mux-worker-", `${worker}-`],
    ["bare-mux-worker", worker],
    ["bare-mux-remote", name(1)],
    ["bare-mux-path", name(2)],
    ["bare-mux", name(3)],
    ["baremuxinit", name(4)],
  ];
}

function applyBaremuxStrings(source, id, baremuxStrings) {
  let out = source;
  let replaced = 0;
  for (const [from, to] of baremuxStrings) {
    const found = out.split(from).length - 1;
    if (!found) continue;
    replaced += found;
    out = replaceAll(out, from, to);
  }
  if (replaced !== BAREMUX_STRING_COUNTS[id]) throw new CodecPatchError(`${id}: expected ${BAREMUX_STRING_COUNTS[id]} bare-mux strings, replaced ${replaced}. Upstream changed.`);
  for (const from of BAREMUX_STRING_DEFAULTS) {
    if (out.includes(from)) throw new CodecPatchError(`${id}: the bare-mux string ${from} survived the rewrite.`);
  }
  return out;
}

const BROADCAST_CHANNEL_NEW = /new BroadcastChannel\(/g;
const BROADCAST_CHANNEL_COUNTS = { "uv.bundle": 1, "uv.client": 1, "uv.handler": 0, "sj.all": 1, baremux: 1, "baremux.worker": 1 };

function applyBroadcastChannelRewrite(source, id) {
  const expected = BROADCAST_CHANNEL_COUNTS[id];
  const found = (source.match(BROADCAST_CHANNEL_NEW) || []).length;
  if (expected === undefined || found !== expected) throw new CodecPatchError(`${id}: expected ${expected} new BroadcastChannel( calls, found ${found}. Upstream changed.`);
  const out = source.replace(BROADCAST_CHANNEL_NEW, 'new globalThis[["Broadcast","Channel"].join("")](');
  if (out.includes("BroadcastChannel")) throw new CodecPatchError(`${id}: BroadcastChannel survived the rewrite.`);
  return out;
}

function applyBareTransportName(source, id) {
  if (!source.includes("BareTransport")) return source;
  const out = replaceAll(source, "BareTransport", `_bt${randomBytes(3).toString("hex")}`);
  if (out.includes("BareTransport")) throw new CodecPatchError(`${id}: BareTransport survived the rewrite.`);
  return out;
}

const RENAMED_IDENTIFIERS = [
  "__scramjet$config",
  "isScramjet",
  "isScramjetEnabled",
  "ScramjetServiceWorker",
  "ScramjetController",
  "$scramjetLoadWorker",
  "$scramjetLoadController",
  "$scramjetLoadClient",
  "$scramjetVersion",
  "$scramjetRequire",
  "$scramitize",
  "isGamesPage",
  "encodeProxyUrl",
  "encodeProxyUrlSync",
  "__uv$config",
  "UVClient",
  "UVServiceWorker",
  "BareMuxConnection",
  "BareClient",
  "bareClient",
  "BareWebSocket",
  "WorkerConnection",
  "wisp_v2",
  "wisp_ws_protocols",
  "WispConnection",
  "WispWebSocket",
  "wisp_connections",
  "wisp_url",
  "setTransport",
  "libcurl_load",
  "libcurl_abort",
  "EpoxyTransport",
  "EpoxyClient",
  "EpoxyClientFinalization",
  "EpoxyClientOptions",
  "EpoxyClientOptionsFinalization",
  "EpoxyHandlers",
  "EpoxyHandlersFinalization",
  "epoxyInfo",
  "uvHostname",
  "implementUVMiddleware",
  "ScramjetServiceWorkerRuntime",
  "ScramjetClient",
  "ScramjetFrame",
  "ScramjetContextEvent",
  "ScramjetGlobalDownloadEvent",
  "ScramjetRequestEvent",
  "ScramjetHandleResponseEvent",
];

// Dead branches: our config sets all four. They still carry the upstream names, and the
// substring derivation of the client path would 404 if one ever ran, so pointing them at the
// emitted paths removes the names and fixes the fallback at the same time.
const UV_DEFAULT_PATH_LITERALS = [
  ['"/uv.bundle.js"', "uv.bundle"],
  ['"/uv.handler.js"', "uv.handler"],
  ['"/uv.client.js"', "uv.client"],
  ['"/uv.config.js"', "uv.config"],
  ['"uv.bundle.js"', "uv.bundle"],
  ['"uv.client.js"', "uv.client"],
];

function applyUvDefaultPaths(source, specs) {
  const byId = Object.fromEntries(specs.map(spec => [spec.id, spec.publicPath]));
  let out = source;
  for (const [literal, id] of UV_DEFAULT_PATH_LITERALS) {
    if (!out.includes(literal)) throw new CodecPatchError(`uv.bundle.js: default path ${literal} not found. Upstream changed.`);
    out = replaceAll(out, literal, JSON.stringify(byId[id]));
  }
  return out;
}

// Message only: the throw is what matters, nothing reads the text.
const UV_ERROR_MESSAGE = '"Unable to load global UV data"';

function stripUvErrorMessage(source) {
  if (!source.includes(UV_ERROR_MESSAGE)) throw new CodecPatchError(`uv.handler.js: ${UV_ERROR_MESSAGE} not found. Upstream changed.`);
  return replaceAll(source, UV_ERROR_MESSAGE, '""');
}

// A substring swap, not a token rename: that would skip __uv$storageObj and still rewrite
// __uv-script, leaving the 15 variants incoherent. Runs after the token pass so __uv$config
// is already gone, and stays lowercase because __uv-script is an HTML attribute name.
const UV_PREFIX = "__uv";

function applyUvPrefixRename(source, name) {
  if (!source.includes(UV_PREFIX)) throw new CodecPatchError(`${UV_PREFIX} not found. Upstream UV file changed.`);
  const out = replaceAll(source, UV_PREFIX, name);
  if (out.includes(UV_PREFIX)) throw new CodecPatchError(`${UV_PREFIX} survived the rename.`);
  return out;
}

// Ultraviolet is replaced by exact pattern rather than as a token: the bare word also
// appears in UV's error page copy and its GitHub URL, which are branding, not contract.
// "Ultraviolet" in uv.handler.js filterKeys is the list of globals hidden from proxied
// pages, so it has to move with self.Ultraviolet or the real global stops being hidden.
const ULTRAVIOLET_PATTERNS = ["self.Ultraviolet", '"Ultraviolet"', "static Ultraviolet="];

// UV's 500 page names the project, links its repo and prints its version. The two
// textContent assignments go with the spans: they reach those elements through the implicit
// id globals, so leaving them would throw a ReferenceError once the spans are gone.
const ULTRAVIOLET_BRANDING = [
  /[ \t]*<li>Updating Ultraviolet<\/li>\n/,
  /[ \t]*<li>Troubleshooting the error on the <a href="https:\/\/github\.com\/titaniumnetwork-dev\/Ultraviolet"[^>]*>GitHub repository<\/a><\/li>\n/,
  /[ \t]*<p><i>Ultraviolet v<span id="uvVersion"><\/span> \(build <span id="uvBuild"><\/span>\)<\/i><\/p>\n/,
  /[ \t]*uvVersion\.textContent = \$\{JSON\.stringify\("[^"]*"\)\};\n/,
  /[ \t]*uvBuild\.textContent = \$\{JSON\.stringify\("[^"]*"\)\};\n/,
];

function stripUltravioletBranding(source) {
  let out = source;
  for (const pattern of ULTRAVIOLET_BRANDING) {
    if (!pattern.test(out)) throw new CodecPatchError(`uv.sw.js branding: ${pattern} no longer matches. Upstream error page changed.`);
    out = out.replace(pattern, "");
  }
  return out;
}

// Internal to uv.sw.js: setter and reader both live there, it never reaches injected page
// code, and it never appears as a string literal so no computed access can reach it. Matched
// on the leading dot so /assets/ultraviolet/ path segments cannot be hit.
const UV_PROPERTY = /\.ultraviolet(?![\w$])/g;

function applyUvPropertyRename(source, name) {
  const found = (source.match(UV_PROPERTY) || []).length;
  if (!found) throw new CodecPatchError("uv.sw.js: the .ultraviolet property was not found. Upstream file changed.");
  const out = source.replace(UV_PROPERTY, `.${name}`);
  if (UV_PROPERTY.test(out)) throw new CodecPatchError("uv.sw.js: .ultraviolet survived the rename.");
  return out;
}

const UV_REWRITER_NAMES = ["rewriteUrl", "rewriteCSS", "rewriteJS"];

function createUvRewriterRenames() {
  return new Map(UV_REWRITER_NAMES.map(name => [name, `_${randomBytes(5).toString("hex")}`]));
}

function applyUvRewriterRenames(source, id, renames, counts) {
  let out = source;
  for (const [from, to] of renames) {
    const pattern = new RegExp(`(?<![\\w$])${from}(?![\\w$])`, "g");
    const found = (out.match(pattern) || []).length;
    if (found !== counts[from]) throw new CodecPatchError(`${id}: expected ${counts[from]} occurrences of ${from}, found ${found}. Upstream changed.`);
    out = out.replace(pattern, to);
    if (out.match(pattern)) throw new CodecPatchError(`${id}: ${from} survived the rename.`);
  }
  return out;
}

const WISP_THIS_FIELD = /(?<![\w$])this\.wisp(?![\w$])/g;
const WISP_FIELD_DECLARATION = /^([ \t]*)wisp;[ \t]*$/gm;
const WISP_OPTION_READ = /(?<![\w$])(options|opts2)\.wisp(?![\w$])/g;
const WISP_REWRITES = {
  epoxy: { thisRefs: 2, declarations: 1, optionReads: 1, strings: [] },
  libcurl: {
    thisRefs: 5,
    declarations: 1,
    optionReads: 1,
    strings: [
      ["wisp client warning: ", "", 3],
      ["wisp endpoints must end", "endpoints must end", 1],
    ],
  },
};

const LIBCURL_NAMESPACE_KEY = /^([ \t]*)wisp: \{/gm;
const LIBCURL_VERSION_KEY = /(?<![\w$])version_dict\.wisp(?![\w$])/g;
const LIBCURL_TRANSPORT_TAG = /"wisp"/g;
const LIBCURL_VERBOSE_KEY = "._libcurl_verbose";
const LIBCURL_NOTICE_START = "const copyright_notice = `";
const LIBCURL_MESSAGES = [
  ["please call libcurl.load_wasm first", "please load the wasm first"],
  ["please call libcurl.set_websocket", "please set the websocket url"],
];

function applyLibcurlRewrites(source, tagName) {
  const counts = [
    ["wisp: { namespace key", (source.match(LIBCURL_NAMESPACE_KEY) || []).length, 1],
    ["version_dict.wisp", (source.match(LIBCURL_VERSION_KEY) || []).length, 1],
    ['"wisp" transport tag', (source.match(LIBCURL_TRANSPORT_TAG) || []).length, 2],
    ["._libcurl_verbose option key", source.split(LIBCURL_VERBOSE_KEY).length - 1, 1],
  ];
  for (const [label, found, expected] of counts) {
    if (found !== expected) throw new CodecPatchError(`libcurl: expected ${expected} ${label}, found ${found}. Upstream changed.`);
  }
  let out = source.replace(LIBCURL_NAMESPACE_KEY, `$1${tagName}: {`).replace(LIBCURL_VERSION_KEY, `version_dict.${tagName}`).replace(LIBCURL_TRANSPORT_TAG, `"${tagName}"`);
  out = replaceAll(out, LIBCURL_VERBOSE_KEY, '[["_lib","curl_verbose"].join("")]');

  for (const [from, to] of LIBCURL_MESSAGES) {
    if (out.split(from).length - 1 !== 1) throw new CodecPatchError(`libcurl: expected exactly one ${JSON.stringify(from)}. Upstream changed.`);
    out = replaceAll(out, from, to);
  }

  const start = out.indexOf(LIBCURL_NOTICE_START);
  const end = start < 0 ? -1 : out.indexOf("`;", start + LIBCURL_NOTICE_START.length);
  if (start < 0 || end < 0) throw new CodecPatchError("libcurl: the copyright notice template was not found. Upstream changed.");
  const notice = out.slice(start, end);
  const mentions = notice.split("libcurl").length - 1;
  if (mentions !== 3 || notice.includes("${")) throw new CodecPatchError(`libcurl: expected 3 plain mentions in the copyright notice, found ${mentions}. Upstream changed.`);
  if (notice.split("ading2210").length - 1 !== 1) throw new CodecPatchError("libcurl: expected one repository owner in the copyright notice. Upstream changed.");
  const hidden = replaceAll(replaceAll(notice, "libcurl", '${["lib","curl"].join("")}'), "ading2210", '${["ading","2210"].join("")}');
  out = out.slice(0, start) + hidden + out.slice(end);

  const leaked = ["please call libcurl", "libcurl.js is licensed", "/ading2210/", '"libcurl_load"', '"libcurl_abort"', "wisp: {", LIBCURL_VERBOSE_KEY].filter(text => out.includes(text));
  if (leaked.length) throw new CodecPatchError(`libcurl: ${leaked.join(", ")} survived the rewrite.`);
  return out;
}

function applyWispRewrites(source, id, fieldName, tagName) {
  const expected = WISP_REWRITES[id];
  if (!expected) throw new CodecPatchError(`${id}: no Wisp rewrite table. Add one to WISP_REWRITES.`);
  const thisRefs = (source.match(WISP_THIS_FIELD) || []).length;
  const declarations = (source.match(WISP_FIELD_DECLARATION) || []).length;
  if (thisRefs !== expected.thisRefs || declarations !== expected.declarations) {
    throw new CodecPatchError(`${id}: expected ${expected.thisRefs} this.wisp references and ${expected.declarations} field declaration, found ${thisRefs} and ${declarations}. Upstream changed.`);
  }
  const optionReads = (source.match(WISP_OPTION_READ) || []).length;
  if (optionReads !== expected.optionReads) throw new CodecPatchError(`${id}: expected ${expected.optionReads} option reads of .wisp, found ${optionReads}. Upstream changed.`);
  let out = source.replace(WISP_THIS_FIELD, `this.${fieldName}`).replace(WISP_FIELD_DECLARATION, `$1${fieldName};`).replace(WISP_OPTION_READ, '$1[["wi","sp"].join("")]');
  for (const [from, to, count] of expected.strings) {
    const found = out.split(from).length - 1;
    if (found !== count) throw new CodecPatchError(`${id}: expected ${count} occurrences of ${JSON.stringify(from)}, found ${found}. Upstream changed.`);
    out = replaceAll(out, from, to);
  }
  if (id === "libcurl") out = applyLibcurlRewrites(out, tagName);
  if (/(?<![\w$])this\.wisp(?![\w$])/.test(out) || out.includes("wisp client") || (out.match(WISP_OPTION_READ) || []).length) throw new CodecPatchError(`${id}: a plain Wisp name survived the rewrite.`);
  return out;
}

const EPOXY_WASM_EXPORT_ACCESS = /\bwasm\.((?:(?:epoxyclient|epoxyhandlers?|epoxywebsocket)[\w$]*|[A-Za-z_$][\w$]*(?:epoxyclient|epoxyhandlers?|epoxywebsocket)[\w$]*))/g;
const EPOXY_WASM_EXPORT_ACCESS_COUNT = 55;
const EPOXY_WASM_IMPORT_NEW = /(?<![\w$])imports\.wbg\.__wbg_epoxywebsocket_new(?![\w$])/g;
const EPOXY_WASM_FALLBACK_URL = '"epoxy.wasm"';

function splitSensitivePropertyName(name) {
  return JSON.stringify(name).replace(/epoxy/g, 'ep","oxy').replace(/wisp/g, 'wi","sp');
}

function applyEpoxyWasmExportAccessRewrite(source) {
  const found = (source.match(EPOXY_WASM_EXPORT_ACCESS) || []).length;
  if (found !== EPOXY_WASM_EXPORT_ACCESS_COUNT) throw new CodecPatchError(`epoxy: expected ${EPOXY_WASM_EXPORT_ACCESS_COUNT} WASM export property accesses, found ${found}. Upstream changed.`);
  const importHooks = (source.match(EPOXY_WASM_IMPORT_NEW) || []).length;
  const fallbackUrls = source.split(EPOXY_WASM_FALLBACK_URL).length - 1;
  if (importHooks !== 1 || fallbackUrls !== 1) throw new CodecPatchError(`epoxy: expected one websocket import hook and one fallback WASM URL, found ${importHooks} and ${fallbackUrls}. Upstream changed.`);
  let out = source.replace(EPOXY_WASM_EXPORT_ACCESS, (_, name) => `wasm[[${splitSensitivePropertyName(name)}].join("")]`);
  out = out.replace(EPOXY_WASM_IMPORT_NEW, `imports.wbg[[${splitSensitivePropertyName("__wbg_epoxywebsocket_new")}].join("")]`);
  out = replaceAll(out, EPOXY_WASM_FALLBACK_URL, '["ep","oxy.wasm"].join("")');
  if (/wasm\.(?:(?:epoxyclient|epoxyhandlers?|epoxywebsocket)[\w$]*|[A-Za-z_$][\w$]*(?:epoxyclient|epoxyhandlers?|epoxywebsocket)[\w$]*)/.test(out)) throw new CodecPatchError("epoxy: a plain WASM export property access survived the rewrite.");
  if (EPOXY_WASM_IMPORT_NEW.test(out) || out.includes(EPOXY_WASM_FALLBACK_URL)) throw new CodecPatchError("epoxy: a plain WASM import hook or fallback URL survived the rewrite.");
  return out;
}

function applyUltravioletRename(source, name) {
  let out = source;
  for (const pattern of ULTRAVIOLET_PATTERNS) out = replaceAll(out, pattern, pattern.replace("Ultraviolet", name));
  return out;
}

// File-local, but renameGlobals:false leaves top level worker declarations alone. Scoped to
// sw.js only, because a bare uv token also occurs in uv.bundle.js as a regex flag pair. The
// lookbehind rejects the dot and slash forms so paths and property access cannot be hit.
const SW_LOCAL_COUNTS = { uv: 2, sj: 5 };
const swLocalPattern = name => new RegExp(`(?<![\\w$./"'\`-])${name}(?![\\w$])`, "g");

const TOP_LEVEL_RENAME_COUNTS = {
  "search.js": { customWispUrl: 6 },
  "sw.js": { notifyWispFailure: 3 },
  "settings.js": { ACTIVE_SCRAMJET_DB_NAME: 3 },
};

function createTopLevelRenames() {
  const names = Object.values(TOP_LEVEL_RENAME_COUNTS).flatMap(counts => Object.keys(counts));
  return new Map(names.map(name => [name, `_${randomBytes(5).toString("hex")}`]));
}

function applyTopLevelRenames(source, basename, renames) {
  let out = source;
  for (const [name, expected] of Object.entries(TOP_LEVEL_RENAME_COUNTS[basename] ?? {})) {
    const pattern = () => new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g");
    const found = (out.match(pattern()) || []).length;
    if (found !== expected) throw new CodecPatchError(`${basename}: expected ${expected} occurrences of ${name}, found ${found}. Update TOP_LEVEL_RENAME_COUNTS.`);
    out = out.replace(pattern(), renames.get(name));
    if (pattern().test(out)) throw new CodecPatchError(`${basename}: ${name} survived the rename.`);
  }
  return out;
}

function createSwLocalRenames() {
  return new Map(Object.keys(SW_LOCAL_COUNTS).map(name => [name, `_${randomBytes(5).toString("hex")}`]));
}

function applySwLocalRenames(source, renames) {
  let out = source;
  for (const [from, to] of renames) {
    const found = (out.match(swLocalPattern(from)) || []).length;
    if (found !== SW_LOCAL_COUNTS[from]) throw new CodecPatchError(`sw.js: expected ${SW_LOCAL_COUNTS[from]} occurrences of the local ${from}, found ${found}. sw.js changed - update SW_LOCAL_COUNTS.`);
    out = out.replace(swLocalPattern(from), to);
    if (swLocalPattern(from).test(out)) throw new CodecPatchError(`sw.js: the local ${from} survived the rename.`);
  }
  return out;
}

// Inline onkeyup/onchange/onclick handlers call these app-owned globals by name, so the name
// survives into emitted HTML. Renamed per build in both the JS definition and the handler
// attribute; the on* attribute names themselves are standard and left untouched.
// Two shapes: window.X property assignments, and bare function identifiers (def/call/reference).
const INLINE_HANDLER_WINDOW = { "launcher.js": ["bar", "category"] };
const INLINE_HANDLER_FUNCS = {
  "tabs.js": ["goHome", "goBack", "goForward", "reload", "popoutTab", "toggleDevTools", "toggleFullscreen"],
  "settings.js": ["toggleAB", "changeEngine", "exportSaveData", "importSaveData", "openAboutBlank"],
  "search.js": ["openUrl"],
  "launcher.js": ["openUrl"],
};
const INLINE_HANDLER_ATTR = /(\son(?:keyup|change|click)\s*=\s*")([A-Za-z_$][\w$]*)(\s*\()/gi;
// window.bar/category (2) + tabs.js funcs (9) + settings.js funcs (6) + search openUrl (1) + launcher openUrl (1).
const INLINE_HANDLER_JS_COUNT = 19;
// onkeyup/onchange (6) + onclick: tabs (7) + settings (2) + 404 openUrl (1).
// openAboutBlank stays in settings.js but no longer has an inline caller in HTML.
const INLINE_HANDLER_HTML_COUNT = 16;

function createHandlerRenames() {
  const names = [...new Set([...Object.values(INLINE_HANDLER_WINDOW).flat(), ...Object.values(INLINE_HANDLER_FUNCS).flat()])];
  return new Map(names.map(name => [name, `_${randomBytes(5).toString("hex")}`]));
}

// Strings and comments become same-length spaces so token matching only ever hits code, never a
// name that also appears in a string (e.g. "AB" inside an alert) or a property (e.g. .reload).
function maskJsStrings(source) {
  const n = source.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "*") {
      const e = source.indexOf("*/", i + 2);
      const stop = e < 0 ? n : e + 2;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      let j = i;
      while (j < n && source[j] !== "\n") j++;
      out += " ".repeat(j - i);
      i = j;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      const stop = Math.min(j + 1, n);
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// window.X (bar/category) are targeted exact strings. Function identifiers are renamed only at
// code positions, excluding method access (the leading dot) and string occurrences (via the mask).
function applyHandlerDefs(source, basename, renames) {
  let out = source;
  let changed = 0;
  for (const name of INLINE_HANDLER_WINDOW[basename] ?? []) {
    const from = `window.${name}`;
    const n = out.split(from).length - 1;
    out = replaceAll(out, from, `window.${renames.get(name)}`);
    changed += n;
  }
  for (const name of INLINE_HANDLER_FUNCS[basename] ?? []) {
    const masked = maskJsStrings(out);
    const re = new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, "g");
    out = out.replace(re, (match, offset) => {
      if (masked.slice(offset, offset + name.length) !== name) return match;
      changed++;
      return renames.get(name);
    });
  }
  return { source: out, changed };
}

function applyHandlerAttrs(html, renames) {
  let count = 0;
  const out = html.replace(INLINE_HANDLER_ATTR, (match, lead, fn, tail) => {
    if (!renames.has(fn)) return match;
    count++;
    return `${lead}${renames.get(fn)}${tail}`;
  });
  return { html: out, count };
}

// data-tab-id is app-owned and lives only in tabs.js, as dataset.tabId and [data-tab-id='...'].
// The opaque suffix has no hyphens, so dataset.<suffix> maps cleanly to data-<suffix>.
function createTabAttr() {
  return `t${randomBytes(4).toString("hex")}`;
}

function applyTabAttr(source, attr) {
  const ds = source.split("dataset.tabId").length - 1;
  const kb = source.split("data-tab-id").length - 1;
  if (!ds || !kb) throw new CodecPatchError(`tabs.js: expected dataset.tabId and data-tab-id, found ${ds}/${kb}. Upstream changed.`);
  return replaceAll(replaceAll(source, "dataset.tabId", `dataset.${attr}`), "data-tab-id", `data-${attr}`);
}

// Only to keep "uv" and "sj" out of the emitted JS: javascript-obfuscator leaves strings
// shorter than three characters inline. The stored value is opaque already, so the pair is
// fixed rather than per build.
const PROXY_CHOICE_VALUES = { uv: "k3d", sj: "w9p" };
const PROXY_CHOICE_LITERAL = /(["'`])(uv|sj)\1/g;
const PROXY_CHOICE_COUNTS = { js: 9, html: 2 };

function applyProxyChoiceValues(source) {
  let count = 0;
  const out = source.replace(PROXY_CHOICE_LITERAL, (match, quote, name) => {
    count++;
    return `${quote}${PROXY_CHOICE_VALUES[name]}${quote}`;
  });
  return { source: out, count };
}

// Per-build opaque page routes. build.js generates one map, writes it to the manifest for the
// server, and rewrites the clean route literals in the application JS so the navbar and every
// in-app navigation point at the same opaque paths. "/" (root) and "/play.html" (a compatibility
// alias for the games page) are deliberately left clean and are not part of this map.
const PAGE_ROUTES = ["/apps", "/games", "/tabs", "/settings", "/home"];

function createPageRoutes(registry) {
  const map = {};
  const used = new Set();
  for (const clean of PAGE_ROUTES) {
    let token;
    do {
      token = `${BASE}/${randomItem("abcdefghijklmnopqrstuvwxyz".split(""))}${randomBytes(3).toString("hex")}`;
    } while (used.has(token) || registry.paths.has(token) || registry.topDirs.has(token.slice(BASE.length + 1)));
    used.add(token);
    registry.paths.add(token);
    map[clean] = token;
  }
  return map;
}

function createWispPath(registry) {
  let token;
  let name;
  do {
    name = `${randomItem("abcdefghijklmnopqrstuvwxyz".split(""))}${randomBytes(4).toString("hex")}`;
    token = `${BASE}/${name}/`;
  } while (registry.paths.has(token) || registry.topDirs.has(name));
  registry.paths.add(token);
  return token;
}

const WISP_PATH_LITERAL = "/wisp/`";
const BUILT_WISP_DECLARATION = /const BUILT_WISP = null;/;
function applyBuiltWisp(source, lists) {
  if (!BUILT_WISP_DECLARATION.test(source)) throw new CodecPatchError("search.js: BUILT_WISP declaration not found. Upstream changed.");
  return source.replace(BUILT_WISP_DECLARATION, () => `const BUILT_WISP = ${encodeWispLists(lists)};`);
}

function applyWispPath(source, wispPath) {
  const found = source.split(WISP_PATH_LITERAL).length - 1;
  if (found !== 1) throw new CodecPatchError(`search.js: expected one Wisp path literal, found ${found}. Upstream changed.`);
  return source.replace(WISP_PATH_LITERAL, () => wispPath + "`");
}

// Quoted-literal rewrites, so a route token can never match inside an asset path such as
// "/assets/json/apps.min.json". Both the "/x" form (pathname comparisons, navigate targets) and the
// navbar "/./x" form are covered; the bare "tabs" in launcher.js is a relative navigation target
// that must become the absolute, opaque tabs route.
function routeRewriteTable(routes) {
  return [
    [`"/./games"`, `"${routes["/games"]}"`],
    [`"/./apps"`, `"${routes["/apps"]}"`],
    [`"/./settings"`, `"${routes["/settings"]}"`],
    [`"/games"`, `"${routes["/games"]}"`],
    [`"/apps"`, `"${routes["/apps"]}"`],
    [`"/settings"`, `"${routes["/settings"]}"`],
    [`"/tabs"`, `"${routes["/tabs"]}"`],
    [`"/home"`, `"${routes["/home"]}"`],
    [`"tabs"`, `"${routes["/tabs"]}"`],
  ];
}
const ROUTE_REWRITE_COUNT = 16;

const BASE_LITERALS = {
  "main.js": [
    ['location.pathname !== "/"', 2],
    ['location.replace("/")', 2],
    ['shellFrame.src = "/"', 1],
  ],
  "sw.js": [
    ['"/not-found.html"', 1],
    ['"/block.html"', 1],
  ],
  "tabs.js": [['"/block.html"', 1]],
};

function applyBaseLiterals(source, basename) {
  let out = source;
  for (const [literal, expected] of BASE_LITERALS[basename] ?? []) {
    const found = out.split(literal).length - 1;
    if (found !== expected) throw new CodecPatchError(`${basename}: expected ${expected} of ${literal} for --base, found ${found}. Upstream changed.`);
    out = replaceAll(out, literal, literal.replace(/"\/(?=[^"]*")/, `"${BASE}/`));
  }
  return out;
}

function applyRouteRewrites(source, table) {
  let count = 0;
  let out = source;
  for (const [from, to] of table) {
    const n = out.split(from).length - 1;
    if (n) {
      out = replaceAll(out, from, to);
      count += n;
    }
  }
  return { source: out, count };
}

function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/*
const TITLE_ELEMENT = /(<title\b[^>]*>)[\s\S]*?(<\/title>)/gi;
function stripTitleText(html) {
  let count = 0;
  const out = html.replace(TITLE_ELEMENT, (_match, open, close) => {
    count += 1;
    return open + close;
  });
  return { html: out, count };
}

const TITLE_ATTR = /\stitle\s*=\s*("[^"]*"|'[^']*')/gi;
function stripTitleAttributes(html) {
  let count = 0;
  const out = html.replace(TITLE_ATTR, () => {
    count += 1;
    return "";
  });
  return { html: out, count };
}
*/
// scramjet.all.js strips this with a hardcoded `e.slice(14)`, so the replacement must keep
// the same length, and stay lowercase because setAttribute lowercases.
const SCRAMJET_ATTR_PREFIX = "scramjet-attr";
const SCRAMJET_IDB_NAME = "$scramjet";
const ACTIVE_DB_DECLARATION = `const ACTIVE_SCRAMJET_DB_NAME = "${SCRAMJET_IDB_NAME}";`;
function applyActiveScramjetName(source, idbName) {
  const found = source.split(ACTIVE_DB_DECLARATION).length - 1;
  if (found !== 1) throw new CodecPatchError(`settings.js: expected one ACTIVE_SCRAMJET_DB_NAME declaration, found ${found}. Upstream changed.`);
  return source.replace(ACTIVE_DB_DECLARATION, () => `const ACTIVE_SCRAMJET_DB_NAME = "${idbName}";`);
}

const SCRAMJET_SYMBOL_KEYS = ["scramjet client global", "scramjet frame handle", "scramjet original onevent function", "scramjet realm pollutant"];
const SCRAMJET_LOG_STRINGS = ['"initializing scramjet client"'];

function createIdentifierRenames() {
  return new Map(RENAMED_IDENTIFIERS.map(name => [name, `_${randomBytes(5).toString("hex")}`]));
}

function createScramjetStrings() {
  const attr = randomItem("abcdefghijklmnopqrstuvwxyz".split("")) + randomBytes(6).toString("hex");
  if (attr.length !== SCRAMJET_ATTR_PREFIX.length) throw new Error(`attribute prefix must stay ${SCRAMJET_ATTR_PREFIX.length} chars to keep slice(14) correct, got ${attr.length}`);
  return {
    attr,
    idb: `_${randomBytes(5).toString("hex")}`,
    symbols: new Map(SCRAMJET_SYMBOL_KEYS.map(key => [key, randomBytes(8).toString("hex")])),
  };
}

// The lookarounds stop isScramjet matching inside isScramjetEnabled.
function escapeRegExp(text) {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function applyIdentifierRenames(source, renames) {
  let out = source;
  for (const [from, to] of renames) out = out.replace(new RegExp(`(?<![\\w$])${escapeRegExp(from)}(?![\\w$])`, "g"), to);
  return out;
}

function patchProxyCodecs(content, basename, proxyCodecs, scramjetGlobals) {
  if (basename === "uv.config.js") {
    const { codec, key } = parseCodecSpec(proxyCodecs.uv);
    const uvCodec = getUrlCodecFunctions(codec, key);
    content = patchOrFail(content, /encodeUrl:\s*Ultraviolet\.codec\.\w+\.encode,/, `encodeUrl: ${uvCodec.encode},`, "uv.config.js encodeUrl");
    content = patchOrFail(content, /decodeUrl:\s*Ultraviolet\.codec\.\w+\.decode,/, `decodeUrl: ${uvCodec.decode},`, "uv.config.js decodeUrl");
  }

  if (basename === "scramjet.config.js") {
    const { codec, key } = parseCodecSpec(proxyCodecs.scramjet);
    const sjCodec = getUrlCodecFunctions(codec, key);
    const globals = Object.entries(scramjetGlobals)
      .map(([name, value]) => `    ${name}: ${JSON.stringify(value)},`)
      .join("\n");
    content = patchOrFail(content, /codec:\s*\{[\s\S]*?\},\s*files:/, `codec: {\n    encode: ${sjCodec.encode},\n    decode: ${sjCodec.decode},\n  },\n  globals: {\n${globals}\n  },\n  files:`, "scramjet.config.js codec");
  }

  return content;
}

// sw.js importScripts six files into one scope and inline scripts share window, so the
// obfuscator's hex identifiers collide. Give each file its own prefix.
function identifiersPrefixFor(scopeKey) {
  return `_${createHash("sha1").update(scopeKey).digest("hex").slice(0, 8)}_`;
}

async function minifyVendor(source, { module, aggressive, propertyMangle }) {
  const result = await minify(source, vendorTerserOptions({ module, aggressive, propertyMangle }));
  if (!result.code) throw new Error("Terser returned empty output");
  return result.code;
}

async function assertParses(source, { module }) {
  await minify(source, { module, compress: false, mangle: false, format: { comments: true } });
}

function baseToRuntime(source) {
  const skipRegex = prev => prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev);
  const quoted = (body, quote) => {
    if (!body.includes(BASE_PLACEHOLDER)) return `${quote}${body}${quote}`;
    const parts = body.split(BASE_PLACEHOLDER);
    const pieces = [];
    parts.forEach((part, index) => {
      if (index) pieces.push("self.__B");
      if (part) pieces.push(`${quote}${part}${quote}`);
    });
    return `(${pieces.join("+")})`;
  };
  const scan = (start, stopAtBrace) => {
    let out = "";
    let prev = "";
    let depth = 0;
    let i = start;
    while (i < source.length) {
      const c = source[i];
      if (stopAtBrace && c === "}" && depth === 0) return { out, end: i };
      if (c === "/" && source[i + 1] === "/") {
        const end = source.indexOf(String.fromCharCode(10), i);
        const stop = end === -1 ? source.length : end;
        out += source.slice(i, stop);
        i = stop;
        continue;
      }
      if (c === "/" && source[i + 1] === "*") {
        const end = source.indexOf("*/", i + 2);
        const stop = end === -1 ? source.length : end + 2;
        out += source.slice(i, stop);
        i = stop;
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
        out += quoted(source.slice(i + 1, j), c);
        i = j + 1;
        prev = c;
        continue;
      }
      if (c === "`") {
        let j = i + 1;
        let text = "";
        let literal = "";
        const flush = () => {
          text += literal.split(BASE_PLACEHOLDER).join("${self.__B}");
          literal = "";
        };
        while (j < source.length && source[j] !== "`") {
          if (source[j] === "\\") {
            literal += source.slice(j, j + 2);
            j += 2;
          } else if (source[j] === "$" && source[j + 1] === "{") {
            flush();
            const inner = scan(j + 2, true);
            text += "${" + inner.out + "}";
            j = inner.end + 1;
          } else {
            literal += source[j++];
          }
        }
        flush();
        out += "`" + text + "`";
        i = j + 1;
        prev = "`";
        continue;
      }
      if (c === "/" && skipRegex(prev)) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length && (inClass || source[j] !== "/")) {
          if (source[j] === "\\") j++;
          else if (source[j] === "[") inClass = true;
          else if (source[j] === "]") inClass = false;
          j++;
        }
        j++;
        while (/[a-z]/i.test(source[j] ?? "")) j++;
        out += source.slice(i, j);
        i = j;
        prev = "x";
        continue;
      }
      if (c === "{") depth++;
      if (c === "}") depth--;
      out += c;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
    return { out, end: i };
  };
  return scan(0, false).out;
}

const PROXY_CODE_PATTERN = /proxy|scramjet|wisp|ultraviolet|__uv|\buv\.|epoxy|libcurl|baremux|bare-?mux|unblock|cloak|interstellar|\bsj\b/i;

function renameTopLevelDecls(source, reserved) {
  const masked = maskJsStrings(source);
  const inTemplate = name => new RegExp("\\$\\{[^}]*(?<![A-Za-z0-9_$])" + name.replace(/[$]/g, "[$]") + "(?![A-Za-z0-9_$])").test(source);
  const names = [...new Set([...masked.matchAll(APP_DECLARATION)].map(match => match[1]))].filter(name => !reserved.includes(name) && !inTemplate(name));
  if (!names.length) return source;
  const fresh = new Map(names.map(name => [name, `_${randomBytes(5).toString("hex")}`]));
  const pattern = new RegExp(`(?<![A-Za-z0-9_$])(?<!(?<!\\.\\.)\\.)(${names.map(name => name.replace(/[$]/g, "[$]")).join("|")})(?![A-Za-z0-9_$])`, "g");
  let out = "";
  let last = 0;
  for (const match of masked.matchAll(pattern)) {
    out += source.slice(last, match.index) + fresh.get(match[1]);
    last = match.index + match[1].length;
  }
  return out + source.slice(last);
}

// Top-level names are mangled too (every function gets a new name). Anything another script or
// an inline HTML handler uses by name is in reserved and keeps it.
const APP_DECLARATION = /^(?:export\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm;

function appReservedNames(entries, extra, htmlSources) {
  const reserved = new Set(extra);
  for (const entry of entries) {
    for (const [, name] of entry.output.matchAll(APP_DECLARATION)) {
      const re = new RegExp("(?<![A-Za-z0-9_$])" + name.replace(/[$]/g, "[$]") + "(?![A-Za-z0-9_$])");
      const used = entries.some(other => other !== entry && re.test(other.output)) || htmlSources.some(html => re.test(html));
      if (used) reserved.add(name);
    }
  }
  return [...reserved];
}

async function runObfuscator(source, scopeKey, reserved = []) {
  const minified = await minify(source, {
    compress: { drop_console: false, passes: 2 },
    mangle: true,
    format: { comments: false },
  });
  if (!minified.code) throw new Error("Terser returned empty output");
  if (!PROXY_CODE_PATTERN.test(minified.code)) return minified.code;

  const obfuscated = JavaScriptObfuscator.obfuscate(minified.code, {
    identifiersPrefix: identifiersPrefixFor(scopeKey),
    compact: true,
    controlFlowFlattening: false,
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: false,
    identifierNamesGenerator: "mangled-shuffled",
    renameGlobals: false,
    selfDefending: false,
    splitStrings: false,
    stringArray: true,
    stringArrayEncoding: ["base64"],
    stringArrayThreshold: 1,
    transformObjectKeys: true,
    unicodeEscapeSequence: false,
  });
  return obfuscated.getObfuscatedCode();
}

function shouldProcessInlineScript(attrs) {
  if (/\bsrc\s*=/i.test(attrs)) return false;

  const typeMatch = attrs.match(/\btype\s*=\s*(["']?)([^"'\s>]+)\1/i);
  if (!typeMatch) return true;

  const type = typeMatch[2].toLowerCase();
  return ["text/javascript", "application/javascript", "module"].includes(type);
}

function scopeHomeScript(source) {
  return `(function () {\n${source}\n})();\n`;
}

async function obfuscateInlineScripts(html, htmlName) {
  const scripts = [];
  let index = 0;

  const protectedHtml = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (match, attrs, source) => {
    const token = `___HTML_SCRIPT_${index++}___`;
    scripts.push({ token, match, attrs, source });
    return token;
  });

  const processedScripts = await Promise.all(
    scripts.map(async script => {
      if (!script.source.trim() || !shouldProcessInlineScript(script.attrs)) return [script.token, script.match];

      try {
        const obfuscated = await runObfuscator(DYNAMIC_BASE ? baseToRuntime(script.source) : script.source, `${htmlName}#${script.token}`);
        return [script.token, `<script${script.attrs}>${obfuscated}</script>`];
      } catch (err) {
        console.warn(chalk.yellow(`  ! inline script skipped: ${err.message}`));
        return [script.token, script.match];
      }
    }),
  );

  let output = protectedHtml;
  // Function replacement, never a string: obfuscated code contains `$&`/`$\``/`$'`, which
  // String.replace would expand.
  for (const [token, script] of processedScripts) output = output.replace(token, () => script);
  return output;
}

function stripComments(text) {
  let previous;
  do {
    previous = text;
    text = text.replace(/<!--(?!\[if\b)[\s\S]*?-->/gi, "");
  } while (text !== previous);
  return text;
}

function minifyHtml(html) {
  const blocks = [];
  let index = 0;

  const protectBlock = block => {
    const token = `___HTML_BLOCK_${index++}___`;
    blocks.push([token, block]);
    return token;
  };

  let output = stripComments(html.replace(/<(script|style|pre|textarea)\b[\s\S]*?<\/\1>/gi, protectBlock))
    .replace(/\s{2,}/g, " ")
    .replace(/>\s+</g, "><")
    .replace(/\s+\/>/g, "/>")
    .trim();

  for (const [token, block] of blocks) output = output.replace(token, () => block);
  return output;
}

function shiftFontFamilies(css) {
  return css.replace(/@import\s+url\(\s*(["']?)https:\/\/fonts\.googleapis\.com\/[^)]*\1\s*\)\s*;?/gi, "").replace(/(["']?)(Inter|Poppins)\1(?=\s*(?:,|;))/gi, () => `"${ACTIVE_FONT_FAMILY}"`);
}

const SETTINGS_KEYWORDS = ["cloaking", "cloaked", "cloak"];

function swapKeyword(text, tok) {
  const chars = [...text];
  const lower = text.toLowerCase();
  const out = chars.slice();
  let from = 0;
  for (let idx = lower.indexOf(tok, from); idx !== -1; idx = lower.indexOf(tok, from)) {
    from = idx + 1;
    const picks = [];
    for (let j = 0; j < tok.length && picks.length < 2; j++) {
      if (KEYWORD_LOOKALIKES[chars[idx + j]] && chars[idx + j].toLowerCase() !== "l") picks.push(j);
    }
    if (!picks.length)
      picks.push(
        ...[...tok]
          .map((_, j) => j)
          .filter(j => KEYWORD_LOOKALIKES[chars[idx + j]])
          .slice(0, 1),
      );
    for (const j of picks) out[idx + j] = KEYWORD_LOOKALIKES[chars[idx + j]];
  }
  return out.join("");
}

function swapSettingsKeywords(html) {
  const blocks = [];
  const guarded = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, block => {
    blocks.push(block);
    return `<kw-skip data-i="${blocks.length - 1}"></kw-skip>`;
  });
  const swapped = guarded.replace(/>([^<>]+)</g, (_match, text) => {
    let out = text.replace(/&#(\d+);/g, (m, d) => (/[<>&]/.test(String.fromCodePoint(+d)) ? m : String.fromCodePoint(+d)));
    for (const tok of SETTINGS_KEYWORDS) out = swapKeyword(out, tok);
    return `>${out}<`;
  });
  return swapped.replace(/<kw-skip data-i="(\d+)"><\/kw-skip>/g, (_, i) => blocks[+i]);
}

function swapLetters(text, count) {
  const chars = [...text];
  const picks = [];
  for (let j = 0; j < chars.length && picks.length < count; j++) {
    if (PLACEHOLDER_LOOKALIKES[chars[j]]) picks.push(j);
  }
  for (const j of picks) chars[j] = PLACEHOLDER_LOOKALIKES[chars[j]];
  return chars.join("");
}

function swapCloakLabels(html) {
  const marker = html.indexOf('<option value="Thesaurus">Default</option>');
  if (marker < 0) throw new Error("settings.html: cloak dropdown not found");
  const start = html.lastIndexOf("<select", marker);
  const end = html.indexOf("</select>", marker);
  const block = html.slice(start, end).replace(/(<option\b[^>]*>)([^<]*)(<\/option>)/g, (_match, open, label, close) => open + swapLetters(label, 2) + close);
  return html.slice(0, start) + block + html.slice(end);
}

function shiftText(text) {
  return text
    .split(/(&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);)/i)
    .map((part, index) => (index % 2 ? part : [...part].map(ch => ACTIVE_FONT_ENCODE.get(ch) ?? ch).join("")))
    .join("");
}

function obfuscateTextNodes(html) {
  return html.replace(/>([^<>]+)</g, (_match, text) => {
    if (!text.trim()) return `>${text}<`;
    return `>${shiftText(text)}<`;
  });
}

const PLACEHOLDER_LOOKALIKES = {
  a: "а",
  c: "с",
  e: "е",
  i: "і",
  o: "о",
  p: "р",
  x: "х",
  y: "у",
  A: "А",
  B: "В",
  C: "С",
  E: "Е",
  H: "Н",
  K: "К",
  M: "М",
  O: "О",
  P: "Р",
  T: "Т",
  X: "Х",
};

const KEYWORD_LOOKALIKES = {
  ...PLACEHOLDER_LOOKALIKES,
  u: "ս",
  U: "Ս",
  r: "ր",
  R: "Ր",
  l: "Ӏ",
  L: "Ӏ",
  k: "к",
};

const DETECTOR_TRIGGER_TOKENS = ["ultraviolet", "scramjet", "baremux", "libcurl", "unblock", "proxy", "epoxy", "wisp", "bare", "enter", "url"].sort((a, b) => b.length - a.length);

function obfuscatePlaceholder(value) {
  if (value.includes("&")) throw new CodecPatchError(`placeholder ${JSON.stringify(value)} contains "&". Entity-aware swaps are not implemented.`);
  const seed = fnv1a(value);
  const chars = [...value];
  const lower = value.toLowerCase();
  const keywordGlyph = new Map();
  for (const tok of DETECTOR_TRIGGER_TOKENS) {
    let from = 0;
    for (let idx = lower.indexOf(tok, from); idx !== -1; idx = lower.indexOf(tok, from)) {
      from = idx + 1;
      for (let j = 0; j < tok.length; j++) {
        const glyph = KEYWORD_LOOKALIKES[chars[idx + j]];
        if (glyph) {
          keywordGlyph.set(idx + j, glyph);
          break;
        }
      }
    }
  }
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    if (keywordGlyph.has(i)) {
      out += keywordGlyph.get(i);
      continue;
    }
    let c = chars[i];
    if ((seed + i) % 3 === 0 && PLACEHOLDER_LOOKALIKES[c]) c = PLACEHOLDER_LOOKALIKES[c];
    out += c;
  }
  for (const tok of DETECTOR_TRIGGER_TOKENS) {
    const re = new RegExp(tok, "i");
    if (re.test(out)) throw new CodecPatchError(`placeholder ${JSON.stringify(value)} still exposes trigger token "${tok}" after obfuscation`);
  }
  return out;
}

function obfuscateAttributeValues(html) {
  const valueAttrs = "alt|aria-label|class|content|crossorigin|href|id|method|name|onclick|onchange|onkeyup|placeholder|rel|src|style|title|type|value";
  const attrPattern = new RegExp(`\\s(${valueAttrs})=(["'])(.*?)\\2`, "gis");

  return html.replace(/<([a-z][\w:-]*)([^<>]*)>/gi, (tag, name, attrs) => {
    if (/^style$/i.test(name)) return tag;

    const encodedAttrs = attrs.replace(attrPattern, (_match, attrName, quote, value) => {
      if (!value) return ` ${attrName}=${quote}${value}${quote}`;
      if (DYNAMIC_BASE && value.includes(BASE_PLACEHOLDER)) return ` ${attrName}=${quote}${value}${quote}`;
      // Shifted attributes: placeholder (with its look-alike letters), aria-label, and title. A title is
      // renamed to a per-build attribute, so the browser's native tooltip never sees the encoded text.
      const lower = attrName.toLowerCase();
      if (lower === "title") return ` ${ACTIVE_TITLE_ATTR}=${quote}${shiftText(value)}${quote}`;
      const shown = lower === "placeholder" ? shiftText(obfuscatePlaceholder(value)) : lower === "aria-label" ? shiftText(value) : value;
      return ` ${attrName}=${quote}${shown}${quote}`;
    });

    return `<${name}${encodedAttrs}>`;
  });
}

function obfuscateHtmlMarkup(html) {
  const blocks = [];
  let index = 0;

  const protectBlock = block => {
    const token = `<html-obfuscation-block data-index="${index++}"></html-obfuscation-block>`;
    blocks.push([token, block]);
    return token;
  };

  let output = html.replace(/<(script|style|pre|textarea|title)\b[\s\S]*?<\/\1>/gi, protectBlock);
  output = obfuscateAttributeValues(output);
  output = obfuscateTextNodes(output);

  for (const [token, block] of blocks) output = output.replace(token, () => block);
  return output;
}

function vendorMapForDist(manifest) {
  const { scramjet, uv } = manifest.scopes;
  return { ...manifest, scopes: { uv, eng: scramjet } };
}

async function obfuscateHtml(html, htmlName) {
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_match, open, css, close) => `${open}${shiftFontFamilies(css)}${close}`);
  html = html.replace(/\sstyle=(["'])(.*?)\1/gi, (_match, quote, css) => ` style=${quote}${shiftFontFamilies(css)}${quote}`);
  const fontRuntime = `<link rel="preload" href="${ACTIVE_TEXT_FONT_URL}" as="font" type="font/ttf" crossorigin><style>@font-face{font-family:"${ACTIVE_FONT_FAMILY}";src:url("${ACTIVE_TEXT_FONT_URL}") format("truetype");font-style:normal;font-weight:100 900;font-display:swap}body:not([${ACTIVE_FONT_ATTR}]){visibility:hidden}body,body *:not(i):not(svg):not(input):not(textarea):not(pre):not(code):not([class*="fa-"]){font-family:system-ui,sans-serif!important}body[${ACTIVE_FONT_ATTR}],body[${ACTIVE_FONT_ATTR}] *:not(i):not(svg):not(input):not(textarea):not(pre):not(code):not([class*="fa-"]){font-family:"${ACTIVE_FONT_FAMILY}",sans-serif!important}input,textarea{font-family:system-ui,sans-serif!important}input::placeholder,textarea::placeholder{font-family:"${ACTIVE_FONT_FAMILY}",sans-serif!important}pre,code{font-family:monospace!important}</style><script>${ACTIVE_TEXT_FONT_RUNTIME}</script>`;
  html = html.replace(/<head\b[^>]*>/i, head => `${head}${fontRuntime}`);
  const output = obfuscateHtmlMarkup(minifyHtml(await obfuscateInlineScripts(html, htmlName)));
  assertNoPlainKeywords(output, htmlName);
  return output;
}

function containsWordAsString(buffer, word) {
  const runs = buffer.toString("latin1").match(new RegExp(`[\\x20-\\x7e]{${word.length},}`, "g")) ?? [];
  return runs.some(run => run.toLowerCase().includes(word));
}

// Words that must not appear as literal visible text in a built page. Checked on the output, so a
// text node that skipped the font shift fails the build.
const PLAIN_KEYWORDS = ["scramjet", "ultraviolet", "wisp", "epoxy", "libcurl", "baremux", "proxy", "interstellar"];

function assertNoPlainKeywords(html, htmlName) {
  const visible = html
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .toLowerCase();
  const placeholders = [...html.matchAll(/\s(?:placeholder|aria-label)=(["'])(.*?)\1/gis)]
    .map(match => match[2])
    .join(" ")
    .toLowerCase();
  const leaked = PLAIN_KEYWORDS.filter(word => visible.includes(word) || placeholders.includes(word));
  if (leaked.length) throw new CodecPatchError(`${htmlName}: visible text still contains ${leaked.join(", ")}. Text is not being font-shifted.`);
}

async function collectFiles(dir, predicate) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(full, predicate)));
    else if (predicate(entry.name)) files.push(full);
  }
  return files;
}

const getJsFiles = dir => collectFiles(dir, name => name.endsWith(".js"));
const getHtmlFiles = dir => collectFiles(dir, name => name.endsWith(".html"));

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const SCRAMJET_SHARED_NAMES = [
  { from: "scramitize", js: 1, config: 1, wasm: 2 },
  { from: "$scramerr", js: 1, config: 0, wasm: 1 },
  { from: "scramtag", js: 5, config: 0, wasm: 3 },
  { from: "$scramdbg", js: 1, config: 0, wasm: 0 },
  { from: "rewriter_rewrite_js", js: 2, config: 0, wasm: 2 },
  { from: "__wbg_rewriter_free", js: 2, config: 0, wasm: 1 },
  { from: "strictRewrites", js: 1, config: 0, wasm: 1 },
  { from: "destructureRewrites", js: 1, config: 0, wasm: 1 },
];

function createScramjetSharedNames() {
  if (process.env.SJ_KEEP_NAMES === "1") return [];
  return SCRAMJET_SHARED_NAMES.map(entry => {
    const lead = entry.from.startsWith("$") ? "$" : "_";
    return {
      ...entry,
      to:
        lead +
        randomBytes(Math.ceil(entry.from.length / 2))
          .toString("hex")
          .slice(0, entry.from.length - 1),
    };
  });
}

function applyScramjetSharedNames(source, names, kind, id) {
  let out = source;
  for (const entry of names) {
    const found = out.split(entry.from).length - 1;
    if (found !== entry[kind]) throw new CodecPatchError(`${id}: expected ${entry[kind]} occurrences of ${entry.from}, found ${found}. Upstream changed.`);
    out = replaceAll(out, entry.from, entry.to);
    if (out.includes(entry.from)) throw new CodecPatchError(`${id}: ${entry.from} survived the rewrite.`);
  }
  return out;
}

const SCRAMJET_WASM_LABELS = [
  ["scramjet.codec.encode", 1],
  ["scramjet.flagEnabled", 2],
  ["url rewriter output", 1],
  ["url rewriter error", 1],
];

function blankScramjetWasmLabels(text, id) {
  let out = text;
  for (const [label, count] of SCRAMJET_WASM_LABELS) {
    const found = out.split(label).length - 1;
    if (found !== count) throw new CodecPatchError(`${id}: expected ${count} occurrences of the label ${JSON.stringify(label)}, found ${found}. Upstream changed.`);
    out = replaceAll(out, label, " ".repeat(label.length));
  }
  return out;
}

function patchScramjetWasm(buffer, names, id) {
  const patched = Buffer.from(blankScramjetWasmLabels(applyScramjetSharedNames(buffer.toString("latin1"), names, "wasm", id), id), "latin1");
  if (patched.length !== buffer.length) throw new CodecPatchError(`${id}: the wasm changed size (${buffer.length} -> ${patched.length}).`);
  return patched;
}

const SCRAMJET_DEBUG_PRELUDE = `;(function(){var P="[Scramjet Debug]",seen={},budget=12;
function emit(k,l,d){if(seen[k]||budget<=0)return;seen[k]=1;budget--;try{console.error(P+" ("+(typeof document==="undefined"?"service-worker":"page")+") "+l+" "+JSON.stringify(d))}catch(e){}}
function trim(s){return String(s||"").split(String.fromCharCode(10)).slice(0,9)}
function real(u){try{return new URL(u).origin===location.origin}catch(e){return false}}
function under(u,pre){return String(u).indexOf(location.origin+pre)===0}
globalThis.__sjdbg={
client:function(c){try{var depth=0,w=self;while(w.parent&&w.parent!==w){depth++;w=w.parent}var fe=null;try{fe=self.frameElement?{tag:self.frameElement.tagName,sandbox:!!self.frameElement.getAttribute("sandbox"),name:self.frameElement.name||""}:null}catch(e){}
emit("client:"+location.href,"client up",{realHref:location.href.slice(0,150),decodedUrl:String(c.url).slice(0,150),frameDepth:depth,frameElement:fe})}catch(e){emit("client-err","client probe failed",String(e))}},
rw:function(input,base,resolved,pre){try{if(resolved.origin===location.origin&&!under(resolved.href,pre)){emit("rw:"+input,"URL resolved against the REAL origin",{input:String(input).slice(0,200),base:String(base).slice(0,200),resolved:resolved.href.slice(0,200),stack:trim(new Error().stack)})}else if(real(base)&&!under(base,pre)){emit("rwb:"+base,"rewriteUrl base is the REAL origin",{input:String(input).slice(0,200),base:String(base).slice(0,200),stack:trim(new Error().stack)})}}catch(e){}},
meta:function(m,orig){try{var r=m.url;if(real(orig)){emit("meta-bad:"+orig,"import.meta rewritten with a REAL-origin URL",{realUrl:String(r).slice(0,200),original:String(orig).slice(0,200)})}emit("meta-first","import.meta.url mapping (first module)",{realUrl:String(r).slice(0,200),original:String(orig).slice(0,200)})}catch(e){}},
metaFail:function(m,orig){emit("meta-fail","import.meta.url could not be overridden",{wanted:String(orig).slice(0,200),got:String(m.url).slice(0,200)})},
imp:function(base,spec,resolved){try{if(real(resolved)||real(base)){emit("imp:"+resolved,"dynamic import resolved against the REAL origin",{base:String(base).slice(0,200),specifier:String(spec).slice(0,200),resolved:String(resolved).slice(0,200),stack:trim(new Error().stack)})}}catch(e){}},
rwok:function(url,mod,errs,out){try{var n=errs&&errs.length||0;var txt=typeof out==="string"?out:(out&&out.length<3000000?new TextDecoder().decode(out):"");var raw=txt.split("import.meta.url").length-1;if(n||raw){emit("rwok:"+url,"rewrite finished with problems",{url:String(url).slice(0,200),module:!!mod,parseErrors:n,firstErrors:(errs||[]).slice(0,2).map(String),rawImportMetaUrl:raw,outputBytes:out&&out.length})}}catch(e){}},
rwfail:function(url,mod,err,src){try{emit("rwfail:"+url,"rewriteJs THREW; source passed through UNREWRITTEN",{url:String(url).slice(0,200),module:!!mod,message:String(err&&err.message||err).slice(0,300),sourceBytes:src&&src.length})}catch(e){}},
sw:function(req,client,decoded,dec){try{var rd="";try{rd=req.referrer?dec(req.referrer):""}catch(e){rd="(decode failed)"}emit("sw","service worker blocked a same-origin fetch",{request:req.url.slice(0,220),destination:req.destination,mode:req.mode,referrer:String(req.referrer).slice(0,220),referrerDecoded:String(rd).slice(0,220),clientUrl:client?String(client.url).slice(0,220):null,decodedTarget:String(decoded).slice(0,220)})}catch(e){}}
}})();
`;

const SJ_DEBUG = process.env.SJ_DEBUG === "1" || process.argv.includes("--debug");

const NAVIGATION_LIST_END = 'r("NavigationTransition"))}';
function hideNavigationPrecommit(source) {
  if (source.split(NAVIGATION_LIST_END).length - 1 !== 1) throw new CodecPatchError("scramjet.all.js: the disabled Navigation API list was not found exactly once. Upstream changed.");
  return source.replace(NAVIGATION_LIST_END, () => 'r("NavigationTransition"),r("NavigationPrecommitController"))}');
}

const SCRAMJET_IDB_OPEN_WITH_STORES = /\(0,[a-z]\.P2\)\("\$scramjet",1,(\{upgrade\(e\)\{[^{}]*\}\})\)/g;
const SCRAMJET_IDB_OPEN_BARE = /\(0,[a-z]\.P2\)\("\$scramjet",1\)/g;
const SCRAMJET_IDB_BARE_OPEN_COUNT = 5;
function ensureScramjetStores(source) {
  const full = [...source.matchAll(SCRAMJET_IDB_OPEN_WITH_STORES)];
  if (full.length !== 1) throw new CodecPatchError(`scramjet.all.js: expected exactly one IndexedDB open with an upgrade handler, found ${full.length}. Upstream changed.`);
  const handler = full[0][1];
  for (const store of ["config", "cookies", "redirectTrackers", "referrerPolicies", "publicSuffixList"]) {
    if (!handler.includes(`"${store}"`)) throw new CodecPatchError(`scramjet.all.js: the upgrade handler no longer creates the ${store} store. Upstream changed.`);
  }
  const bare = source.match(SCRAMJET_IDB_OPEN_BARE)?.length ?? 0;
  if (bare !== SCRAMJET_IDB_BARE_OPEN_COUNT) throw new CodecPatchError(`scramjet.all.js: expected ${SCRAMJET_IDB_BARE_OPEN_COUNT} IndexedDB opens without an upgrade handler, found ${bare}. Upstream changed - update SCRAMJET_IDB_BARE_OPEN_COUNT.`);
  const out = source.replace(SCRAMJET_IDB_OPEN_BARE, open => `${open.slice(0, -1)},${handler})`);
  if (SCRAMJET_IDB_OPEN_BARE.test(out)) throw new CodecPatchError("scramjet.all.js: an IndexedDB open without an upgrade handler survived the patch.");
  return out;
}

function applyScramjetDebug(source) {
  const sites = [
    [
      'if((0,n.U5)("rewriterLogs",r.base))for(let e of s.errors)console.error("oxc parse error",e);return l}catch(a){if(console.warn(',
      'globalThis.__sjdbg&&__sjdbg.rwok(t,o,s.errors,l);if((0,n.U5)("rewriterLogs",r.base))for(let e of s.errors)console.error("oxc parse error",e);return l}catch(a){globalThis.__sjdbg&&__sjdbg.rwfail(t,o,a,e);if(console.warn(',
      "rewriteJs",
    ],
    ["let i=a(e,r);if(!i)return e;", "let i=a(e,r);if(!i)return e;globalThis.__sjdbg&&__sjdbg.rw(e,r,i,n.$W.prefix);", "rewriteUrl"],
    ['{value:function(t,n){let a=new URL(n,t).href;return n.includes(":")', '{value:function(t,n){let a=new URL(n,t).href;globalThis.__sjdbg&&__sjdbg.imp(t,n,a);return n.includes(":")', "dynamic import"],
    ["{value:function(e,t){return e.url=t,e.resolve=function(e){return new URL(e,t).href},e}", "{value:function(e,t){return globalThis.__sjdbg&&__sjdbg.meta(e,t),e.url=t,globalThis.__sjdbg&&e.url!==t&&__sjdbg.metaFail(e,t),e.resolve=function(e){return new URL(e,t).href},e}", "import.meta"],
    [
      'if(h.origin===new URL(e.url).origin)throw Error("attempted to fetch from same origin - this means the site has obtained a reference to the real origin, aborting");',
      'if(h.origin===new URL(e.url).origin){globalThis.__sjdbg&&__sjdbg.sw(e,t,h,s.v2);throw Error("attempted to fetch from same origin - this means the site has obtained a reference to the real origin, aborting")}',
      "service worker",
    ],
    ["this.locationProxy=(0,a.createLocationProxy)(this,e),e[n.pX]=this}get frame(){", "this.locationProxy=(0,a.createLocationProxy)(this,e),e[n.pX]=this,globalThis.__sjdbg&&__sjdbg.client(this)}get frame(){", "client"],
  ];
  let out = source;
  for (const [from, to, label] of sites) {
    if (out.split(from).length - 1 !== 1) throw new CodecPatchError(`scramjet.all.js debug: expected exactly one ${label} site. Upstream changed.`);
    out = replaceAll(out, from, to);
  }
  return SCRAMJET_DEBUG_PRELUDE + out;
}

const SCRAMJET_FORK_VERSION = /^1\.1\.0-fixed(\.\d+)?$/;
let scramjetChecked = false;

function scramjetWasmPath() {
  if (!scramjetChecked) {
    const meta = JSON.parse(readFileSync(path.join(scramjetPath, "..", "package.json"), "utf8"));
    if (!SCRAMJET_FORK_VERSION.test(meta.version)) throw new CodecPatchError(`@useinterstellar/scramjet is ${meta.version}; the patches in this file were written against 1.1.0-fixed. Review them before bumping.`);
    scramjetChecked = true;
  }
  return path.join(scramjetPath, "scramjet.wasm.wasm");
}

function vendorSpecs() {
  return [
    {
      id: "uv.bundle",
      renameUvPrefix: true,
      rewriteUvDefaults: true,
      renameIdentifiers: true,
      stripDiagnostics: true,
      rewriteBaremuxStrings: true,
      renameUltraviolet: true,
      renameUvRewriters: { rewriteUrl: 15, rewriteCSS: 2, rewriteJS: 1 },
      src: path.join(uvPath, "uv.bundle.js"),
      old: "/assets/ultraviolet/uv.bundle.js",
      ext: ".js",
      globals: ["Ultraviolet", "__uv$cookies", "__uv$referrer"],
    },
    { id: "uv.client", renameUvPrefix: true, renameIdentifiers: true, stripDiagnostics: true, rewriteBaremuxStrings: true, renameUltraviolet: true, src: path.join(uvPath, "uv.client.js"), old: "/assets/ultraviolet/uv.client.js", ext: ".js", globals: ["UVClient"] },
    {
      id: "uv.handler",
      renameUvPrefix: true,
      rewriteBaremuxStrings: true,
      stripUvError: true,
      renameIdentifiers: true,
      renameUltraviolet: true,
      renameUvRewriters: { rewriteUrl: 19, rewriteCSS: 8, rewriteJS: 2 },
      src: path.join(uvPath, "uv.handler.js"),
      old: "/assets/ultraviolet/uv.handler.js",
      ext: ".js",
      globals: ["__uvHook", "Ultraviolet", "UVClient", "__uv$config", "__uv$cookies", "__uv"],
    },
    {
      id: "uv.sw",
      renameUvPrefix: true,
      renameIdentifiers: true,
      renameUltraviolet: true,
      stripBranding: true,
      renameUvProperty: true,
      renameUvRewriters: { rewriteUrl: 1, rewriteCSS: 1, rewriteJS: 0 },
      src: path.join(uvPath, "uv.sw.js"),
      old: "/assets/ultraviolet/uv.sw.js",
      ext: ".js",
      globals: ["UVServiceWorker", "Ultraviolet", "__uv"],
    },
    {
      id: "uv.config",
      renameIdentifiers: true,
      renameUltraviolet: true,
      src: path.join(SRC_DIR, "assets", "ultraviolet", "uv.config.js"),
      old: "/assets/ultraviolet/uv.config.js",
      ext: ".js",
      // Holds codec arrows UV serializes into another realm, so Terser stays off.
      minify: false,
      rewritePaths: true,
      rewriteScopes: true,
      patchCodec: true,
      globals: ["__uv$config"],
    },
    {
      id: "sj.all",
      src: path.join(scramjetPath, "scramjet.all.js"),
      old: "/assets/scramjet/scramjet.all.js",
      ext: ".js",
      rewriteGlobals: true,
      stripScramjetBranding: true,
      stripDiagnostics: true,
      rewriteBaremuxStrings: true,
      rewriteProtocolKeys: true,
      renameIdentifiers: true,
      propertyMangle: true,
      rewriteScramjetStrings: true,
      sharedNames: "js",
      mangledAway: INTERNAL_PROPERTY_SURVIVAL_CHECKS,
      globals: ["$scramjetLoadWorker", "$scramjetLoadController", "$scramjetLoadClient", "$scramjetRequire", "$scramjetVersion", "COOKIE", "WASM"],
    },
    { id: "sj.sync", src: path.join(scramjetPath, "scramjet.sync.js"), old: "/assets/scramjet/scramjet.sync.js", ext: ".js", renameIdentifiers: true },
    { id: "sj.wasm", src: scramjetWasmPath(), old: "/assets/scramjet/scramjet.wasm.wasm", ext: ".wasm", binary: true, sharedNames: "wasm" },
    {
      id: "sj.config",
      src: path.join(SRC_DIR, "assets", "scramjet", "scramjet.config.js"),
      old: "/assets/scramjet/scramjet.config.js",
      ext: ".js",
      minify: false,
      rewritePaths: true,
      rewriteScopes: true,
      patchCodec: true,
      renameIdentifiers: true,
      sharedNames: "config",
      globals: ["__scramjet$config"],
    },
    {
      id: "baremux",
      src: path.join(baremuxPath, "index.mjs"),
      old: "/baremux/index.mjs",
      ext: ".mjs",
      module: true,
      aggressive: true,
      stripDiagnostics: true,
      rewriteBaremuxStrings: true,
      renameIdentifiers: true,
      globals: ["BareMuxConnection", "BareClient", "BareWebSocket", "WebSocketFields", "WorkerConnection", "browserSupportsTransferringStreams", "maxRedirects", "validProtocol"],
    },
    { id: "baremux.worker", src: path.join(baremuxPath, "worker.js"), old: "/baremux/worker.js", ext: ".js", aggressive: true, stripDiagnostics: true, rewriteBaremuxStrings: true, globals: ["onconnect"] },
    {
      id: "epoxy",
      src: path.join(epoxyPath, "index.mjs"),
      old: "/epoxy/index.mjs",
      ext: ".mjs",
      module: true,
      aggressive: true,
      renameIdentifiers: true,
      rewriteWisp: true,
      rewriteEpoxyWasmExports: true,
      globals: ["epoxyInfo"],
      mangledAway: ["__wbg_get_imports", "getStringFromWasm", "EpoxyTransport", "EpoxyClient", "EpoxyClientFinalization", "EpoxyClientOptions", "EpoxyClientOptionsFinalization", "EpoxyHandlers", "EpoxyHandlersFinalization", "epoxyInfo"],
    },
    {
      id: "libcurl",
      src: path.join(libcurlPath, "index.mjs"),
      old: "/libcurl/index.mjs",
      ext: ".mjs",
      module: true,
      aggressive: true,
      renameIdentifiers: true,
      rewriteWisp: true,
      mangledAway: ["moduleOverrides", "ENVIRONMENT_IS_WEB", "wasmBinaryFile"],
    },
  ];
}

function browserVendorModule(manifest) {
  const map = {
    baremux: manifest.vendor.baremux,
    baremuxWorker: manifest.vendor["baremux.worker"],
    epoxy: manifest.vendor.epoxy,
    libcurl: manifest.vendor.libcurl,
  };
  return `self.__deps = ${JSON.stringify(map, null, 2)};\n`;
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)}kb`;
}

const SERVED_PAGES = { "/apps": "apps.html", "/games": "games.html", "/settings": "settings.html", "/tabs": "tabs.html", "/home": "home.html" };
async function verifyRuntimeMap(manifest) {
  const map = createRequire(import.meta.url)(path.join(RUNTIME_DIR, "vendor-map.cjs"));
  const failures = [];
  if (map.build !== manifest.build || !/^[0-9a-f]{8}$/.test(map.build)) failures.push(`build id ${JSON.stringify(map.build)} does not match manifest ${manifest.build}`);
  for (const [scope, key] of [
    ["uv", "uv"],
    ["scramjet", "eng"],
  ])
    if (!map.scopes?.[key]?.startsWith("/")) failures.push(`scope ${scope} is missing`);
  if (map.netlify) {
    if (!Number.isInteger(map.wisp?.preferred) || !Number.isInteger(map.wisp?.fallback)) failures.push("netlify wisp counts are missing from the runtime map");
  } else if (!/^\/[a-z][0-9a-f]+\/$/.test(map.wisp ?? "") || map.wisp === "/wisp/") failures.push(`wisp path ${JSON.stringify(map.wisp)} is missing or not randomized`);
  if (!(await exists(path.join(DIST_DIR, map.sw)))) failures.push(`service worker ${map.sw} is missing from dist/`);
  for (const [name, publicPath] of Object.entries(map.vendor ?? {})) {
    if (!(await exists(path.join(DIST_DIR, publicPath)))) failures.push(`vendor asset ${name} is missing (${publicPath})`);
  }
  const opaqueSeen = new Set();
  for (const [route, file] of Object.entries(SERVED_PAGES)) {
    const opaque = map.routes?.[route];
    if (!opaque || opaque === route || !opaque.startsWith("/")) failures.push(`page ${route} is not randomized`);
    else if (opaqueSeen.has(opaque)) failures.push(`page ${route} shares ${opaque} with another page`);
    opaqueSeen.add(opaque);
    if (!(await exists(path.join(DIST_DIR, file)))) failures.push(`page file ${file} is missing from dist/`);
  }
  if (failures.length) throw new Error(`runtime map check failed:\n  ${failures.join("\n  ")}`);
  console.log(chalk.green(`  runtime map ok (build ${map.build}, ${Object.keys(map.vendor ?? {}).length} vendor assets, ${opaqueSeen.size} randomized pages)`));
  return map;
}

async function verifyBuild({ manifest, specs, emitted, references, distJsFiles, serverRoutes = [], identifierRenames = new Map(), swLocalRenames = new Map() }) {
  const failures = [];
  const emittedPaths = new Set([...emitted.keys(), ...serverRoutes]);

  for (const [id, publicPath] of Object.entries(manifest.vendor)) {
    const full = path.join(DIST_DIR, publicPath);
    if (!(await exists(full))) failures.push(`manifest asset "${id}" -> ${publicPath} is missing from dist/`);
    if (!emittedPaths.has(publicPath)) failures.push(`manifest asset "${id}" -> ${publicPath} was never emitted`);
  }

  if (!emittedPaths.has(manifest.sw)) failures.push(`service worker ${manifest.sw} was never emitted`);
  if (!(await exists(path.join(DIST_DIR, manifest.sw)))) failures.push(`service worker ${manifest.sw} is missing from dist/`);

  for (const [publicPath, fullPath] of emitted) {
    if (!(await exists(fullPath))) failures.push(`emitted path ${publicPath} does not resolve to a file`);
  }

  for (const { file, source, module } of distJsFiles) {
    try {
      await assertParses(source, { module });
    } catch (err) {
      failures.push(`${file} does not parse: ${err.message}`);
    }
  }

  for (const spec of specs) {
    if (!spec.globals && !spec.mangledAway && spec.minify === false) continue;
    const emittedPath = manifest.vendor[spec.id];
    if (spec.binary) continue;
    const source = await readFile(path.join(DIST_DIR, emittedPath), "utf8");

    for (const identifier of spec.globals ?? []) {
      if (!source.includes(identifierRenames.get(identifier) ?? identifier)) failures.push(`global "${identifier}" did not survive processing of ${spec.id} (${emittedPath})`);
    }

    for (const identifier of spec.mangledAway ?? []) {
      if (source.includes(identifier)) {
        failures.push(`internal identifier "${identifier}" survived mangling in ${spec.id} (${emittedPath}) - mangling regressed, or upstream renamed it`);
      }
    }

    if (spec.minify !== false) {
      const before = (await readFile(spec.src, "utf8")).length;
      const after = source.length;
      if (after > before * VENDOR_SIZE_TOLERANCE + 256) {
        failures.push(`${spec.id} inflated: ${formatKb(before)} -> ${formatKb(after)} (limit ${(VENDOR_SIZE_TOLERANCE * 100).toFixed(0)}% + 256b)`);
      }
    }
  }

  const swSource = await readFile(path.join(DIST_DIR, manifest.sw), "utf8");
  for (const [from, to] of swLocalRenames) {
    if (swLocalPattern(from).test(swSource)) failures.push(`the local ${from} is still present in the emitted service worker ${manifest.sw}`);
    if ((swSource.match(new RegExp(`(?<![\\w$])${to}(?![\\w$])`, "g")) || []).length !== SW_LOCAL_COUNTS[from]) {
      failures.push(`the renamed local ${from} -> ${to} has the wrong number of references in ${manifest.sw}`);
    }
  }

  const maps = await collectFiles(DIST_DIR, name => name.endsWith(".map"));
  for (const file of maps) failures.push(`source map shipped to production: ${path.relative(DIST_DIR, file)}`);

  for (const { file, source } of distJsFiles) {
    if (source.includes("sourceMappingURL")) failures.push(`${file} still carries a sourceMappingURL comment`);
  }

  let checkedReferences = 0;
  for (const { file, source } of references) {
    for (const prefix of RETIRED_PUBLIC_PREFIXES) {
      if (source.includes(prefix)) failures.push(`${file} still references the retired public path ${prefix}`);
    }

    for (const [, literal] of source.matchAll(/["'`](\/[A-Za-z0-9_\-./]*\.(?:js|mjs|wasm))["'`]/g)) {
      checkedReferences++;
      if (!emittedPaths.has(literal)) failures.push(`${file} references ${literal}, which is not an emitted manifest path`);
    }
  }

  for (const htmlFile of await collectFiles(DIST_DIR, name => name.endsWith(".html"))) {
    try {
      assertNoPlainKeywords(await readFile(htmlFile, "utf8"), path.relative(DIST_DIR, htmlFile));
    } catch (err) {
      failures.push(err.message);
    }
  }
  for (const file of await collectFiles(DIST_DIR, () => true)) {
    if (containsWordAsString(await readFile(file), "scramjet")) failures.push(`${path.relative(DIST_DIR, file)} contains the word "scramjet"`);
  }

  if (failures.length) {
    throw new VerificationError(`${failures.length} verification failure(s):\n${failures.map(message => `  - ${message}`).join("\n")}`);
  }
  return { checkedReferences };
}

// CDN stylesheets own the fa/material names; rc- ids reach gsap.to(), not a selector call.
const SELECTOR_KEEP = [/^fa$|^fas$|^far$|^fab$|^fa-/, /^material-symbols/, /^adsbygoogle$/, /^rc-/];

function isKeptSelector(name) {
  return SELECTOR_KEEP.some(pattern => pattern.test(name));
}

const CSS_NESTING_AT_RULES = /^@(media|supports|document|layer|container|scope|keyframes)\b/i;
// A preceding word character is allowed: `li.active` and `div#main` are selectors too.
const CSS_CLASS_TOKEN = /(?<!\\)\.(-?[_a-zA-Z][\w-]*)/g;
const CSS_ID_TOKEN = /(?<!\\)#(-?[_a-zA-Z][\w-]*)/g;

function mapSelectorText(text, fn) {
  return text
    .split(/(["'][^"']*["'])/)
    .map((part, index) => {
      if (index % 2) return part;
      return part.replace(CSS_CLASS_TOKEN, (_m, name) => `.${fn("class", name)}`).replace(CSS_ID_TOKEN, (_m, name) => `#${fn("id", name)}`);
    })
    .join("");
}

// Conservative minifier: drops comments and collapses whitespace runs, but copies strings and
// url() verbatim, so selectors, calc() spacing, value lists, and data URIs are unchanged. A run
// of whitespace next to { } ; or , is dropped, otherwise it becomes a single space, which is
// always semantically equivalent in CSS.
function minifyCss(css) {
  const n = css.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = css[i];
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && css[j] !== ch) j += css[j] === "\\" ? 2 : 1;
      out += css.slice(i, Math.min(j + 1, n));
      i = Math.min(j + 1, n);
      continue;
    }
    if ((ch === "u" || ch === "U") && /^url\(/i.test(css.slice(i, i + 4))) {
      let j = i + 4;
      while (j < n && css[j] !== ")") {
        if (css[j] === '"' || css[j] === "'") {
          const q = css[j++];
          while (j < n && css[j] !== q) j += css[j] === "\\" ? 2 : 1;
        }
        j++;
      }
      out += css.slice(i, Math.min(j + 1, n));
      i = Math.min(j + 1, n);
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      let j = i;
      while (j < n && (css[j] === " " || css[j] === "\t" || css[j] === "\n" || css[j] === "\r" || css[j] === "\f")) j++;
      const prev = out[out.length - 1] || "";
      const next = css[j] || "";
      if (prev && next && !"{};,".includes(prev) && !"{};,".includes(next)) out += " ";
      i = j;
      continue;
    }
    if (ch === "}" && out[out.length - 1] === ";") out = out.slice(0, -1);
    out += ch;
    i++;
  }
  return out.trim();
}

function transformCss(css, fn) {
  let out = "";
  // Unmappable, or "/* based on codepen.io/... */" yields a class named io.
  let parts = [];
  const stack = [];
  let i = 0;

  const inDeclarations = () => stack[stack.length - 1] === "declarations";
  const preludeText = () => parts.map(part => part.text).join("");
  const emitPrelude = at => {
    const text = preludeText();
    if (at === "rule") out += parts.map(part => (part.map ? mapSelectorText(part.text, fn) : part.text)).join("");
    else out += text;
    parts = [];
    return text;
  };
  const push = (text, map) => {
    if (inDeclarations()) {
      out += text;
      return;
    }
    const last = parts[parts.length - 1];
    if (last?.map && map) last.text += text;
    else parts.push({ text, map });
  };

  while (i < css.length) {
    const ch = css[i];

    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end < 0 ? css.length : end + 2;
      push(css.slice(i, stop), false);
      i = stop;
      continue;
    }

    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== ch) j += css[j] === "\\" ? 2 : 1;
      push(css.slice(i, Math.min(j + 1, css.length)), false);
      i = j + 1;
      continue;
    }

    if (ch === "{") {
      if (inDeclarations()) {
        out += ch;
        stack.push("declarations");
      } else {
        const trimmed = preludeText().trim();
        const nesting = CSS_NESTING_AT_RULES.test(trimmed);
        emitPrelude(nesting || !trimmed.length ? "verbatim" : "rule");
        out += ch;
        stack.push(nesting ? "container" : "declarations");
      }
      i++;
      continue;
    }

    if (ch === "}") {
      emitPrelude(preludeText().trim() && !inDeclarations() ? "rule" : "verbatim");
      stack.pop();
      out += ch;
      i++;
      continue;
    }

    push(ch, true);
    i++;
  }

  emitPrelude(preludeText().trim() ? "rule" : "verbatim");
  return out;
}

function transformMarkupAttrs(text, fn) {
  return text
    .replace(
      /(\sclass\s*=\s*)(["'])([^"']*)\2/gi,
      (_m, lead, quote, value) =>
        `${lead}${quote}${value
          .split(/(\s+)/)
          .map(token => (token.trim() ? fn("class", token) : token))
          .join("")}${quote}`,
    )
    .replace(/(\sid\s*=\s*)(["'])([^"']*)\2/gi, (_m, lead, quote, value) => `${lead}${quote}${value.trim() ? fn("id", value.trim()) : value}${quote}`);
}

// Quotes stay inside the class, or `.column[data-x="${i}"]` never matches.
const QUOTED = `((?:\\\\.|(?!\\2)[^\\\\])*)\\2`;
const SELECTOR_CALLS = new RegExp(`\\.(querySelectorAll|querySelector|closest|matches)\\s*\\(\\s*(["'\`])${QUOTED}`, "g");
const ID_CALLS = new RegExp(`\\.getElementById\\s*\\(\\s*()(["'\`])${QUOTED}`, "g");
const CLASS_NAME_CALLS = new RegExp(`\\.getElementsByClassName\\s*\\(\\s*()(["'\`])${QUOTED}`, "g");
const CLASS_LIST_CALLS = /\.classList\s*\.\s*(?:add|remove|toggle|contains|replace)\s*\(([^)]*)\)/g;
const CLASS_NAME_ASSIGN = new RegExp(`\\.className\\s*=\\s*()(["'\`])${QUOTED}`, "g");
const ID_ASSIGN = new RegExp(`\\.id\\s*=\\s*()(["'\`])${QUOTED}`, "g");

const mapClassList = (value, fn) =>
  value
    .split(/(\s+)/)
    .map(token => (token.trim() ? fn("class", token) : token))
    .join("");

function transformJsSelectors(js, fn) {
  let out = js;
  out = out.replace(SELECTOR_CALLS, (_m, method, quote, selector) => `.${method}(${quote}${mapSelectorText(selector, fn)}${quote}`);
  out = out.replace(ID_CALLS, (_m, _pad, quote, name) => `.getElementById(${quote}${fn("id", name)}${quote}`);
  out = out.replace(CLASS_NAME_CALLS, (_m, _pad, quote, name) => `.getElementsByClassName(${quote}${fn("class", name)}${quote}`);
  out = out.replace(CLASS_LIST_CALLS, (m, args) =>
    m.replace(
      args,
      args.replace(/(["'])([^"']+)\1/g, (_s, quote, name) => `${quote}${fn("class", name)}${quote}`),
    ),
  );
  out = out.replace(CLASS_NAME_ASSIGN, (_m, _pad, quote, value) => `.className = ${quote}${mapClassList(value, fn)}${quote}`);
  out = out.replace(ID_ASSIGN, (_m, _pad, quote, name) => `.id = ${quote}${fn("id", name)}${quote}`);
  return transformMarkupAttrs(out, fn);
}

// Deliberately not sharing the rewrite regexes, so a construct they miss is still caught.
// Input must be comment-free, or an apostrophe in prose reads as a string opener.
const JS_STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;

async function stripJsComments(js) {
  const result = await minify(js, { compress: false, mangle: false, format: { comments: false } });
  return result.code ?? js;
}

function findStaleSelectorStrings(js, maps) {
  const stale = new Set();
  for (const [, , value] of js.matchAll(JS_STRING_LITERAL)) {
    if (!/[.#][a-zA-Z_-]/.test(value)) continue;
    for (const [, name] of value.matchAll(CSS_CLASS_TOKEN)) if (maps.class.has(name)) stale.add(`class .${name}`);
    for (const [, name] of value.matchAll(CSS_ID_TOKEN)) if (maps.id.has(name)) stale.add(`id #${name}`);
  }
  return stale;
}

function findStaleSelectorsInCss(css, maps) {
  const stale = new Set();
  const unquoted = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, '""');
  for (const [, name] of unquoted.matchAll(CSS_CLASS_TOKEN)) if (maps.class.has(name)) stale.add(`class .${name}`);
  for (const [, name] of unquoted.matchAll(CSS_ID_TOKEN)) if (maps.id.has(name)) stale.add(`id #${name}`);
  return stale;
}

// const GTAG_LOADER = /[ \t]*<script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=((?:GT|G)-[A-Z0-9]+)"><\/script>\r?\n/;
// const GTAG_BOOTSTRAP = /[ \t]*<script>\s*window\.dataLayer[\s\S]*?gtag\("config",[\s\S]*?<\/script>\r?\n/;
// const GTAG_MARKER = /[ \t]*<!--\s*DO NOT REMOVE\s*-->\r?\n/g;
//
// // Keeps the measurement id out of the served HTML. It still travels in the proxied script
// // body, so this hides the tag from source, not from the network.
// function replaceAnalytics(html, loaderPath) {
//   const loader = html.match(GTAG_LOADER);
//   if (!loader) return { html, id: null };
//   return {
//     id: loader[1],
//     html: html.replace(GTAG_LOADER, `  <script async src="${loaderPath}"></script>\n`).replace(GTAG_BOOTSTRAP, "").replace(GTAG_MARKER, ""),
//   };
// }

async function obfuscateSelectors() {
  const cssFiles = await collectFiles(DIST_DIR, name => name.endsWith(".css"));
  const htmlFiles = await getHtmlFiles(DIST_DIR);
  const jsFiles = await getJsFiles(JS_DIR);

  const read = async file => ({ file, source: await readFile(file, "utf8") });
  const css = await Promise.all(cssFiles.map(read));
  const html = await Promise.all(htmlFiles.map(read));
  const js = await Promise.all(jsFiles.map(read));

  const seen = { class: new Set(), id: new Set() };
  const kept = new Set();
  const collect = (type, name) => {
    if (!name) return name;
    if (isKeptSelector(name)) kept.add(name);
    else seen[type].add(name);
    return name;
  };

  for (const { source } of css) transformCss(source, collect);
  for (const { source } of html) transformMarkupAttrs(source, collect);
  for (const { source } of js) transformJsSelectors(source, collect);

  const used = new Set();
  const nextIdent = () => {
    for (;;) {
      const ident = `${randomItem("abcdefghijklmnopqrstuvwxyz".split(""))}${randomBytes(3).toString("hex").slice(0, 4)}`;
      if (!used.has(ident)) {
        used.add(ident);
        return ident;
      }
    }
  };

  const maps = { class: new Map(), id: new Map() };
  for (const type of ["class", "id"]) for (const name of [...seen[type]].sort()) maps[type].set(name, nextIdent());

  const apply = (type, name) => maps[type].get(name) ?? name;

  await Promise.all([...css.map(({ file, source }) => writeFile(file, transformCss(source, apply), "utf8")), ...html.map(({ file, source }) => writeFile(file, transformMarkupAttrs(source, apply), "utf8")), ...js.map(({ file, source }) => writeFile(file, transformJsSelectors(source, apply), "utf8"))]);

  const leaked = new Set();
  const recheck = (type, name) => {
    if (maps[type].has(name)) leaked.add(`${type} ${name}`);
    return name;
  };
  for (const file of await collectFiles(DIST_DIR, name => name.endsWith(".css"))) {
    const source = await readFile(file, "utf8");
    transformCss(source, recheck);
    for (const entry of findStaleSelectorsInCss(source, maps)) leaked.add(`${path.basename(file)}: ${entry}`);
  }
  for (const file of await getHtmlFiles(DIST_DIR)) transformMarkupAttrs(await readFile(file, "utf8"), recheck);
  for (const file of await getJsFiles(JS_DIR)) {
    const source = await readFile(file, "utf8");
    transformJsSelectors(source, recheck);
    for (const entry of findStaleSelectorStrings(await stripJsComments(source), maps)) leaked.add(`${path.basename(file)}: ${entry}`);
  }

  return { maps, kept: [...kept].sort(), leaked: [...leaked].sort() };
}

async function build() {
  console.log("Cleaning dist/...");
  await rm(DIST_DIR, { recursive: true, force: true });

  console.log("Copying static/ -> dist/...");
  await cp(SRC_DIR, DIST_DIR, { recursive: true, filter: source => path.relative(SRC_DIR, source) !== path.join("decoy") });

  if (process.argv.includes("--pack-out") && !NETLIFY_WISP_COUNT) {
    throw new Error("The app pack needs Wisp servers and none are set. Add WISP_URL, or WISP_PREFERRED / WISP_FALLBACK, to .env (or the host environment) on this server. See .env.example.");
  }
  if (STATIC_HOST) {
    console.log(
      chalk.yellow(
        NETLIFY_WISP_COUNT
          ? `Netlify mode: ${NETLIFY_WISP.preferred.length} preferred and ${NETLIFY_WISP.fallback.length} fallback Wisp endpoint(s) from ${NETLIFY_WISP.source}, encoded into the build`
          : "Netlify mode: no WISP_URL, WISP_PREFERRED or WISP_FALLBACK set (.env or host environment), so users must enter a Wisp URL in Settings.",
      ),
    );
  }
  console.log(OBFUSCATE ? chalk.yellow("Obfuscation: ON") : chalk.yellow("Obfuscation: OFF (rename + rewrite only)"));

  const selectors = await obfuscateSelectors();
  console.log(`\nSelectors: ${selectors.maps.class.size} classes, ${selectors.maps.id.size} ids obfuscated`);
  if (selectors.kept.length) console.log(chalk.gray(`  kept (externally owned or not statically resolvable): ${selectors.kept.join(", ")}`));
  if (selectors.leaked.length) {
    console.error(chalk.red(`\nAborting: ${selectors.leaked.length} selector reference(s) were renamed in one file but not another.`));
    for (const entry of selectors.leaked) console.error(chalk.red(`  - ${entry}`));
    process.exit(1);
  }

  const buildId = randomBytes(4).toString("hex");
  const registry = new PathRegistry(buildId);
  const fontSource = path.join(DIST_DIR, "assets", "fonts", "InterVariable.ttf");
  const generatedFontSource = path.join(DIST_DIR, "assets", "fonts", "interstellar-shift.ttf");
  const shiftedInter = createShiftedInterFont(await readFile(fontSource));
  ACTIVE_FONT_FAMILY = randomWord();
  ACTIVE_FONT_ATTR = `data-${randomWord()}`;
  ACTIVE_TITLE_ATTR = `data-${randomWord()}`;
  ACTIVE_FONT_ENCODE = shiftedInter.encode;
  ACTIVE_TEXT_FONT_RUNTIME = createTextFontRuntime(shiftedInter.encode, shiftedInter.decode, { family: ACTIVE_FONT_FAMILY, attr: ACTIVE_FONT_ATTR, title: ACTIVE_TITLE_ATTR });
  await writeFile(generatedFontSource, shiftedInter.font);
  await rm(fontSource);

  const uvBase = randomWord();
  const scramjetSub = randomWord();
  registry.reserveTopDir(uvBase);

  const NEW_UV_SCOPE = `${BASE}/${uvBase}/`;
  const NEW_SCRAMJET_SCOPE = `${BASE}/${uvBase}/${scramjetSub}/`;
  const proxyCodecs = createProxyCodecs();
  const scramjetGlobals = createScramjetGlobals();
  const identifierRenames = createIdentifierRenames();
  const uvRewriterRenames = createUvRewriterRenames();
  const protocolKeys = createScramjetProtocolKeys();
  const baremuxStrings = createBaremuxStrings();
  const ultravioletName = `_${randomBytes(5).toString("hex")}`;
  const uvPropertyName = `_${randomBytes(5).toString("hex")}`;
  const wispFieldName = `_${randomBytes(5).toString("hex")}`;
  const wispTagName = `_${randomBytes(5).toString("hex")}`;
  const uvPrefixName = `_${randomBytes(4).toString("hex")}`;
  const scramjetStrings = createScramjetStrings();
  const scramjetSharedNames = createScramjetSharedNames();
  const catalogueKey = createCatalogueKey();
  const pageRoutes = createPageRoutes(registry);
  const wispPath = createWispPath(registry);
  console.log(
    `Page routes: ${Object.entries(pageRoutes)
      .map(([from, to]) => `${from} -> ${to}`)
      .join(", ")}`,
  );
  console.log(`Scramjet identifiers: ${[...identifierRenames].map(([from, to]) => `${from} -> ${to}`).join(", ")}`);
  console.log(`Proxy selector values: ${JSON.stringify(PROXY_CHOICE_VALUES)}`);
  console.log(`Scramjet protocol keys: ${protocolKeys.map(([from, to]) => `${from} -> ${to}`).join(", ")}`);
  console.log(`bare-mux strings: ${baremuxStrings.map(([from, to]) => `${from} -> ${to}`).join(", ")}`);
  console.log(`Scramjet strings: attr ${SCRAMJET_ATTR_PREFIX} -> ${scramjetStrings.attr}, idb ${SCRAMJET_IDB_NAME} -> ${scramjetStrings.idb}`);

  const manifest = {
    build: buildId,
    scopes: { uv: NEW_UV_SCOPE, scramjet: NEW_SCRAMJET_SCOPE },
    sw: null,
    routes: pageRoutes,
    wisp: STATIC_HOST ? { preferred: NETLIFY_WISP.preferred.length, fallback: NETLIFY_WISP.fallback.length } : wispPath,
    ...(STATIC_HOST ? { netlify: true, platform: PLATFORM } : {}),
    vendor: {},
  };

  const specs = vendorSpecs();
  for (const spec of specs) {
    spec.publicPath = registry.file(spec.ext);
    manifest.vendor[spec.id] = spec.publicPath;
  }

  await writeFile(path.join(JS_DIR, "vendor.js"), browserVendorModule(manifest), "utf8");

  const jsPublicDir = registry.dir();
  const appPlan = new Map();
  for (const filePath of await getJsFiles(JS_DIR)) {
    const publicPath = registry.file(".js", jsPublicDir);
    appPlan.set(filePath, { basename: path.basename(filePath), publicPath, fullPath: path.join(DIST_DIR, publicPath) });
  }

  const swSource = path.join(DIST_DIR, "sw.js");
  manifest.sw = registry.rootFile(".js");
  appPlan.set(swSource, { basename: "sw.js", publicPath: manifest.sw, fullPath: path.join(DIST_DIR, manifest.sw) });

  // apps.json and games.json are byte-equivalent duplicates of the .min files that nothing
  // fetches, so they are dropped rather than shipped as a second plaintext copy.
  for (const name of UNUSED_JSON) await rm(path.join(DIST_DIR, "assets", "json", name), { force: true });
  if (PLATFORM === "cloudflare-pages") await removeGhGames(path.join(DIST_DIR, "assets", "json", "games.min.json"));

  const jsonMoves = new Map();
  for (const name of RANDOMIZED_JSON) {
    const source = path.join(DIST_DIR, "assets", "json", name);
    if (!(await exists(source))) throw new Error(`expected dataset ${name} is missing from dist/assets/json`);
    jsonMoves.set(source, registry.file(".json"));
  }

  for (const name of UNUSED_CSS) await rm(path.join(DIST_DIR, name), { force: true });
  const cssMoves = new Map();
  const cssByOldPublic = new Map();
  for (const source of await collectFiles(DIST_DIR, name => name.endsWith(".css"))) {
    const newPublic = registry.file(".css");
    cssMoves.set(source, newPublic);
    cssByOldPublic.set(`/${path.relative(DIST_DIR, source).split(path.sep).join("/")}`, newPublic);
  }
  const palettePublic = cssByOldPublic.get("/assets/css/themes/catppuccin/palette.css");

  const mediaDirs = [registry.dir()];
  while (mediaDirs.length < 2) {
    const candidate = registry.dir();
    if (!mediaDirs.includes(candidate)) mediaDirs.push(candidate);
  }
  const mediaDir = () => mediaDirs[randomInt(0, mediaDirs.length - 1)];
  ACTIVE_TEXT_FONT_URL = registry.file(".ttf", mediaDir());
  const mediaMoves = new Map();
  for (const source of await collectFiles(path.join(DIST_DIR, "assets", "media"), () => true)) mediaMoves.set(source, registry.file(path.extname(source), mediaDir()));
  mediaMoves.set(generatedFontSource, ACTIVE_TEXT_FONT_URL);
  for (const name of ["favicon.ico", "favicon.png"]) {
    const source = path.join(DIST_DIR, name);
    if (await exists(source)) mediaMoves.set(source, registry.file(path.extname(name), mediaDir()));
  }
  const mediaByOldPublic = new Map();
  for (const [source, publicPath] of mediaMoves) mediaByOldPublic.set(`/${path.relative(DIST_DIR, source).split(path.sep).join("/")}`, publicPath);

  const rewriteMap = new Map();
  for (const spec of specs) {
    for (const variant of pathVariants(spec.old)) rewriteMap.set(variant, spec.publicPath);
  }
  for (const [source, publicPath] of jsonMoves) {
    for (const variant of pathVariants(`/${path.relative(DIST_DIR, source).split(path.sep).join("/")}`)) rewriteMap.set(variant, publicPath);
  }
  for (const [oldPublic, newPublic] of cssByOldPublic) {
    for (const variant of pathVariants(oldPublic)) rewriteMap.set(variant, newPublic);
  }
  for (const [oldPublic, newPublic] of mediaByOldPublic) {
    for (const variant of pathVariants(oldPublic)) rewriteMap.set(variant, newPublic);
    rewriteMap.set(`/.${oldPublic}`, newPublic);
  }
  for (const [filePath, entry] of appPlan) {
    if (filePath === swSource) {
      for (const variant of pathVariants("/sw.js", { bare: false, parent: true })) rewriteMap.set(variant, entry.publicPath);
    } else {
      const oldPublic = `/${path.relative(DIST_DIR, filePath).split(path.sep).join("/")}`;
      for (const variant of pathVariants(oldPublic)) rewriteMap.set(variant, entry.publicPath);
    }
  }
  const rewrites = orderRewrites(rewriteMap);

  const scopeRewrites = [
    [OLD_SCRAMJET_SCOPE, NEW_SCRAMJET_SCOPE],
    [OLD_UV_SCOPE, NEW_UV_SCOPE],
  ];

  console.log(`\nScope paths:`);
  console.log(`  ${OLD_UV_SCOPE} -> ${NEW_UV_SCOPE}`);
  console.log(`  ${OLD_SCRAMJET_SCOPE} -> ${NEW_SCRAMJET_SCOPE}`);
  console.log(`\nURL codecs:`);
  console.log(`  ultraviolet: ${proxyCodecs.uv}`);
  console.log(`  scramjet:    ${proxyCodecs.scramjet}`);

  const emitted = new Map();
  const references = [];

  for (const [source, publicPath] of jsonMoves) {
    const destination = path.join(DIST_DIR, publicPath);
    await mkdir(path.dirname(destination), { recursive: true });
    const dataset = applyRewrites(await readFile(source, "utf8"), rewrites);
    await writeFile(destination, encodeCatalogue(BASE ? replaceAll(dataset, '"/gh-games/', `"${BASE}/gh-games/`) : dataset, catalogueKey), "utf8");
    await rm(source);
    emitted.set(publicPath, destination);
    console.log(chalk.green(`  + ${path.basename(source)} -> ${publicPath}`));
  }

  let cssIn = 0;
  let cssOut = 0;
  for (const [source, newPublic] of cssMoves) {
    const destination = path.join(DIST_DIR, newPublic);
    await mkdir(path.dirname(destination), { recursive: true });
    let css = shiftFontFamilies(await readFile(source, "utf8"));
    cssIn += css.length;
    // The catppuccin themes @import palette.css by relative path; repoint it at the moved file.
    if (palettePublic) css = css.replace(/@import\s+url\(\s*(["']?)palette\.css\1\s*\)/g, `@import url("${palettePublic}")`);
    css = applyRewrites(css, rewrites);
    css = minifyCss(css);
    cssOut += css.length;
    await writeFile(destination, css, "utf8");
    await rm(source);
    emitted.set(newPublic, destination);
  }
  await rm(path.join(DIST_DIR, "assets", "css"), { recursive: true, force: true });
  console.log(`\nCSS: ${cssMoves.size} files -> randomized paths, minified ${formatKb(cssIn)} -> ${formatKb(cssOut)}`);

  for (const [source, publicPath] of mediaMoves) {
    const destination = path.join(DIST_DIR, publicPath);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(source, destination);
    await rm(source);
    emitted.set(publicPath, destination);
  }
  await rm(path.join(DIST_DIR, "assets", "media"), { recursive: true, force: true });
  console.log(`Media: ${mediaMoves.size} images and favicons -> randomized paths`);

  console.log(`\nVendor assets:\n`);
  for (const spec of specs) {
    const destination = path.join(DIST_DIR, spec.publicPath);
    await mkdir(path.dirname(destination), { recursive: true });

    if (spec.binary) {
      let buffer = await readFile(spec.src);
      if (spec.sharedNames) buffer = patchScramjetWasm(buffer, scramjetSharedNames, spec.id);
      await writeFile(destination, buffer);
      emitted.set(spec.publicPath, destination);
      console.log(chalk.green(`  + ${spec.id} -> ${spec.publicPath} (${formatKb(buffer.length)}, copied)`));
      continue;
    }

    let source = await readFile(spec.src, "utf8");
    const sizeIn = Buffer.byteLength(source);

    if (spec.rewriteScramjetStrings) source = ensureScramjetStores(hideNavigationPrecommit(source));
    if (spec.patchCodec) source = patchProxyCodecs(source, path.basename(spec.src), proxyCodecs, scramjetGlobals);
    if (spec.rewriteGlobals) {
      for (const [name, fallback] of Object.entries(SCRAMJET_GLOBAL_DEFAULTS)) {
        const literal = `"${fallback}"`;
        if (!source.includes(literal)) throw new CodecPatchError(`scramjet.all.js: default global ${name} (${fallback}) not found. Upstream changed - update SCRAMJET_GLOBAL_DEFAULTS.`);
        source = replaceAll(source, literal, `"${scramjetGlobals[name]}"`);
      }
      source = applyScramjetDefaults(source, specs, NEW_SCRAMJET_SCOPE);
    }
    // Before the identifier pass, so the branding patterns can match $scramjetVersion.
    if (spec.stripScramjetBranding) source = stripScramjetBranding(source);
    if (spec.stripDiagnostics) source = stripDiagnosticStrings(source, spec.id);
    // After the diagnostic strip, whose literals carry bare-mux occurrences of their own.
    if (spec.rewriteBaremuxStrings) source = applyBaremuxStrings(source, spec.id, baremuxStrings);
    if (spec.rewriteBaremuxStrings) source = applyBroadcastChannelRewrite(source, spec.id);
    if (spec.rewriteBaremuxStrings) source = applyBareTransportName(source, spec.id);
    if (spec.rewriteProtocolKeys) source = applyScramjetProtocolKeys(source, protocolKeys);
    if (spec.renameIdentifiers) source = applyIdentifierRenames(source, identifierRenames);
    if (spec.sharedNames) source = applyScramjetSharedNames(source, scramjetSharedNames, spec.sharedNames, spec.id);
    if (spec.stripBranding) source = stripUltravioletBranding(source);
    if (spec.renameUltraviolet) source = applyUltravioletRename(source, ultravioletName);
    if (spec.renameUvProperty) source = applyUvPropertyRename(source, uvPropertyName);
    if (spec.renameUvRewriters) source = applyUvRewriterRenames(source, spec.id, uvRewriterRenames, spec.renameUvRewriters);
    if (spec.rewriteWisp) source = applyWispRewrites(source, spec.id, wispFieldName, wispTagName);
    if (spec.rewriteEpoxyWasmExports) source = applyEpoxyWasmExportAccessRewrite(source);
    if (spec.renameUvPrefix) source = applyUvPrefixRename(source, uvPrefixName);
    if (spec.rewriteUvDefaults) source = applyUvDefaultPaths(source, specs);
    if (spec.stripUvError) source = stripUvErrorMessage(source);
    if (spec.rewriteScramjetStrings) {
      for (const [literal, label] of [
        [SCRAMJET_ATTR_PREFIX, "attribute prefix"],
        [`"${SCRAMJET_IDB_NAME}"`, "IndexedDB name"],
      ]) {
        if (!source.includes(literal)) throw new CodecPatchError(`scramjet.all.js: ${label} ${literal} not found. Upstream changed.`);
      }
      source = replaceAll(source, SCRAMJET_ATTR_PREFIX, scramjetStrings.attr);
      source = replaceAll(source, `"${SCRAMJET_IDB_NAME}"`, `"${scramjetStrings.idb}"`);
      for (const [key, replacement] of scramjetStrings.symbols) {
        const literal = `"${key}"`;
        if (!source.includes(literal)) throw new CodecPatchError(`scramjet.all.js: Symbol.for key ${literal} not found. Upstream changed.`);
        source = replaceAll(source, literal, `"${replacement}"`);
      }
      for (const literal of SCRAMJET_LOG_STRINGS) {
        if (!source.includes(literal)) throw new CodecPatchError(`scramjet.all.js: log string ${literal} not found. Upstream changed.`);
        source = replaceAll(source, literal, '""');
      }
      const selfCheck = '"string"==typeof e&&e.includes("scramjet"),';
      if (source.split(selfCheck).length - 1 !== 1) throw new CodecPatchError(`scramjet.all.js: expected exactly one ${selfCheck}. Upstream changed.`);
      source = replaceAll(source, selfCheck, "");
      if (source.includes('includes("scramjet")')) throw new CodecPatchError('scramjet.all.js: includes("scramjet") survived the strip.');
      if (SJ_DEBUG) {
        source = applyScramjetDebug(source);
        console.log(chalk.yellow("  ! Scramjet diagnostics are ON in this build ([Scramjet Debug] console lines)"));
      }
    }
    if (spec.rewriteScopes) for (const [from, to] of scopeRewrites) source = replaceAll(source, from, to);
    if (spec.rewritePaths) {
      source = applyRewrites(source, rewrites);
      references.push({ file: `${spec.id} (${spec.publicPath})`, source });
    }

    const minified = spec.minify === false ? source : await minifyVendor(source, { module: Boolean(spec.module), aggressive: Boolean(spec.aggressive), propertyMangle: Boolean(spec.propertyMangle) });
    await writeFile(destination, minified, "utf8");
    emitted.set(spec.publicPath, destination);

    const sizeOut = Buffer.byteLength(minified);
    const delta = spec.minify === false ? "terser off" : `${(((sizeIn - sizeOut) / sizeIn) * 100).toFixed(1)}% smaller`;
    console.log(chalk.green(`  + ${spec.id} -> ${spec.publicPath} (${formatKb(sizeIn)} -> ${formatKb(sizeOut)}, ${delta})`));
  }

  await rm(path.join(DIST_DIR, "assets", "ultraviolet"), { recursive: true, force: true });
  await rm(path.join(DIST_DIR, "assets", "scramjet"), { recursive: true, force: true });

  console.log(`\nApplication JS -> /${jsPublicDir}\n`);

  let failed = 0;
  const codecFailures = [];
  const swLocalRenames = createSwLocalRenames();
  const topLevelRenames = createTopLevelRenames();
  const appStrings = { tabsMessage: `tabs:${randomBytes(4).toString("hex")}`, blockHeader: `x-${randomBytes(4).toString("hex")}` };
  const handlerRenames = createHandlerRenames();
  const tabAttr = createTabAttr();
  let handlerJsCount = 0;
  let handlerHtmlCount = 0;
  let proxyChoiceJs = 0;
  let routeRewriteJs = 0;
  const routeTable = routeRewriteTable(pageRoutes);

  const pendingApp = [];
  const appHtmlSources = await Promise.all((await collectFiles(SRC_DIR, name => name.endsWith(".html"))).map(file => readFile(file, "utf8")));
  await Promise.all(
    [...appPlan.entries()].map(async ([filePath, { basename, publicPath, fullPath }]) => {
      try {
        let output = await readFile(filePath, "utf8");
        for (const [from, to] of scopeRewrites) output = replaceAll(output, from, to);
        if (BASE) output = applyBaseLiterals(output, basename);
        output = applyRewrites(output, rewrites);
        output = applyIdentifierRenames(output, identifierRenames);
        if (basename === "sw.js") output = applySwLocalRenames(output, swLocalRenames);
        const proxyChoice = applyProxyChoiceValues(output);
        output = proxyChoice.source;
        proxyChoiceJs += proxyChoice.count;
        const routeChange = applyRouteRewrites(output, routeTable);
        output = routeChange.source;
        routeRewriteJs += routeChange.count;
        const handlerDefs = applyHandlerDefs(output, basename, handlerRenames);
        output = handlerDefs.source;
        handlerJsCount += handlerDefs.changed;
        if (basename === "tabs.js") output = applyTabAttr(output, tabAttr);
        if (basename === "home.js") output = scopeHomeScript(output);
        if (basename === "settings.js") output = applyActiveScramjetName(output, scramjetStrings.idb);
        if (basename === "search.js") {
          const wispKeyed = output.split("[{ wisp }]").length - 1;
          if (wispKeyed !== 2) throw new CodecPatchError(`search.js: expected 2 "[{ wisp }]" transports, found ${wispKeyed}. Upstream changed.`);
          output = output.replaceAll("[{ wisp }]", '[Object.fromEntries([["wisp", wisp]])]');
          output = STATIC_HOST ? (NETLIFY_WISP_COUNT ? applyBuiltWisp(output, NETLIFY_WISP) : output) : applyWispPath(output, wispPath);
          if (STATIC_HOST) output = patchOrFail(output, /const SERVER_FILTER = true;/, "const SERVER_FILTER = false;", "search.js server filter switch");
        }
        if (basename === "launcher.js") output = patchOrFail(output, /const CATALOGUE_KEY = \[0\];/, `const CATALOGUE_KEY = ${JSON.stringify(catalogueKey)};`, "launcher.js catalogue key");
        output = applyTopLevelRenames(output, basename, topLevelRenames);
        output = replaceAll(replaceAll(output, "tabs:navigate", appStrings.tabsMessage), "x-block-kind", appStrings.blockHeader);
        references.push({ file: `${basename} (${publicPath})`, source: output });
        pendingApp.push({ filePath, basename, publicPath, fullPath, output });
      } catch (err) {
        if (err instanceof CodecPatchError) codecFailures.push(err.message);
        console.error(chalk.red(`  x ${basename}: ${err.message}`));
        failed++;
      }
    }),
  );
  const appReserved = appReservedNames(pendingApp, [...handlerRenames.values(), ...topLevelRenames.values(), ...swLocalRenames.values()], appHtmlSources);
  for (const entry of pendingApp) {
    const { filePath, basename, publicPath, fullPath } = entry;
    try {
      let output = renameTopLevelDecls(entry.output, appReserved);
      if (DYNAMIC_BASE) {
        if (basename === "launcher.js") output = patchOrFail(output, /return JSON\.parse\(new TextDecoder\(\)\.decode\(bytes\)\);/, 'return JSON.parse(new TextDecoder().decode(bytes).split("/__" + "IB__").join(self.__B));', "launcher.js catalogue base");
        output = baseToRuntime(output);
        await assertParses(output, { module: false });
        if (output.includes("__IB__")) throw new CodecPatchError(`${basename}: the dynamic-base placeholder survived in application code`);
      }
      const terserOnly = TERSER_ONLY.has(basename);
      if (OBFUSCATE) output = terserOnly ? await minifyVendor(output, { module: false }) : await runObfuscator(output, basename, appReserved);

      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, output, "utf8");
      await rm(filePath);
      emitted.set(publicPath, fullPath);

      const tag = !OBFUSCATE ? "(renamed)" : terserOnly ? "(terser only)" : "(obfuscated)";
      console.log(chalk.green(`  + ${basename} -> ${publicPath} ${tag}`));
    } catch (err) {
      if (err instanceof CodecPatchError) codecFailures.push(err.message);
      console.error(chalk.red(`  x ${basename}: ${err.message}`));
      failed++;
    }
  }

  if (codecFailures.length) {
    console.error(chalk.red("\nAborting: URL codec patching failed."));
    console.error(chalk.red("The client and the proxy would encode/decode with mismatched keys, breaking every proxied URL.\n"));
    for (const message of codecFailures) console.error(chalk.red(`  - ${message}`));
    process.exit(1);
  }
  if (failed) throw new Error(`${failed} file(s) failed to process`);
  if (proxyChoiceJs !== PROXY_CHOICE_COUNTS.js) throw new Error(`expected ${PROXY_CHOICE_COUNTS.js} proxy selector literals in application JS, replaced ${proxyChoiceJs}. Update PROXY_CHOICE_COUNTS.`);
  if (routeRewriteJs !== ROUTE_REWRITE_COUNT) throw new Error(`expected ${ROUTE_REWRITE_COUNT} page-route literals in application JS, rewrote ${routeRewriteJs}. Upstream changed.`);
  for (const ref of references) {
    if (!ref.file.includes(".js")) continue;
    for (const stale of ['"/apps"', '"/games"', '"/tabs"', '"/./apps"', '"/./games"', '"/./settings"']) {
      if (ref.source.includes(stale)) throw new Error(`stale clean page-route literal ${stale} left in ${ref.file}`);
    }
  }
  if (handlerJsCount !== INLINE_HANDLER_JS_COUNT) throw new Error(`expected ${INLINE_HANDLER_JS_COUNT} inline-handler identifier renames in JS, made ${handlerJsCount}. Upstream changed.`);

  await rm(JS_DIR, { recursive: true, force: true });

  const htmlFiles = await getHtmlFiles(DIST_DIR);
  // const analyticsPaths = {
  //   loader: registry.file(".js"),
  //   transport: `/${registry.dir()}`,
  //   sink: registry.file(""),
  //   param: randomItem(FILENAMES).slice(0, 2),
  //   key: Array.from(randomBytes(8)),
  // };
  // const analyticsIds = new Set();

  let proxyChoiceHtml = 0;
  /*
  let titleStripCount = 0;
  let titleAttrStripCount = 0;
  */
  const versionInfo = await resolveVersionInfo();
  let versionInjections = 0;
  let footerInjections = 0;
  console.log(`Settings version card: ${versionInfo.version ? `v${versionInfo.version}` : "-"} / ${versionInfo.updated ?? "-"}`);
  console.log(`\nUpdating ${htmlFiles.length} HTML files${OBFUSCATE_HTML ? " + obfuscating" : ""}...\n`);

  await Promise.all(
    htmlFiles.map(async htmlPath => {
      const name = path.relative(DIST_DIR, htmlPath).split(path.sep).join("/");
      let html = await readFile(htmlPath, "utf8");
      /*
      const titleStrip = stripTitleText(html);
      html = titleStrip.html;
      titleStripCount += titleStrip.count;
      const titleAttrStrip = stripTitleAttributes(html);
      html = titleAttrStrip.html;
      titleAttrStripCount += titleAttrStrip.count;
      if (/\stitle\s*=/i.test(html)) throw new Error(`${name}: title attributes still present after strip. Upstream changed.`);
      */
      for (const [from, to] of scopeRewrites) html = replaceAll(html, from, to);
      html = applyRewrites(html, rewrites);
      html = replaceAll(html, 'src="/home"', `src="${pageRoutes["/home"]}"`);
      if (PLATFORM === "cloudflare-pages" && name === "games.html") {
        const before = html;
        html = html.replace(/<option value="local">[\s\S]*?<\/option>\s*/, "");
        if (html === before) throw new Error("games.html: Local category option not found. Upstream changed.");
      }

      const proxyChoice = applyProxyChoiceValues(html);
      html = proxyChoice.source;
      proxyChoiceHtml += proxyChoice.count;

      const handlerAttrs = applyHandlerAttrs(html, handlerRenames);
      html = handlerAttrs.html;
      handlerHtmlCount += handlerAttrs.count;

      if (!/<head[\s>]/i.test(html)) throw new Error(`${name}: no <head> to carry the build marker. Upstream changed.`);
      html = html.replace(/<head([^>]*)>/i, `<head$1><meta name="generator" content="${buildId}">`);

      if (name === "settings.html") {
        const injected = injectVersionInfo(html, versionInfo);
        html = injected.html;
        versionInjections += injected.count;
      }

      if (name === "home.html") {
        const injected = injectFooterInfo(html, versionInfo, buildId);
        html = injected.html;
        footerInjections += injected.count;
      }

      //       const analytics = replaceAnalytics(html, analyticsPaths.loader);
      //       html = analytics.html;
      //       if (analytics.id) analyticsIds.add(analytics.id);

      references.push({ file: name, source: html });

      if (name === "settings.html") html = swapSettingsKeywords(swapCloakLabels(html));
      if (OBFUSCATE_HTML) html = await obfuscateHtml(html, name);
      await writeFile(htmlPath, html, "utf8");
      console.log(chalk.green(`  + ${name}${OBFUSCATE_HTML ? " (html-obfuscated)" : ""}`));
    }),
  );
  /*
  if (titleStripCount !== htmlFiles.length) throw new Error(`expected one <title> per HTML file (${htmlFiles.length}), stripped ${titleStripCount}. Upstream changed.`);
  console.log(`Stripped ${titleStripCount} <title> texts and ${titleAttrStripCount} title="" attributes`);
  */
  if (proxyChoiceHtml !== PROXY_CHOICE_COUNTS.html) throw new Error(`expected ${PROXY_CHOICE_COUNTS.html} proxy selector literals in HTML, replaced ${proxyChoiceHtml}. Update PROXY_CHOICE_COUNTS.`);
  if (handlerHtmlCount !== INLINE_HANDLER_HTML_COUNT) throw new Error(`expected ${INLINE_HANDLER_HTML_COUNT} inline-handler attributes in HTML, rewrote ${handlerHtmlCount}. Upstream changed.`);
  if (versionInjections !== VERSION_TOKEN_COUNT) throw new Error(`expected ${VERSION_TOKEN_COUNT} version tokens injected into settings.html, injected ${versionInjections}. Upstream changed.`);
  if (footerInjections !== FOOTER_TOKEN_COUNT) throw new Error(`expected ${FOOTER_TOKEN_COUNT} footer tokens injected into home.html, injected ${footerInjections}. Upstream changed.`);
  //   if (analyticsIds.size > 1) throw new Error(`HTML pages disagree on the analytics id: ${[...analyticsIds].join(", ")}`);
  //   if (analyticsIds.size === 1) {
  //     manifest.analytics = { id: [...analyticsIds][0], ...analyticsPaths };
  //     console.log(`\nAnalytics: proxied via ${analyticsPaths.loader}, hits to ${analyticsPaths.transport}/g/collect`);
  //   } else {
  //     console.log(chalk.yellow("\nAnalytics: no gtag block found in any page, nothing proxied"));
  //   }

  await mkdir(RUNTIME_DIR, { recursive: true });
  await writeFile(path.join(DIST_DIR, ".assetsignore"), ".runtime\n", "utf8");
  await writeFile(path.join(RUNTIME_DIR, "vendor-map.cjs"), `"use strict";\n// Generated by build.js on every build. Do not edit; do not serve.\nmodule.exports = ${JSON.stringify(vendorMapForDist(manifest), null, 2)};\n`, "utf8");
  await verifyRuntimeMap(manifest);
  if (STATIC_HOST) {
    const redirects = buildRedirects(manifest.routes);
    for (const clean of Object.keys(manifest.routes)) if (!(await exists(path.join(DIST_DIR, `${clean}.html`)))) throw new Error(`_redirects: ${clean}.html is not in dist/`);
    await writeFile(path.join(DIST_DIR, "_redirects"), redirects, "utf8");
    await writeFile(path.join(DIST_DIR, "_headers"), NETLIFY_HEADERS, "utf8");
    console.log(chalk.green("  netlify: wrote _redirects and _headers"));
    const needles = new Set();
    for (const url of [...NETLIFY_WISP.preferred, ...NETLIFY_WISP.fallback]) {
      const parsed = new URL(url);
      for (const needle of [url, parsed.host, parsed.hostname]) needles.add(needle.toLowerCase());
    }
    const leaks = [];
    for (const file of await collectFiles(DIST_DIR, name => /\.(m?js|cjs|html|json|css|txt|map)$|^_redirects$|^_headers$/.test(name))) {
      const text = (await readFile(file, "utf8")).toLowerCase();
      for (const needle of needles) if (text.includes(needle)) leaks.push(`${path.relative(DIST_DIR, file)} contains an endpoint in plain text`);
    }
    if (leaks.length) throw new Error(`wisp endpoints leaked into the build:\n  ${[...new Set(leaks)].join("\n  ")}`);
    if (NETLIFY_WISP_COUNT) console.log(chalk.green(`  netlify: ${NETLIFY_WISP_COUNT} Wisp endpoint(s) are not readable anywhere in dist/`));
  }

  console.log("\nVerifying build...");
  const distJsFiles = [];
  for (const file of await collectFiles(DIST_DIR, name => name.endsWith(".js") || name.endsWith(".mjs"))) {
    if (file.startsWith(RUNTIME_DIR)) continue;
    distJsFiles.push({ file: path.relative(DIST_DIR, file).split(path.sep).join("/"), source: await readFile(file, "utf8"), module: file.endsWith(".mjs") });
  }

  const gateRenames = new Map([...identifierRenames, ["Ultraviolet", ultravioletName]]);
  for (const spec of specs) for (const name of spec.globals ?? []) if (name.startsWith(UV_PREFIX) && !gateRenames.has(name)) gateRenames.set(name, name.replace(UV_PREFIX, uvPrefixName));
  const { checkedReferences } = await verifyBuild({ manifest, specs, emitted, references, distJsFiles, /* serverRoutes: manifest.analytics ? [manifest.analytics.loader] : [], */ identifierRenames: gateRenames, swLocalRenames });
  console.log(chalk.green(`  all checks passed (${emitted.size} emitted assets, ${distJsFiles.length} scripts parsed, ${checkedReferences} asset references resolved across ${references.length} files)`));

  if (STATIC_HOST) {
    for (const [clean, token] of Object.entries(manifest.routes)) {
      const target = path.join(DIST_DIR, `${token.slice(1)}.html`);
      await mkdir(path.dirname(target), { recursive: true });
      await rename(path.join(DIST_DIR, `${clean.slice(1)}.html`), target);
    }
    console.log(chalk.green(`  netlify: renamed ${Object.keys(manifest.routes).length} page(s) to their route tokens`));
  }

  if (BASE) {
    for (const name of ["block.html", "not-found.html", "404.html"]) {
      if (!(await exists(path.join(DIST_DIR, name)))) continue;
      const target = path.join(DIST_DIR, BASE.slice(1), name);
      await mkdir(path.dirname(target), { recursive: true });
      await rename(path.join(DIST_DIR, name), target);
    }
    console.log(chalk.green(`  base: everything is under ${BASE}/`));
  }

  console.log(chalk.green("\nBuild complete -> dist/"));
  console.log(chalk.blue(`\nBuild id: ${manifest.build}  scope: ${NEW_UV_SCOPE}  scramjet: ${NEW_SCRAMJET_SCOPE}  sw: ${manifest.sw}`));
}

build().catch(err => {
  if (err instanceof VerificationError) {
    console.error(chalk.red("\nBuild verification failed:\n"));
    console.error(chalk.red(err.message));
    console.error(chalk.gray("\ndist/ is incomplete and will be rebuilt from static/ on the next run.\n"));
  } else {
    console.error(chalk.red("\nBuild failed:"), err);
  }
  process.exit(1);
});
