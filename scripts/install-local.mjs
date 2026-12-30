#!/usr/bin/env node
/**
 * Build and install/refresh local Antigravity, Codex, and OpenCode plugins on macOS and Windows.
 * Zero third-party dependencies (Node.js >= 20).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MARKETPLACE_NAME, PLUGIN_NAME, build } from "../build.mjs";
import { findAgy, findCodex, findOpencode } from "../clients.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGY_PLUGIN_DIR = path.join(ROOT, "plugins", "antigravity");
const OPENCODE_PLUGIN_DIR = path.join(ROOT, "plugins", "opencode");
const CODEX_SELECTOR = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
const ALL_TARGETS = ["antigravity", "codex", "opencode"];
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const MACOS_DEFAULT_GUI_DIRS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);

function quoteCmdArg(arg) {
  const s = String(arg);
  if (!s || /[\s"&<>|^()]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function runCli(exe, args, { cwd = ROOT, timeoutMs = 45_000 } = {}) {
  let res;
  if (IS_WIN && /\.(cmd|bat)$/i.test(exe)) {
    const cmdLine = [exe, ...args].map(quoteCmdArg).join(" ");
    res = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${cmdLine}"`], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: timeoutMs,
    });
  } else {
    res = spawnSync(exe, args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutMs,
    });
  }

  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? -1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? res.error.message : "",
  };
}

function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return IS_WIN ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function summarizeFailure(res) {
  const detail = res.error || res.stderr || res.stdout || `exit code ${res.status}`;
  return detail.replace(/\s+/g, " ").trim().slice(0, 220);
}

function parseCodexMarketplaceRoot(listRes) {
  if (!listRes.ok || !listRes.stdout) return null;
  for (const rawLine of listRes.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^MARKETPLACE\s+ROOT$/i.test(line)) continue;
    const m = line.match(/^(\S+)\s+(.+)$/);
    if (m && m[1] === MARKETPLACE_NAME) {
      return m[2].trim();
    }
  }
  return null;
}

function installAntigravity({ exe, runCliFn, dryRun }) {
  const commands = [];
  const exec = (args) => {
    commands.push([exe, ...args]);
    if (dryRun) return { ok: true, status: 0, stdout: "", stderr: "", error: "" };
    return runCliFn(exe, args);
  };

  // Idempotent refresh: uninstall if already present (ignore not-found), then install.
  // Antigravity retains user enabled/disabled preference across reinstall.
  const uninst = exec(["plugin", "uninstall", PLUGIN_NAME]);
  const inst = exec(["plugin", "install", AGY_PLUGIN_DIR]);
  if (!inst.ok) {
    return {
      status: "failed",
      path: exe,
      commands,
      error: `agy plugin install 失败: ${summarizeFailure(inst)}`,
    };
  }

  return {
    status: uninst.ok && !dryRun ? "refreshed" : "installed",
    path: exe,
    commands,
  };
}

function installCodex({ exe, runCliFn, dryRun }) {
  const commands = [];
  const exec = (args) => {
    commands.push([exe, ...args]);
    if (dryRun) return { ok: true, status: 0, stdout: "", stderr: "", error: "" };
    return runCliFn(exe, args);
  };

  const existingRoot = dryRun ? null
    : parseCodexMarketplaceRoot(runCliFn(exe, ["plugin", "marketplace", "list"]));
  if (existingRoot && !samePath(existingRoot, ROOT)) {
    return { status: "failed", path: exe, commands,
      error: "已有同名市场指向其他来源，已保留。请先在 Codex 中确认市场来源。" };
  }
  const rmOld = existingRoot && exec(["plugin", "remove", CODEX_SELECTOR]);

  if (!existingRoot) {
    const addMp = exec(["plugin", "marketplace", "add", ROOT]);
    if (!addMp.ok && !/already\s+(?:configured|exists)/i.test(`${addMp.stderr} ${addMp.stdout}`)) {
      return {
        status: "failed",
        path: exe,
        commands,
        error: `codex plugin marketplace add 失败: ${summarizeFailure(addMp)}`,
      };
    }
  }

  const addPlugin = exec(["plugin", "add", CODEX_SELECTOR]);
  if (!addPlugin.ok) {
    return {
      status: "failed",
      path: exe,
      commands,
      error: `codex plugin add 失败: ${summarizeFailure(addPlugin)}`,
    };
  }

  return {
    status: rmOld?.ok && !dryRun ? "refreshed" : "installed",
    path: exe,
    commands,
  };
}

function installOpencode({ exe, dryRun, homeDir = os.homedir() }) {
  const cfgDir = path.join(homeDir, ".config", "opencode");
  const pluginsDir = path.join(cfgDir, "plugins");
  const skillsDir = path.join(cfgDir, "skills");
  const entryDest = path.join(pluginsDir, `${PLUGIN_NAME}.js`);
  const legacyMjs = path.join(pluginsDir, `${PLUGIN_NAME}.mjs`);
  const libDest = path.join(pluginsDir, PLUGIN_NAME);
  const titleSkillDest = path.join(skillsDir, "session-title");
  const settingsSkillDest = path.join(skillsDir, "session-settings");
  const existed = fs.existsSync(entryDest) || fs.existsSync(libDest);

  try {
    // Preflight every destination before writing (including in dryRun). Only replace our own unmodified files.
    const marker = path.join(libDest, ".installed.json");
    const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    function checkPath(file) {
      for (let cur = file; cur !== homeDir && cur !== path.dirname(cur); cur = path.dirname(cur)) {
        if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error(`拒绝写入链接 ${cur}`);
        }
      }
    }
    checkPath(marker);
    if (fs.existsSync(marker) && fs.statSync(marker).nlink !== 1) throw new Error("安装记录存在多个硬链接");
    if (fs.existsSync(legacyMjs)) throw new Error("检测到旧版 .mjs 入口，请先备份并移出插件目录");
    const previous = fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, "utf8")) : {};
    const next = {};
    const copies = [];
    function plan(src, dest) {
      checkPath(dest);
      const key = path.relative(cfgDir, dest);
      if (fs.statSync(src).isDirectory()) {
        if (fs.existsSync(dest) && !Object.keys(previous).some(k => k.startsWith(key + path.sep))) {
          throw new Error(`已有同名目录，已保留 ${dest}`);
        }
        for (const item of fs.readdirSync(src)) plan(path.join(src, item), path.join(dest, item));
        return;
      }
      if (fs.existsSync(dest) && (fs.statSync(dest).nlink !== 1 || previous[key] !== digest(dest))) {
        throw new Error(`已有同名文件或本地修改，已保留 ${dest}`);
      }
      next[key] = digest(src);
      copies.push([src, dest]);
    }
    plan(path.join(OPENCODE_PLUGIN_DIR, PLUGIN_NAME), libDest);
    plan(path.join(OPENCODE_PLUGIN_DIR, "skills/session-title"), titleSkillDest);
    plan(path.join(OPENCODE_PLUGIN_DIR, "skills/session-settings"), settingsSkillDest);
    plan(path.join(OPENCODE_PLUGIN_DIR, PLUGIN_NAME + ".js"), entryDest);
    if (!dryRun) {
      for (const [src, dest] of copies) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
      }
      fs.writeFileSync(marker, JSON.stringify(next));
    }
  } catch (err) {
    return {
      status: "failed",
      path: exe,
      error: `OpenCode 插件复制失败: ${err?.message || err}`,
    };
  }

  return {
    status: existed && !dryRun ? "refreshed" : "installed",
    path: exe,
    dest: entryDest,
  };
}

export function installLocal({
  buildFn = build,
  findAgyFn = findAgy,
  findCodexFn = findCodex,
  findOpencodeFn = findOpencode,
  runCliFn = runCli,
  homeDir = os.homedir(),
  dryRun = false,
  targets = ALL_TARGETS,
} = {}) {
  if (!dryRun) {
    buildFn();
  }

  const results = {};

  if (targets.includes("antigravity")) {
    let exe;
    try {
      exe = findAgyFn();
    } catch (err) {
      results.antigravity = { status: "skipped", reason: err.message };
    }
    if (exe) {
      results.antigravity = installAntigravity({ exe, runCliFn, dryRun });
    }
  }

  if (targets.includes("codex")) {
    let exe;
    try {
      exe = findCodexFn();
    } catch (err) {
      results.codex = { status: "skipped", reason: err.message };
    }
    if (exe) {
      results.codex = installCodex({ exe, runCliFn, dryRun });
    }
  }

  if (targets.includes("opencode")) {
    let exe;
    try {
      exe = findOpencodeFn();
    } catch (err) {
      results.opencode = { status: "skipped", reason: err.message };
    }
    if (exe) {
      results.opencode = installOpencode({ exe, dryRun, homeDir });
    }
  }

  const values = Object.values(results);
  const failed = values.filter((r) => r.status === "failed");
  const succeeded = values.filter((r) => r.status === "installed" || r.status === "refreshed");
  const ok = failed.length === 0 && succeeded.length > 0;

  return { ok, dryRun, results };
}

function parseArgs(argv) {
  let dryRun = false;
  let targets = [...ALL_TARGETS];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--only" && argv[i + 1]) {
      const val = argv[++i].toLowerCase();
      if (!ALL_TARGETS.includes(val)) {
        throw new Error(`不支持的 --only 目标: ${val}（可选 antigravity、codex 或 opencode）`);
      }
      targets = [val];
    } else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node scripts/install-local.mjs [--only antigravity|codex|opencode] [--dry-run]"
      );
      process.exit(0);
    }
  }
  return { dryRun, targets };
}

function main() {
  const { dryRun, targets } = parseArgs(process.argv.slice(2));
  const summary = installLocal({ dryRun, targets });

  for (const [app, res] of Object.entries(summary.results)) {
    if (res.status === "installed" || res.status === "refreshed") {
      console.log(`[ok] ${app}: ${res.status}${dryRun ? " (dry-run)" : ""} via ${res.path}`);
    } else if (res.status === "skipped") {
      console.log(`[skip] ${app}: ${res.reason}`);
    } else {
      console.error(`[fail] ${app}: ${res.error}`);
    }
  }

  if (IS_MAC && !MACOS_DEFAULT_GUI_DIRS.has(path.dirname(process.execPath))) {
    console.log(
      `[note] macOS GUI 启动客户端时若默认 PATH 不含 ${path.dirname(process.execPath)}，请确保客户端可发现 node。`
    );
  }

  if (!summary.ok) {
    const anyFailed = Object.values(summary.results).some((r) => r.status === "failed");
    if (!anyFailed) {
      console.error("[error] 未检测到可用的 agy、codex 或 opencode CLI，未安装任何插件。");
    }
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main();
}
