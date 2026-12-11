import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import chalk from "chalk";
import "dotenv/config";
import JavaScriptObfuscator from "javascript-obfuscator";
import mime from "mime";
import sharp from "sharp";
import { minify } from "terser";

const OBFUSCATOR_PROMO_PATTERN = /\[javascript-obfuscator\]|JavaScript Obfuscator Pro|obfuscator\.io/i;
for (const method of ["log", "info", "warn"]) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    if (args.some(arg => OBFUSCATOR_PROMO_PATTERN.test(String(arg)))) return;
    original(...args);
  };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["__IB__/block.html", "_headers", "_redirects", ".assetsignore"]);
const PLACEHOLDER = "/__IB__";
const MAX_RECOMMENDED = 20 * 1024 * 1024;

let LABEL = "singlefile";
const fail = message => {
  console.error(chalk.red(`${LABEL}: ${message}`));
  process.exit(1);
};

function wispHosts() {
  const hosts = new Set();
  for (const variable of ["WISP_URL", "WISP_PREFERRED", "WISP_FALLBACK"]) {
    for (const entry of (process.env[variable] ?? "").split(",")) {
      const text = entry.trim();
      if (!text) continue;
      try {
        hosts.add(new URL(/^wss?:\/\//i.test(text) ? text : `wss://${text}`).host);
      } catch {
        fail(`${variable} contains an invalid entry "${text}"`);
      }
    }
  }
  return [...hosts];
}

const PACK_BASE = "https://gointerstellar.app/files/";

function wispList(variable) {
  return (process.env[variable] ?? "")
    .split(",")
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => {
      const url = new URL(/^wss?:\/\//i.test(entry) ? entry : `wss://${entry}`);
      if (!url.pathname.endsWith("/")) fail(`${variable}: the path of "${entry}" must end with "/"`);
      return url.href;
    });
}

const WASM_SLOT = "__ISV_WASM__";

function packTransport(source) {
  const runs = source.match(/[A-Za-z0-9+/]{100000,}={0,2}/g) ?? [];
  if (runs.length !== 1 || source.includes(WASM_SLOT)) fail("the Epoxy transport changed shape: expected exactly one embedded WASM string");
  const wasm = Buffer.from(runs[0], "base64");
  if (wasm.toString("base64") !== runs[0]) fail("the Epoxy transport's WASM string cannot be rebuilt exactly");
  const script = Buffer.from(source.replace(runs[0], WASM_SLOT));
  const sizeField = Buffer.alloc(4);
  sizeField.writeUInt32LE(script.length);
  return gzipSync(Buffer.concat([sizeField, script, wasm]), { level: 9 });
}

const BASE91 = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i))
  .filter(char => !"<>&".includes(char))
  .join("");

function encode91(bytes) {
  let out = "";
  let queue = 0;
  let bits = 0;
  for (const byte of bytes) {
    queue |= byte << bits;
    bits += 8;
    if (bits > 13) {
      let value = queue & 8191;
      const width = value > 88 ? 13 : 14;
      if (width === 14) value = queue & 16383;
      queue >>>= width;
      bits -= width;
      out += BASE91[value % 91] + BASE91[Math.floor(value / 91)];
    }
  }
  if (bits) {
    out += BASE91[queue % 91];
    if (bits > 7 || queue > 90) out += BASE91[Math.floor(queue / 91)];
  }
  return out;
}

function externalClient(small) {
  const base = process.env.PACK_BASE || PACK_BASE;
  const address = new URL(small ? "latest-lite" : "latest", base).href;
  const single = wispList("WISP_URL");
  const preferred = single.length ? single : wispList("WISP_PREFERRED");
  const fallback = single.length ? [] : wispList("WISP_FALLBACK").filter(url => !preferred.includes(url));
  const key = randomBytes(32);
  const source = Buffer.from(JSON.stringify({ u: address, p: preferred, f: fallback })).map((byte, i) => byte ^ key[i % key.length]);
  const transport = readFileSync(path.join(ROOT, "node_modules", "@mercuryworkshop", "epoxy-transport", "dist", "index.mjs"), "utf8");
  return {
    url: address,
    payload: encode91(packTransport(transport)),
    boot: { source: Buffer.from(source).toString("base64"), key: key.toString("base64") },
  };
}

function walk(dir, base = dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, base));
    else files.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return files;
}

export function pickName(outDir, ext) {
  const words = readFileSync(path.join(ROOT, "src", "build", "words.txt"), "utf8")
    .split(/\r?\n/)
    .map(word => word.trim().toLowerCase())
    .filter(word => /^[a-z]{3,10}$/.test(word));
  if (words.length < 20) fail("src/build/words.txt has too few usable words");
  for (let attempt = 0; attempt < 100; attempt++) {
    const name = words[randomInt(words.length)];
    if (!existsSync(path.join(outDir, `${name}.${ext}`))) return name;
  }
  return fail("could not find an unused name");
}

function discoverImports(distDir, swName, code) {
  const href = `https://svg.invalid/${swName}`;
  const imports = [];
  const scope = {};
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (["globalThis", "global", "process", "require", "console"].includes(key)) continue;
    try {
      scope[key] = globalThis[key];
    } catch {}
  }
  const ctx = vm.createContext(scope);
  const quiet = () => {};
  Object.assign(ctx, { __B: "/__IB__", self: ctx, globalThis: ctx, location: new URL(href), addEventListener: quiet, skipWaiting: () => Promise.resolve(), clients: { matchAll: async () => [], claim: async () => {} } });
  ctx.console = { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet };
  ctx.navigator = { serviceWorker: {}, userAgent: "worker", language: "en", languages: ["en"] };
  ctx.importScripts = (...urls) => {
    for (const url of urls) {
      const pathname = new URL(url, href).pathname;
      imports.push(pathname);
      vm.runInContext(readFileSync(path.join(distDir, pathname), "utf8"), ctx, { filename: pathname });
    }
  };
  try {
    vm.runInContext(code, ctx);
  } catch (error) {
    fail(`could not evaluate ${swName} to find its imports: ${error.message}`);
  }
  if (imports.length < 2) fail(`${swName} imported ${imports.length} script(s); expected the proxy bundles. The build output changed shape.`);
  return imports;
}

function parseRedirects(distDir) {
  const file = path.join(distDir, "_redirects");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts.length >= 3 && parts[2] === "200" && parts[0].startsWith("/"))
    .map(([from, to]) => [from, to]);
}

const DEBUG_NAV = process.argv.includes("--debug-nav")
  ? '(function(){var t0=Date.now(),L=function(){try{console.log.apply(console,["[ISDBG]",Date.now()-t0].concat([].slice.call(arguments)))}catch(e){}},d=0;try{for(var x=window;x!==x.parent;x=x.parent)d++}catch(e){}var H=function(){try{return location.href.slice(-70)}catch(e){return"?"}};L("doc-v3","depth",d,H());addEventListener("beforeunload",function(){L("unload","depth",d,H())});if(window.navigation)navigation.addEventListener("navigate",function(e){L("navigate",e.navigationType,e.destination.url.slice(-70),"user",e.userInitiated)});document.addEventListener("load",function(e){var f=e.target;if(f&&f.tagName==="IFRAME"){var h="?";try{h=f.contentWindow.location.href.slice(-70)}catch(z){h="(x-origin)"}L("iframe-load",(f.className||"").slice(0,20),(f.getAttribute("src")||"").slice(-60),h)}},true);new MutationObserver(function(m){m.forEach(function(r){if(r.attributeName==="src"){L("src-set",(r.target.getAttribute("src")||"").slice(-70))}if(r.type==="childList"){r.addedNodes.forEach(function(n){if(n.tagName==="IFRAME")L("iframe-added",(n.getAttribute("src")||"").slice(-70))})}})}).observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:["src"]});var seen=new WeakSet(),cnt=0,walk=function(w,dp,path){try{var fs=w.document.querySelectorAll("iframe,frame");for(var i=0;i<fs.length;i++){var f=fs[i];if(!seen.has(f)){seen.add(f);if(++cnt<=40){var src="";try{src=(f.getAttribute("src")||"").slice(-80)}catch(z){}var host="";try{host=f.contentWindow.location.href.slice(-50)}catch(z){host="(x)"}L("nested-frame","d"+dp,"id="+(f.id||"").slice(0,20),"cls="+(f.className||"").slice(0,20),"src="+src,"now="+host,"in="+path)}}try{walk(f.contentWindow,dp+1,(f.getAttribute("src")||"").slice(-30))}catch(z){}}}catch(e){}};setInterval(function(){walk(window,1,"host")},200);var last={},c2=0,w2=function(w,p){try{var t=w.performance.timeOrigin;if(last[p]!==t){last[p]=t;if(++c2<=60)L("doc-new","p="+p,w.location.href.slice(-70),"rs="+w.document.readyState,"kids="+w.length)}for(var i=0;i<w.length;i++)w2(w[i],p+"."+i)}catch(e){}};setInterval(function(){w2(window,"t")},30);if(navigator.serviceWorker){navigator.serviceWorker.addEventListener("message",function(e){if(e.data&&e.data.isdbg)L.apply(null,e.data.isdbg)});try{navigator.serviceWorker.startMessages()}catch(z){}}})();'
  : "";
const loaderSource = ({ cacheName, origName = null, smallEdition = false }) => `const P=${JSON.stringify(PLACEHOLDER)},D=new URL(".",location.href).pathname.slice(0,-1),C=${JSON.stringify(cacheName)},T={},V=new URL(registration.scope).pathname==D+"/",A=self.addEventListener.bind(self);
self.__B=D;const X=${JSON.stringify(DEBUG_NAV)},dl=(...a)=>{try{clients.matchAll({includeUncontrolled:true}).then(cs=>cs.forEach(c=>c.postMessage({isdbg:a})))}catch(_){}};
self.addEventListener=(t,f,o)=>/^(fetch|message|install|activate)$/.test(t)?(T[t]??=[]).push(f):A(t,f,o);
const k=n=>n.startsWith(D+"/")?P+n.slice(D.length):null,tx=t=>t.split(P).join(D),M=new Map();
let ORIG,LITE;const RG=()=>"(function(){var s=navigator.serviceWorker;if(!s||!s.register)return;var r=s.register,O="+JSON.stringify(D+"/"+ORIG)+",N="+JSON.stringify(location.pathname)+";s.register=function(u,o){try{var a=new URL(u,location.href);if(a.origin===location.origin&&a.pathname===O)u=N}catch(e){}return r.call(s,u,o)}})();";
const inj=t=>{const s="<script>self.__B="+JSON.stringify(D)+";"+(LITE?"self.__lite=1;":"")+RG()+X+"</script>",i=t.toLowerCase().indexOf("<head"),j=i<0?-1:t.indexOf(">",i);return j<0?s+t:t.slice(0,j+1)+s+t.slice(j+1)};
const out=async(h,key)=>{const ct=h.headers.get("content-type")||"";if(!/text|javascript|json|xml|svg/.test(ct))return h;let t=M.get(key);if(t==null){t=tx(await h.text());if(ct.includes("html"))t=inj(t);M.set(key,t)}return new Response(t,{status:h.status,headers:{"content-type":ct}})};
const R=(async()=>{const c=await caches.open(C),x=async p=>tx(await(await c.match(p)).text()),m=JSON.parse(await(await c.match("/__sw")).text()),F={};
const info=${origName !== null ? JSON.stringify({ o: origName, s: smallEdition ? 1 : 0 }) : 'JSON.parse(await(await c.match("/__meta")).text())'};ORIG=info.o;LITE=info.s;
if(!V){const nf=self.fetch.bind(self);self.fetch=async(r,o)=>{try{const u=new URL(typeof r=="string"?r:r.url,location.href),y=u.origin==location.origin?k(decodeURIComponent(u.pathname)):null;if(y!=null&&((o&&o.method)||(r&&r.method)||"GET")=="GET"){const h=await c.match(y,{ignoreSearch:true});if(h)return out(h,y)}}catch(_){}return nf(r,o)};await Promise.all(m.i.map(async p=>F[p]=await x(p)));
self.importScripts=(...u)=>u.forEach(p=>(0,eval)(F[k(new URL(p,location).pathname)]));
(0,eval)(m.c)}return{c,r:m.r}})();
const H=(t,e)=>{const w=[];let r;const q=new Proxy(e,{get:(o,k)=>k=="respondWith"?v=>{r=v}:k=="waitUntil"?v=>w.push(v):typeof o[k]=="function"?o[k].bind(o):o[k]});(T[t]||[]).forEach(f=>f(q));return{r,w}};
A("install",e=>e.waitUntil(V?skipWaiting():R.then(()=>Promise.all(H("install",e).w))));
A("activate",e=>e.waitUntil(V?clients.claim():R.then(()=>Promise.all(H("activate",e).w))));
A("message",e=>{if(X&&!V){try{dl("[ISDBG-SW] msg",Object.keys(e.data||{}).join(",").slice(0,80))}catch(_){}}e.waitUntil(R.then(()=>H("message",e).w))});
A("fetch",e=>{const u=new URL(e.request.url),n=decodeURIComponent(u.pathname),y=k(n),own=u.origin==location.origin&&e.request.method=="GET"&&y!=null,top=e.request.destination=="document"&&n==D+"/";
if(V&&(!own||top))return;
e.respondWith(R.then(async({c,r})=>{if(own&&!top){let p=y;
for(const[f,t]of r){const s=f.endsWith("*");if(s?p.startsWith(f.slice(0,-1)):p==f){const g=t.replace(":splat",s?p.slice(f.length-1):"");if(/^https?:/.test(g))return fetch(g);p=g;break}}
const w=p.endsWith("/")?p.slice(0,-1):p,h=await c.match(p,{ignoreSearch:true})||await c.match(w+".html")||await c.match(w+"/index.html");if(h&&e.request.destination=="script"&&/wasm/.test(h.headers.get("content-type")||"")){const b=new Uint8Array(await h.arrayBuffer());let s="";for(let i=0;i<b.length;i+=8192)s+=String.fromCharCode.apply(null,b.subarray(i,i+8192));return new Response("if('document' in self&&document.currentScript){document.currentScript.remove()}self.WASM='"+btoa(s)+"';",{headers:{"content-type":"text/javascript"}})}if(h)return out(h,p)}
{const q=!V&&H("fetch",e).r;if(q&&X){const lg=z=>{try{const d=decodeURIComponent(u.pathname.split("/").pop()).split("").map((ch,i)=>i%4?String.fromCharCode(ch.charCodeAt(0)^4):ch).join("");dl("[ISDBG-SW]",e.request.method,e.request.destination||"-",e.request.mode,d.slice(0,130),z)}catch(_){}};return Promise.resolve(q).then(r=>{lg(r&&r.status+" "+(r.type||""));return r},er=>{lg("ERR "+(er&&er.message||er));throw er})}return q||fetch(e.request)}}))});
`;

const MAX_PACK = 64 * 1024 * 1024;
const CHECK_EVERY = 6 * 60 * 60 * 1000;
const downloadScript = ({ source, key }) => `
${
  DEBUG_NAV
    ? ""
    : `
  // Servers that do not answer make the transport log errors, some after the download is done. None of that belongs in the console.
  const NOISE = /Hyper client|Wisp|websocket|closure invoked|wbindgen/i;
  const noisy = value => NOISE.test(String(value && value.message || value));
  for (const method of ["error", "warn", "log", "info"]) {
    const real = console[method].bind(console);
    console[method] = (...args) => { if (!args.some(noisy)) real(...args); };
  }
  addEventListener("error", event => { if (noisy(event.message) || noisy(event.error)) event.preventDefault(); });
  addEventListener("unhandledrejection", event => { if (noisy(event.reason)) event.preventDefault(); });
`
}
  const downloadWith = async (say, known) => {
    const unbase = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
    const key = unbase(${JSON.stringify(key)});
    const from = JSON.parse(new TextDecoder().decode(unbase(${JSON.stringify(source)}).map((b, i) => b ^ key[i % key.length])));
    const decode91 = text => {
      const alphabet = ${JSON.stringify(BASE91)};
      const values = new Int16Array(128);
      for (let i = 0; i < 91; i++) values[alphabet.charCodeAt(i)] = i;
      const out = new Uint8Array(text.length);
      let used = 0, queue = 0, bits = 0, low = -1;
      for (let i = 0; i < text.length; i++) {
        const digit = values[text.charCodeAt(i)];
        if (low < 0) { low = digit; continue; }
        const value = low + digit * 91;
        low = -1;
        queue |= value << bits;
        bits += (value & 8191) > 88 ? 13 : 14;
        while (bits > 7) { out[used++] = queue & 255; queue >>>= 8; bits -= 8; }
      }
      if (low >= 0) out[used++] = (queue | low << bits) & 255;
      return out.subarray(0, used);
    };
    const parts = new Uint8Array(await new Response(new Blob([decode91(d.getElementById("p").textContent.trim())]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    const split = 4 + new DataView(parts.buffer).getUint32(0, true);
    let wasm = "";
    for (let i = split; i < parts.length; i += 32768) wasm += String.fromCharCode.apply(null, parts.subarray(i, i + 32768));
    const code = new TextDecoder().decode(parts.subarray(4, split)).replace(${JSON.stringify(WASM_SLOT)}, () => btoa(wasm));
    const moduleUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const Transport = (await import(moduleUrl)).default;
    URL.revokeObjectURL(moduleUrl);
    const within = (promise, ms, what) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(what + " timed out")), ms);
      promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
    // The transport hands headers over as an object (a value may be a list) or as name/value pairs.
    const headerOf = (response, wanted) => {
      const headers = response.headers || {};
      const hit = (Array.isArray(headers) ? headers : Object.entries(headers)).find(pair => String(pair[0]).toLowerCase() === wanted);
      return hit ? [].concat(hit[1])[0] : null;
    };
    const GROUP = 3, MAX_FAILED = 30, REMEMBERED = "isv-wisp";
    // Only a hash of the server is kept, so the address cannot be read back from storage.
    const hashOf = async text => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))));
    const recall = () => { try { return localStorage.getItem(REMEMBERED) || ""; } catch { return ""; } };
    const remember = async server => { try { localStorage.setItem(REMEMBERED, await hashOf(server)); } catch {} };
    // Two preferred then one fallback, so each group has a fallback while any are left. The list order is kept: the build puts the servers that cover the most filters first.
    const preferred = [...from.p], fallback = [...from.f], queue = [];
    while (preferred.length || fallback.length) queue.push(...preferred.splice(0, 2), ...fallback.splice(0, 1));
    let at = -1;
    const remembered = recall();
    if (remembered) {
      try {
        const hashes = await Promise.all(queue.map(hashOf));
        at = hashes.indexOf(remembered);
      } catch {}
    }
    if (at > 0) queue.unshift(...queue.splice(at, 1));
    if (!queue.length) throw new Error("Could not download the app files: no servers.");
    const drop = response => { try { response.body?.cancel().catch(() => {}); } catch {} };
    // Asks one server for the pack, and resolves once the website has answered through it (200, or 304 when the pack is unchanged).
    const ask = async server => {
      const transport = new Transport({ wisp: server });
      await within(transport.init(), 15000, "Connecting");
      let url = new URL(from.u), response;
      for (let hop = 0; hop < 4; hop++) {
        const request = transport.request(url, "GET", null, known ? { "if-none-match": known } : [], undefined);
        try {
          response = await within(request, 20000, "The request");
        } catch (error) {
          request.then(drop, () => {});
          throw error;
        }
        if (response.status < 300 || response.status > 399) break;
        const next = headerOf(response, "location");
        if (!next) break;
        drop(response);
        url = new URL(next, url);
      }
      if (response.status !== 200 && !(known && response.status === 304)) {
        drop(response);
        throw Object.assign(new Error("the website answered " + response.status), { status: response.status });
      }
      return { server, response };
    };
    // The first server in the group to answer wins. A 404 ends the wait: the file is missing through every server.
    const race = group => new Promise((resolve, reject) => {
      let waiting = group.length, settled = false;
      for (const server of group) {
        ask(server).then(
          winner => {
            if (settled) return drop(winner.response);
            settled = true;
            resolve(winner);
          },
          error => {
            waiting--;
            if (settled || (waiting && error.status !== 404)) return;
            settled = true;
            reject(error);
          }
        );
      }
    });
    say("Connecting...");
    // Load the WASM once first. Parallel first calls to init() would each load a copy and break each other.
    await within(new Transport({ wisp: queue[0] }).init(), 30000, "Loading the transport");
    let last = "no servers", failed = 0;
    while (queue.length && failed < MAX_FAILED) {
      const group = queue.splice(0, GROUP);
      say("Connecting..." + (failed ? " (" + failed + " servers did not work)" : ""));
      let winner = null, reader = null;
      try {
        winner = await race(group);
        await remember(winner.server);
        const response = winner.response;
        if (known && (response.status === 304 || headerOf(response, "etag") === known)) {
          drop(response);
          return null;
        }
        say("Downloading...");
        const length = Number(headerOf(response, "content-length")) || 0;
        reader = response.body.getReader();
        const chunks = [];
        let got = 0;
        for (;;) {
          const part = await within(reader.read(), 30000, "The download");
          if (part.done) break;
          chunks.push(part.value);
          got += part.value.length;
          if (got > ${MAX_PACK}) throw new Error("the file is larger than expected");
          say("Downloading... " + (length ? Math.min(100, Math.floor(got * 100 / length)) + "%" : (got / 1048576).toFixed(1) + " MB"));
        }
        const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
        if (length && bytes.length !== length) throw new Error("the download was cut short");
        if (bytes[0] !== 31 || bytes[1] !== 139) throw new Error("the website did not send an app pack");
        return { bytes, etag: headerOf(response, "etag") || "" };
      } catch (error) {
        last = String(error && error.message || error);
        if (error && error.status === 404) break;
        if (reader) reader.cancel().catch(() => {});
        if (winner) {
          // Only the winner failed. The rest of its group has not had a full turn, so they go again.
          failed++;
          queue.unshift(...group.filter(server => server !== winner.server));
        } else {
          failed += group.length;
        }
      }
    }
    throw new Error("Could not download the app files: " + last + ". Reload to try again.");
  };
  const download = (known = "", quiet = false) => downloadWith(quiet ? () => {} : say, known);`;

export const bootScript = ({ cacheName, loaderName, count, defaults = null, external = null }) => `(async () => {
  const C = ${JSON.stringify(cacheName)}, L = ${JSON.stringify(loaderName)};
  window.__tabDefaults = ${JSON.stringify(defaults).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")};
  const d = document, f = d.getElementById("f"), m = d.getElementById("m");
  const say = text => { m.textContent = text; m.style.display = text ? "block" : "none"; };${external ? downloadScript(external) : ""}
  try {
    if (location.protocol === "file:") throw new Error("Service workers cannot run from file://. Upload the file and its loader .js together to a website (or serve the folder over http://localhost) and open it from there.");
    if (!("serviceWorker" in navigator)) throw new Error("This browser cannot run service workers here.");
    const base = new URL(".", location.href);
    const cache = await caches.open(C);
    const install = async packed => {
      const bytes = new Uint8Array(await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
      const headLength = new DataView(bytes.buffer).getUint32(0, true);
      const index = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headLength)));
      if (${external ? '!["/__sw", "/__meta"].every(name => index.some(row => row[0] === name))' : `index.length !== ${count}`}) throw new Error("Corrupt payload.");
      const start = 4 + headLength;
      for (let i = 0; i < index.length; i += 16) {
        await Promise.all(index.slice(i, i + 16).map(([path, type, at, size]) => cache.put(path, new Response(bytes.slice(start + at, start + at + size), { headers: { "content-type": type } }))));
      }
    };
${
  external
    ? `    // A newer pack found by an earlier visit waits in the cache. It is put in place here, before the app starts.
    if ((await cache.match("/__pending")) && (await cache.match("/__ok"))) {
      say("Updating...");
      try {
        const next = new Uint8Array(await (await cache.match("/__pending")).arrayBuffer());
        const tag = (await (await cache.match("/__pending-etag"))?.text()) ?? "";
        await install(next);
        await cache.put("/__etag", new Response(tag));
        const old = await navigator.serviceWorker.getRegistration(base.pathname);
        if (old) await old.unregister();
      } catch {
        await cache.delete("/__ok");
      }
      await cache.delete("/__pending");
      await cache.delete("/__pending-etag");
    }
    // Asks the website whether the pack has changed. An unchanged pack answers 304, which costs a few hundred bytes.
    const recheck = async () => {
      try {
        if (Date.now() - Number(localStorage.getItem("isv-checked") || 0) < ${CHECK_EVERY}) return;
        const tag = await (await cache.match("/__etag"))?.text();
        if (!tag || (await cache.match("/__pending"))) return;
        localStorage.setItem("isv-checked", String(Date.now()));
        await new Promise(done => setTimeout(done, 20000));
        const got = await download(tag, true);
        if (!got) return;
        await cache.put("/__pending-etag", new Response(got.etag));
        await cache.put("/__pending", new Response(got.bytes));
      } catch {}
    };
`
    : ""
}    if (!(await cache.match("/__ok"))) {
${
  external
    ? `      const got = await download();
      say("Unpacking...");
      await install(got.bytes);
      await cache.put("/__etag", new Response(got.etag));`
    : `      say("Unpacking...");
      const b64 = d.getElementById("p").textContent.replace(/\\s+/g, "");
      const packed = new Uint8Array(Math.ceil(b64.length * 3 / 4));
      let used = 0;
      for (let i = 0; i < b64.length; i += 1 << 20) {
        const bin = atob(b64.slice(i, i + (1 << 20)));
        for (let j = 0; j < bin.length; j++) packed[used++] = bin.charCodeAt(j);
      }
      await install(packed.subarray(0, used));`
}
      await cache.put("/__ok", new Response("1"));
      try { navigator.storage?.persist?.(); } catch {}
    }
${external ? "    recheck();\n" : ""}    say("Starting...");
    const loaderUrl = new URL(L, base);
    let reg;
    for (let attempt = 0; !reg; attempt++) {
      try {
        reg = await navigator.serviceWorker.register(loaderUrl, { scope: base.pathname });
      } catch (error) {
        if (attempt < 2) { await new Promise(done => setTimeout(done, 800 * (attempt + 1))); continue; }
        let why = "";
        try {
          const probe = await fetch(loaderUrl, { cache: "no-store" });
          why = " The loader file answered " + probe.status + " (" + (probe.headers.get("content-type") || "no content type") + ").";
        } catch (probeError) {
          why = " The loader file could not be fetched at all: " + probeError.message + ".";
        }
        throw new Error("Could not register " + L + ": " + error.message + "." + why + " If it keeps failing, open " + loaderUrl.href + " in a tab, and try again without extensions or filters.");
      }
    }
    const worker = reg.installing || reg.waiting || reg.active;
    if (worker.state !== "activated") await new Promise(done => worker.addEventListener("statechange", () => worker.state === "activated" && done()));
    for (const key of await caches.keys()) if (key.startsWith("isv-") && key !== C) await caches.delete(key);
    f.addEventListener("load", () => {
      try {
        const doc = f.contentDocument;
        const XHTML = "http://www.w3.org/1999/xhtml";
        const targets = [d];
        try {
          if (window.top !== window && (window.top.document.contentType === "image/svg+xml" || window.top.document.documentElement.hasAttribute("data-entry"))) targets.push(window.top.document);
        } catch {}
        const show = (target, title, icon) => {
          if (title && target.title !== title) target.title = title;
          if (!icon) return;
          let link = target.querySelector('link[rel~="icon"]');
          if (!link) {
            let head = target.getElementsByTagNameNS(XHTML, "head")[0];
            if (!head) head = target.documentElement.insertBefore(target.createElementNS(XHTML, "head"), target.documentElement.firstChild);
            link = head.appendChild(target.createElementNS(XHTML, "link"));
            link.setAttribute("rel", "icon");
          }
          if (link.getAttribute("href") !== icon) { link.removeAttribute("type"); link.setAttribute("href", icon); }
        };
        const mirror = () => {
          const icon = doc.querySelector('link[rel~="icon"]');
          for (const target of targets) show(target, doc.title, icon && icon.href);
        };
        mirror();
        if (doc.head) new MutationObserver(mirror).observe(doc.head, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["href"] });
      } catch {}
    });
    f.src = base.pathname;
    say("");
  } catch (error) {
    say(String(error && error.message || error));
  }
})();`;

process.on("uncaughtException", () => {});
process.on("unhandledRejection", () => {});

const SMALL_LIMIT = 5_000_000;

async function slimForSmallEdition(entries) {
  const hashOf = data => createHash("sha256").update(data).digest("hex");
  const media = path.join(ROOT, "static", "assets", "media");
  const listed = [...readFileSync(path.join(ROOT, "static", "assets", "js", "main.js"), "utf8").matchAll(/url: "\/assets\/media\/background\/([^"]+)"/g)].map(match => match[1]);
  if (!listed.length) fail("--small found no background list in static/assets/js/main.js");
  const backgrounds = new Set(listed.map(name => hashOf(readFileSync(path.join(media, "background", name)))));
  const thumbnails = new Set(readdirSync(path.join(media, "icons")).map(name => hashOf(readFileSync(path.join(media, "icons", name)))));

  const found = new Set();
  const kept = [];
  let before = 0;
  let after = 0;
  for (const entry of entries) {
    const hash = hashOf(entry.data);
    if (backgrounds.has(hash)) {
      found.add(hash);
      continue;
    }
    if (thumbnails.has(hash)) {
      before += entry.data.length;
      try {
        const image = sharp(entry.data, { animated: true });
        const smaller = await image.resize({ width: 144, withoutEnlargement: true }).webp({ quality: 32, effort: 6 }).toBuffer();
        if (smaller.length < entry.data.length) {
          entry.data = smaller;
          entry.type = "image/webp";
        }
      } catch {}
      after += entry.data.length;
    }
    kept.push(entry);
  }
  if (found.size !== backgrounds.size) fail(`--small matched ${found.size} of ${backgrounds.size} background images in dist/. Run without --no-build.`);
  if (!before) fail("--small matched no thumbnails in dist/. Run without --no-build.");
  console.log(chalk.gray(`${LABEL}: small edition removed ${found.size} backgrounds; thumbnails ${(before / 1048576).toFixed(1)} MB -> ${(after / 1048576).toFixed(1)} MB`));
  return kept;
}

export function staticBuild(extra = []) {
  return spawnSync(process.execPath, ["src/build.js", "--netlify", "--dynamic-base", ...extra], { cwd: ROOT, stdio: "inherit", env: process.env }).status === 0;
}

export async function packDist({ distDir, smallEdition = false, describe = false }) {
  const hosts = wispHosts();
  if (!existsSync(distDir)) fail(`${path.relative(ROOT, distDir)}/ does not exist`);
  const redirectsFile = path.join(distDir, "_redirects");
  if (
    !existsSync(redirectsFile) ||
    !readFileSync(redirectsFile, "utf8")
      .split(/\r?\n/)
      .some(line => line.startsWith(`${PLACEHOLDER}/ `) && line.endsWith(".html 200"))
  )
    fail("dist/ is not a --netlify build (no home redirect). Run without --no-build.");

  const baseDir = path.join(distDir, PLACEHOLDER.slice(1));
  const rootScripts = existsSync(baseDir) ? readdirSync(baseDir).filter(name => name.endsWith(".js") && statSync(path.join(baseDir, name)).isFile()) : [];
  if (rootScripts.length !== 1) fail(`expected exactly one worker script in dist${PLACEHOLDER}, found ${rootScripts.length}`);
  const loaderName = rootScripts[0];
  const loaderRel = `${PLACEHOLDER.slice(1)}/${loaderName}`;
  const swCode = readFileSync(path.join(distDir, loaderRel), "utf8");
  const imports = discoverImports(distDir, loaderRel, swCode);
  const buildId = (loaderName.match(/\.([0-9a-f]{8})\.js$/) ?? [])[1];
  if (!buildId) fail(`cannot read a build id from ${loaderName}`);

  let entries = [];
  for (const rel of walk(distDir)) {
    if (SKIP.has(rel) || !rel.startsWith(`${PLACEHOLDER.slice(1)}/`) || rel === loaderRel) continue;
    entries.push({ path: `/${rel}`, type: mime.getType(rel) ?? "application/octet-stream", data: readFileSync(path.join(distDir, rel)) });
  }

  if (smallEdition) entries = await slimForSmallEdition(entries);

  // The backgrounds are most of the size. Re-encode them smaller (same paths, so nothing else changes).
  const argNumber = (name, fallback) => {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    const value = hit ? Number(hit.split("=")[1]) : fallback;
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const lite = process.argv.includes("--lite");
  const bgWidth = argNumber("bg-width", lite ? 640 : 1024);
  const bgQuality = argNumber("bg-quality", lite ? 28 : 35);
  if (!process.argv.includes("--full-size")) {
    let before = 0;
    let after = 0;
    for (const entry of entries) {
      if (!/\.(webp|jpe?g)$/i.test(entry.path) || entry.data.length < 16 * 1024) continue;
      before += entry.data.length;
      try {
        const small = await sharp(entry.data).resize({ width: bgWidth, withoutEnlargement: true }).webp({ quality: bgQuality, effort: 5 }).toBuffer();
        if (small.length < entry.data.length) {
          entry.data = small;
          entry.type = "image/webp";
        }
      } catch {}
      after += entry.data.length;
    }
    console.log(chalk.gray(`${LABEL}: backgrounds ${(before / 1048576).toFixed(1)} MB -> ${(after / 1048576).toFixed(1)} MB (width ${bgWidth}, quality ${bgQuality}; --lite makes them smaller, --full-size keeps them as they are)`));
  }
  for (const url of imports) if (!entries.some(entry => entry.path === url)) fail(`worker imports ${url}, which is not in dist/`);

  entries.push({ path: "/__sw", type: "application/json", data: Buffer.from(JSON.stringify({ c: swCode, i: imports, r: parseRedirects(distDir) })) });
  if (describe) entries.push({ path: "/__meta", type: "application/json", data: Buffer.from(JSON.stringify({ o: loaderName, s: smallEdition ? 1 : 0 })) });

  for (const entry of entries) {
    if (!/^text\/|javascript|json|svg/.test(entry.type)) continue;
    const text = entry.data.toString("latin1");
    for (const host of hosts) if (text.includes(host)) fail(`Wisp host ${host} is readable in ${entry.path}`);
  }
  for (const entry of entries) {
    const runs = entry.data.toString("latin1").match(/[\x20-\x7e]{8,}/g) ?? [];
    if (runs.some(run => run.toLowerCase().includes("scramjet"))) fail(`${entry.path} contains the word "scramjet"`);
  }

  let offset = 0;
  const index = entries.map(entry => {
    const row = [entry.path, entry.type, offset, entry.data.length];
    offset += entry.data.length;
    return row;
  });
  const head = Buffer.from(JSON.stringify(index));
  const sizeField = Buffer.alloc(4);
  sizeField.writeUInt32LE(head.length);
  const packed = gzipSync(Buffer.concat([sizeField, head, ...entries.map(entry => entry.data)]), { level: 9 });

  return { packed, count: entries.length, loaderName, buildId };
}

const hashedName = (name, source) => name.replace(/\.js$/, `-${createHash("sha256").update(source).digest("hex").slice(0, 6)}.js`);

async function obfuscateLoader(source) {
  const minified = await minify(source, { compress: { drop_console: false, passes: 2 }, mangle: true, format: { comments: false } });
  if (!minified.code) fail("terser returned empty output for the loader");
  return JavaScriptObfuscator.obfuscate(minified.code, {
    identifiersPrefix: `_${createHash("sha1").update(source).digest("hex").slice(0, 8)}_`,
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.5,
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: false,
    identifierNamesGenerator: "mangled-shuffled",
    renameGlobals: false,
    selfDefending: false,
    splitStrings: true,
    splitStringsChunkLength: 5,
    stringArray: true,
    stringArrayEncoding: ["base64"],
    stringArrayThreshold: 1,
    transformObjectKeys: false,
    unicodeEscapeSequence: false,
  }).getObfuscatedCode();
}

const PAYLOAD_SLOT = "__ISV_PAYLOAD_SLOT__";

function breakWords(text) {
  let out = text;
  for (const match of [...text.matchAll(/wisp|cloak/gi)].reverse()) out = out.slice(0, match.index + 2) + "\n" + out.slice(match.index + 2);
  return out;
}

const WORD_SWAPS = [
  { from: "wisp", to: "relay", pattern: /wisp(?!_|\s*:)/gi },
  { from: "cloak", to: "veil", pattern: /cloak/gi },
];

export function scrubWords(text) {
  let out = text;
  for (const { to, pattern } of WORD_SWAPS) {
    out = out.replace(pattern, match => (match[0] === match[0].toUpperCase() ? to[0].toUpperCase() + to.slice(1) : to));
  }
  return out;
}

export async function buildSingleFile({ kind, ext = kind, wrap, outSub }) {
  LABEL = `build-${kind}`;
  const outDir = path.join(ROOT, "singlefile", kind, outSub ?? "");
  mkdirSync(outDir, { recursive: true });
  const hosts = wispHosts();
  if (!hosts.length) fail("no Wisp servers found. Set WISP_URL, or WISP_PREFERRED / WISP_FALLBACK, in .env (see .env.example).");
  const smallEdition = process.argv.includes("--small");

  let result;
  if (process.argv.includes("--external")) {
    const external = externalClient(smallEdition);
    const id = randomBytes(4).toString("hex");
    const cacheName = `isv-x${id}`;
    const loader = await obfuscateLoader(loaderSource({ cacheName }));
    result = { cacheName, loader, publishedLoader: hashedName(`${pickName(outDir, "js").split("-")[0]}.${id}.js`, loader), external, count: 0 };
  } else {
    if (!process.argv.includes("--no-build")) {
      console.log(chalk.cyan(`Building static site with ${hosts.length} Wisp host(s)...`));
      if (!staticBuild()) fail("the static build failed");
    }
    const pack = await packDist({ distDir: path.join(ROOT, "dist"), smallEdition });
    const cacheName = `isv-${pack.buildId}${smallEdition ? "s" : ""}`;
    const loader = await obfuscateLoader(loaderSource({ cacheName, origName: pack.loaderName, smallEdition }));
    result = { cacheName, loader, publishedLoader: hashedName(pack.loaderName, loader), external: null, count: pack.count, packed: pack.packed };
  }
  const { cacheName, loader, publishedLoader, external, count, packed } = result;

  const name = pickName(outDir, ext);
  const payloadText = external ? external.payload : breakWords(packed.toString("base64"));
  const template = wrap({ name, payload: PAYLOAD_SLOT, cacheName, loaderName: publishedLoader, count, external: external?.boot ?? null });
  const output = scrubWords(template).split(PAYLOAD_SLOT).join(payloadText);
  writeFileSync(path.join(outDir, `${name}.${ext}`), output);
  writeFileSync(path.join(outDir, publishedLoader), loader);

  const size = Buffer.byteLength(output);
  const shown = `singlefile/${kind}/${outSub ? `${outSub}/` : ""}`;
  console.log(chalk.green(`\nWrote ${name}.${ext} (${(size / 1048576).toFixed(1)} MB${external ? "" : `, ${count} files`}) and ${publishedLoader} (${loader.length} bytes) to ${shown}.`));
  console.log(chalk.gray(`Upload the .${ext} and ${publishedLoader} together into any folder on the host (or its root). They work from wherever they are placed. Wisp: ${hosts.length} host(s), encoded by the build (split, base64, xor), not present in clear text.`));
  if (external) {
    console.log(chalk.cyan(`\nExternal build: on first use it downloads ${external.url} over Wisp and keeps that copy.`));
    console.log(chalk.gray("Your website serves that address when files.enabled is true in config.js."));
  }
  if (size > MAX_RECOMMENDED) console.log(chalk.yellow("Warning: over 20 MB; jsDelivr and some hosts reject files that large."));
  if (smallEdition && !external && size >= SMALL_LIMIT) console.log(chalk.yellow(`Warning: the small edition is ${size.toLocaleString("en-US")} bytes, not under the 5,000,000 it aims for.`));
  if (outSub) return { name: `${name}.${ext}`, loader: publishedLoader };
  process.exit(0);
}
