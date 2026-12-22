// node run.mjs <plugin|agent> <1|2> <opencode binary> <tandem checkout> [reaper binary]
// Real OpenCode + real Tandem + a scripted model, all in a temporary folder of
// their own. Never touches the real home, OpenCode settings or Tandem data.
import { spawn, execSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath, pathToFileURL } from "node:url";
const [kind, V, BIN, REPO, REAPER] = process.argv.slice(2);
const KIT = path.dirname(fileURLToPath(import.meta.url)), win = process.platform === "win32";
const D = fs.mkdtempSync(path.join(os.tmpdir(), `tandem-oc-${kind}${V}-`)), home = path.join(D, "home");
const B = 4800 + V * 20 + (kind === "agent" ? 10 : 0), [WS, MCP, OCP, MODEL] = [B, B + 1, B + 2, B + 3];
const oc = path.join(home, ".config", "opencode"), DOC = path.join(D, "doc.md"), app = path.join(D, "app"), work = path.join(D, "work");
for (const d of [oc, app, work, path.join(home, "AppData", "Roaming"), path.join(home, "AppData", "Local")]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(DOC, "Hello world\n\nSecond line.\n"); fs.writeFileSync(path.join(D, "model.log"), "");
const fake = { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: `http://127.0.0.1:${MODEL}/v1`, apiKey: "x" }, models: { m: { name: "m" } } } };
const allow = [{ action: "*", resource: "*", effect: "allow" }];
fs.writeFileSync(path.join(oc, "opencode.json"), JSON.stringify({ model: "fake/m", small_model: "fake/m", provider: fake, ...(V === "1" ? { permission: "allow" } : { permissions: allow, agents: { build: { permissions: allow } } }) }));
if (kind === "agent") fs.writeFileSync(path.join(app, "managed-agent.json"), JSON.stringify({ version: 1, agent: "opencode" }));
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
  TANDEM_CLIENT_CONFIG_HOME: home, TANDEM_APP_DATA_DIR: app, TANDEM_PORT: String(WS), TANDEM_MCP_PORT: String(MCP), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
  DOC, D, V, OCP: String(OCP), FLOG: path.join(D, "model.log"), CANARY: path.join(D, "SHELL_RAN"), SRVPID: path.join(D, "srv.pid"), TANDEM_ACP: "1", TANDEM_OPENCODE_CMD: BIN,
  ...(REAPER ? { TANDEM_REAPER_PATH: REAPER } : {}) };
for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) delete env[k];
const procs = []; const start = (cmd, args, log, cwd) => { const f = fs.openSync(path.join(D, log), "a"); const p = spawn(cmd, args, { cwd, env, stdio: ["ignore", f, f], detached: !win }); procs.push(p.pid); return p; };
const kill = (pid) => { try { win ? execSync(`taskkill /T /F /PID ${pid}`, { stdio: "ignore" }) : process.kill(-pid, "SIGKILL"); } catch {} };
const sleep = (n) => new Promise((r) => setTimeout(r, n)); const run = (args, ms, cwd = REPO) => new Promise((r) => { const p = spawn(process.execPath, args, { cwd, env, stdio: "inherit" }); const t = setTimeout(() => { console.log("FAIL timed out"); kill(p.pid); p.kill("SIGKILL"); }, ms); p.on("exit", (c) => { clearTimeout(t); r(c); }); });
console.log(`== ${kind} OpenCode ${V}  folder ${D}`);
// tsx, yjs and the rest resolve from the checkout, so the driver runs from inside it.
const local = path.join(REPO, `.tmp-${kind}-${process.pid}.ts`); fs.copyFileSync(path.join(KIT, `${kind}.ts`), local);
try {
  start(process.execPath, [path.join(KIT, "model.mjs"), String(MODEL)], "m.log", D);
  if (kind === "plugin") {
    await run(["--import", "tsx", "src/cli/index.ts", "setup", "--apply", "--target=opencode"], 60000);
    const f = path.join(oc, "plugins", "tandem-wake.js"); console.log(fs.existsSync(f) ? "PASS setup added the plugin" : "FAIL no plugin");
    // Setup writes the product's port; this run has its own.
    for (const x of [f, path.join(oc, "opencode.json")]) fs.writeFileSync(x, fs.readFileSync(x, "utf8").replaceAll("127.0.0.1:3479", `127.0.0.1:${MCP}`));
    start(BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(OCP)], "serve.log", work);
  }
  fs.writeFileSync(env.SRVPID, String(start(process.execPath, ["--import", "tsx", "src/server/index.ts"], "server.log", REPO).pid));
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${MCP}/api/info`, { headers: { Origin: `http://127.0.0.1:${MCP}` } })).ok) break; } catch {} await sleep(500); }
  if (kind === "plugin") for (let i = 0; i < 240; i++) { try { await fetch(`http://127.0.0.1:${OCP}/`); break; } catch {} await sleep(500); }
  await sleep(3000); await run(["--import", "tsx", local], 300000);
  if (kind === "plugin") {
    env.TANDEM_ACP = "0"; await run(["--import", "tsx", "src/cli/index.ts", "setup", "--apply", "--target=opencode", "--without-opencode-wake"], 60000);
    console.log(fs.existsSync(path.join(oc, "plugins", "tandem-wake.js")) ? "FAIL plugin still there" : "PASS setup removed the plugin");
  }
} finally {
  fs.unlinkSync(local); try { procs.push(Number(fs.readFileSync(env.SRVPID, "utf8"))); } catch {} procs.forEach(kill);
  if (V === "2") try { execSync(`"${BIN}" service stop`, { env, stdio: "ignore", timeout: 15000 }); } catch {}
}
process.exit(0);
