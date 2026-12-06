import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";
import { packDist, staticBuild } from "./singlefile.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKS = path.join(ROOT, ".packs");
const STATE = path.join(PACKS, "state.json");
const LOCK = path.join(PACKS, "lock");
const VARIANTS = [
  { file: "latest.bin", smallEdition: false },
  { file: "latest-lite.bin", smallEdition: true },
];
const SOURCES = ["static", "src/build.js", "src/build", "src/games.js", "src/version.js", "scripts/singlefile.js", "scripts/bundle-packs.js", "package.json", "pnpm-lock.yaml", "patches", "vendor"];
const SETTINGS = ["WISP_URL", "WISP_PREFERRED", "WISP_FALLBACK"];

function fingerprint() {
  const hash = createHash("sha256");
  const add = relative => {
    const full = path.join(ROOT, relative);
    if (relative === "static/decoy" || !existsSync(full)) return;
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full).sort()) add(`${relative}/${name}`);
      return;
    }
    const data = readFileSync(full);
    hash.update(`${relative}\0${data.length}\0`).update(data);
  };
  SOURCES.forEach(add);
  for (const name of SETTINGS) hash.update(`${name}=${process.env[name] ?? ""}\0`);
  return hash.digest("hex");
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function takeLock() {
  try {
    writeFileSync(LOCK, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    const owner = Number(readFileSync(LOCK, "utf8"));
    if (owner && alive(owner)) return false;
    writeFileSync(LOCK, String(process.pid));
    return true;
  }
}

async function main() {
  if (!SETTINGS.some(name => (process.env[name] ?? "").trim())) {
    throw new Error("no Wisp servers are set, so a pack would have none built in. Add WISP_URL, or WISP_PREFERRED / WISP_FALLBACK, to .env (or the host environment) on this server. See .env.example. The existing packs, if any, are left as they are.");
  }
  mkdirSync(PACKS, { recursive: true });
  const current = fingerprint();
  const servers = SETTINGS.map(name => (process.env[name] ?? "").split(",").filter(entry => entry.trim()).length);
  const wisp = process.env.WISP_URL?.trim() ? "1 (WISP_URL)" : `${servers[1]} preferred + ${servers[2]} fallback`;
  let built = null,
    builtAt = null;
  try {
    ({ fingerprint: built, builtAt } = JSON.parse(readFileSync(STATE, "utf8")));
  } catch {}
  if (!process.argv.includes("--force") && built === current && VARIANTS.every(variant => existsSync(path.join(PACKS, variant.file)))) {
    console.log(`packs: no changes since the build at ${builtAt ?? "an unknown time"}, keeping the current packs. This run sees ${wisp} Wisp servers. Use --force to rebuild anyway.`);
    return;
  }
  if (!takeLock()) {
    console.log("packs: another process is already building them");
    return;
  }
  const buildDir = path.join(PACKS, "build");
  try {
    console.log(`packs: rebuilding with ${wisp} Wisp servers${process.argv.includes("--force") ? " (forced)" : ""}`);
    if (!staticBuild(["--pack-out"])) throw new Error("the static build failed");
    const finished = [];
    for (const { file, smallEdition } of VARIANTS) {
      const { packed } = await packDist({ distDir: buildDir, smallEdition, describe: true });
      writeFileSync(path.join(PACKS, `${file}.new`), packed);
      finished.push({ file, size: packed.length });
    }
    for (const { file, size } of finished) {
      renameSync(path.join(PACKS, `${file}.new`), path.join(PACKS, file));
      console.log(`packs: ${file} ready (${(size / 1048576).toFixed(1)} MB)`);
    }
    writeFileSync(STATE, JSON.stringify({ fingerprint: current, builtAt: new Date().toISOString(), wisp }));
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(LOCK, { force: true });
  }
}

try {
  await main();
  process.exit(0);
} catch (error) {
  console.error(`packs: ${error?.stack ?? error}`);
  process.exit(1);
}
