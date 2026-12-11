import { rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { cloakDefaults, frameCloak, prepareCloak } from "./cloak-svg.js";
import { cloakBody, iconLink, plainBody, xml } from "./frame-page.js";
import { buildSingleFile, pickName, scrubWords } from "./singlefile.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CDN_HOST = "cdn.jsdelivr.net";
const MAX_COUNT = 100;

const fail = message => {
  console.error(chalk.red(`build-svg: ${message}`));
  process.exit(1);
};

const args = process.argv.slice(2);

function valueOf(name) {
  const flag = args.findIndex(arg => arg === name || arg.startsWith(`${name}=`));
  if (flag === -1) return undefined;
  if (args[flag].includes("=")) return args[flag].split("=")[1];
  const next = args[flag + 1];
  return next && !next.startsWith("--") ? next : "";
}

const cloakValue = valueOf("--cloak");
if (cloakValue !== undefined && !cloakValue) fail("--cloak needs a name, e.g. pnpm build:svg --cloak nginx");
const cloak = cloakValue || null;

const cdnValue = valueOf("--cdn");
const cdn = cdnValue !== undefined;
if (cdn && !cloak) fail("--cdn needs --cloak too, e.g. pnpm build:svg --cloak nginx --cdn");

const countValue = valueOf("--count");
if (countValue !== undefined && !cdn) fail("--count only works with --cdn");
const count = countValue === undefined ? 1 : Number(countValue);
if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) fail(`--count needs a whole number from 1 to ${MAX_COUNT}`);

const svgDoc = (defaults, body) => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">${defaults?.icon ? `\n<head xmlns="http://www.w3.org/1999/xhtml">${iconLink(defaults.icon)}</head>` : ""}
<title>${xml(defaults?.title || "Loading")}</title>
<foreignObject x="0" y="0" width="100%" height="100%">
${body}
</foreignObject>
</svg>
`;

const loaderSource = appName => `(() => {
const APP = window.__isvFolder + ${JSON.stringify(appName)}, frame = document.getElementById("f"), note = document.getElementById("m");
if (!frame || !window.__isvFolder) return;
frame.addEventListener("error", () => {
  note.textContent = "Could not load Interstellar from the CDN.";
  note.style.display = "block";
});
frame.src = APP;
})();
`;

function parseLink(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.host !== CDN_HOST) return null;
  const slash = url.pathname.lastIndexOf("/");
  const file = url.pathname.slice(slash + 1);
  if (/\.js$/i.test(file)) return { folder: `${url.origin}${url.pathname.slice(0, slash + 1)}`, loader: url.href };
  if (/\.(svg|html?)$/i.test(file)) return null;
  return { folder: url.href.endsWith("/") ? url.href : `${url.href}/`, loader: null };
}

async function askLink() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  try {
    for (;;) {
      process.stdout.write(chalk.cyan("\nPaste your jsDelivr link (the folder you uploaded to, or the loader .js): "));
      const next = await lines.next();
      if (next.done) fail("no jsDelivr link given, so no cloak was written. The app files are still in the upload folder.");
      const parsed = parseLink(next.value.trim());
      if (parsed) return parsed;
      console.log(chalk.red(`That is not a https://${CDN_HOST}/ folder or .js link. Try again.`));
    }
  } finally {
    rl.close();
  }
}

function writeCloaks({ folder, loader, defaults, bundle }) {
  const cloakDir = prepareCloak(cloak);
  const boot = `window.__isvFolder = ${JSON.stringify(folder)};
const cdnScript = document.createElementNS("http://www.w3.org/1999/xhtml", "script");
cdnScript.src = ${JSON.stringify(loader)};
cdnScript.onerror = () => {
  const note = document.getElementById("m");
  note.textContent = "Could not load Interstellar from the CDN.";
  note.style.display = "block";
};
body.appendChild(cdnScript);`;
  const names = [];
  for (let i = 0; i < count; i++) {
    const name = pickName(cloakDir, "svg");
    writeFileSync(path.join(cloakDir, `${name}.svg`), scrubWords(svgDoc(defaults, cloakBody({ bundle, defaults, ext: "svg", name, payload: "", boot }))));
    names.push(`${name}.svg`);
  }
  console.log(chalk.green(`\nWrote ${count} cloak(s) to singlefile/svg/${cloak}/:`));
  for (const name of names) console.log(chalk.white(`  ${name}`));
  console.log(chalk.gray(`Each one loads Interstellar from ${folder}.`));
}

async function warnIfMissing(loader) {
  const ok = await fetch(loader, { method: "HEAD" }).then(res => res.ok).catch(() => false);
  if (!ok) console.log(chalk.yellow(`Warning: ${loader} is not there yet. The cloaks are written anyway and will load once it is (jsDelivr can take a few minutes).`));
}

// Mode 1: --cdn <link>. Reuses a loader already on jsDelivr. Builds nothing.
async function reuseLoader() {
  const defaults = cloakDefaults(cloak);
  const bundle = frameCloak(cloak);
  const parsed = parseLink(cdnValue);
  if (!parsed || !parsed.loader) {
    const isApp = /\.svg$/i.test(cdnValue);
    fail(
      `--cdn needs the loader .js link on jsDelivr, not the app SVG${isApp ? " you passed" : ""}. ` +
        `Use the short .js file from the upload folder (e.g. ...@main/panel.js), not the .svg or the hashed .js. ` +
        `Example: --cdn https://cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/<name>.js`,
    );
  }
  await warnIfMissing(parsed.loader);
  writeCloaks({ ...parsed, defaults, bundle });
  process.exit(0);
}

async function buildAndUpload() {
  const defaults = cloakDefaults(cloak);
  const bundle = frameCloak(cloak);
  const uploadSub = `cdn/${cloak}`;
  rmSync(path.join(ROOT, "singlefile", "svg", uploadSub), { recursive: true, force: true });

  const app = await buildSingleFile({
    kind: "svg",
    outSub: uploadSub,
    wrap: options => svgDoc(null, plainBody({ ...options, defaults: null })),
  });
  const uploadDir = path.join(ROOT, "singlefile", "svg", uploadSub);
  const loaderName = `${pickName(uploadDir, "js")}.js`;
  writeFileSync(path.join(uploadDir, loaderName), loaderSource(app.name));

  console.log(chalk.cyan("\nUpload these files to one folder on jsDelivr (GitHub or npm), together:"));
  console.log(chalk.white(`  ${app.name}`));
  console.log(chalk.white(`  ${app.loader}`));
  console.log(chalk.white(`  ${loaderName}`));
  console.log(chalk.gray(`They are in singlefile/svg/${uploadSub}/. Next time, pass only the loader link: --cdn <link to ${loaderName}>`));

  const link = await askLink();
  const loader = link.loader ?? `${link.folder}${loaderName}`;
  await warnIfMissing(loader);
  writeCloaks({ folder: link.folder, loader, defaults, bundle });
  process.exit(0);
}

if (cdn) {
  if (cdnValue) await reuseLoader();
  else await buildAndUpload();
}

const defaults = cloak ? cloakDefaults(cloak) : null;
const bundle = cloak ? frameCloak(cloak) : null;

const wrap = options =>
  svgDoc(
    defaults,
    bundle ? cloakBody({ ...options, bundle, defaults, ext: "svg" }) : plainBody({ ...options, defaults }),
  );

if (cloak) prepareCloak(cloak);
if (cloak) {
  await buildSingleFile({ kind: "svg", wrap, outSub: cloak });
  console.log(chalk.gray(`The .svg also holds the ${bundle.pages.length} cloak page(s), so singlefile/svg/${cloak}/ is just that file and its .js.`));
  process.exit(0);
}
await buildSingleFile({ kind: "svg", wrap });
