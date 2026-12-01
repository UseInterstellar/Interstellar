import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import chalk from "chalk";

const ROUTES = { "/files/latest": "latest.bin", "/files/latest-lite": "latest-lite.bin" };
const BUILD_LIMIT = 20 * 60 * 1000;

export function mountPacks(app, { root, checkHours = 24, build = true }) {
  const directory = path.join(root, ".packs");

  for (const [route, file] of Object.entries(ROUTES)) {
    app.get(route, (_req, res) => {
      const full = path.join(directory, file);
      res.set({ "Cache-Control": "no-cache", "X-Robots-Tag": "noindex" });
      if (!existsSync(full)) return res.set("Retry-After", "60").sendStatus(503);
      res.type("application/octet-stream").sendFile(full, { dotfiles: "allow", cacheControl: false });
    });
  }

  if (!build) return;

  let running = null;
  const check = () => {
    if (running) return;
    const child = spawn(process.execPath, ["scripts/bundle-packs.js"], { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    running = child;
    const recent = [];
    const read = chunk => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (line.startsWith("packs: ")) console.log(chalk.cyan(line));
        recent.push(line);
        if (recent.length > 25) recent.shift();
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const limit = setTimeout(() => child.kill(), BUILD_LIMIT);
    limit.unref();
    const done = problem => {
      clearTimeout(limit);
      if (running !== child) return;
      running = null;
      if (problem) console.log(chalk.red(`App pack build failed (${problem}). Any earlier packs are still served.\n${recent.join("\n")}`));
    };
    child.on("error", error => done(error.message));
    child.on("close", code => done(code === 0 ? null : `exit ${code}`));
  };
  process.once("exit", () => running?.kill());

  const hours = Number(checkHours) > 0 ? Math.min(Number(checkHours), 24 * 20) : 24;
  setInterval(check, hours * 60 * 60 * 1000).unref();
  check();
}
