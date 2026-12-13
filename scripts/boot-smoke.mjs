// Real-pi boot smoke: the gate the unit fakes cannot be.
//
// Both historical defects in this repo shipped green through a fake-only
// suite: the Volta `.bin/pi` shadow (a stale local pi silently replacing
// the host pi) and the `pi.ui` crash (a fake wider than pi's real API).
// This script boots the PINNED pi from test/host in rpc mode, in this
// repo, against a throwaway agent dir, and requires:
//   1. no node_modules/.bin/pi in the repo root (the Volta vector),
//   2. a successful get_commands response,
//   3. no extension load errors naming this package,
//   4. a fresh dist/ whose generated package.json points pi at ./index.js.
// Run `bun run build` first. Exit 1 on any failure.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fail = (msg) => { console.error(`boot-smoke: FAIL ${msg}`); process.exit(1); };

const rootBin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi");
if (fs.existsSync(rootBin)) fail(`stale ${path.relative(root, rootBin)} exists — a project-aware launcher (Volta) will run it instead of the host pi. Run node scripts/setup-dev-host.mjs.`);

const hostBinDir = path.join(root, "test", "host", "node_modules", ".bin");
const hostBin = path.join(hostBinDir, process.platform === "win32" ? "pi.cmd" : "pi");
if (!fs.existsSync(hostBin)) fail(`pinned pi not installed at ${hostBin} — run bun install (prepare installs test/host).`);

const distPkgPath = path.join(root, "dist", "package.json");
if (!fs.existsSync(distPkgPath)) fail("dist/package.json missing — run bun run build first (CI builds before smoking).");
const distPkg = JSON.parse(fs.readFileSync(distPkgPath, "utf8"));
if (distPkg?.pi?.extensions?.[0] !== "./index.js") fail(`dist/package.json pi.extensions=${JSON.stringify(distPkg?.pi?.extensions)} — expected ["./index.js"]`);
if (!fs.existsSync(path.join(root, "dist", "index.js"))) fail("dist/index.js missing — run bun run build first.");

const agentDir = mkdtempSync(path.join(tmpdir(), "lhl-boot-smoke-"));
const child = spawn(hostBin, ["--mode", "rpc"], {
  cwd: root,
  env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});
let out = ""; let err = "";
child.stdout.on("data", (d) => { out += d; });
child.stderr.on("data", (d) => { err += d; });
const timer = setTimeout(() => { child.kill("SIGKILL"); fail(`timed out after 30s\nSTDOUT:${out.slice(-2000)}\nSTDERR:${err.slice(-2000)}`); }, 30_000);
child.on("error", (e) => fail(`spawn failed: ${e.message}`));
child.stdin.write(`${JSON.stringify({ id: "boot-smoke-1", type: "get_commands" })}\n`);

const poll = setInterval(() => {
  for (const line of out.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.command === "get_commands" || msg.id === "boot-smoke-1") {
      clearInterval(poll); clearTimeout(timer); child.kill("SIGTERM");
      const combined = `${out}\n${err}`;
      if (/Failed to load extension[^\n]*(lifecycle|pi-lifecycle)/i.test(combined)) fail(`extension load error for this package:\n${combined.slice(-3000)}`);
      if (msg.success !== true) fail(`get_commands not successful: ${line.slice(0, 500)}`);
      console.log("boot-smoke: OK — pinned pi booted in-repo, get_commands succeeded, no root .bin/pi, dist fresh.");
      process.exit(0);
    }
  }
}, 100);
child.on("exit", (code) => { if (code && code !== 0) { clearInterval(poll); clearTimeout(timer); fail(`pi exited ${code}\n${err.slice(-2000)}`); } });
