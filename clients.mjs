/**
 * Cross-platform (macOS & Windows) adapters for the supported hosts.
 * Zero third-party dependencies. Discovery runs only on explicit request.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { MODEL_RE, VERSION, clean, codexHome, dataDir, isSensitive } from "./core.mjs";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const LABEL_RE = /^[\w .():/＋+\-]{1,120}$/;

function isFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

const STALE_TEMP_DIR_RE = /^namer-(?:agy|codex)?-[A-Za-z0-9_-]{6,}$/;

function recordTempCleanupWarning(err) {
  try {
    const warnFile = path.join(dataDir(), "cleanup-warning.json");
    let prevCount = 0;
    if (fs.existsSync(warnFile)) {
      try {
        prevCount = Number(JSON.parse(fs.readFileSync(warnFile, "utf8"))?.count || 0);
      } catch {
        prevCount = 0;
      }
    }
    fs.mkdirSync(path.dirname(warnFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      warnFile,
      JSON.stringify({
        code: String(err?.code || "CLEANUP_ERR").slice(0, 24),
        count: prevCount + 1,
        time: Math.floor(Date.now() / 1000),
      }),
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // never fail caller on warning telemetry
  }
}

function sweepStalePluginTempDirs(excludeDir) {
  try {
    const root = os.tmpdir();
    const cutoff = Date.now() - 60 * 60 * 1000;
    const excluded = excludeDir ? path.resolve(excludeDir) : "";
    let swept = 0;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (swept >= 5) break;
      if (!entry.isDirectory() || !STALE_TEMP_DIR_RE.test(entry.name)) continue;
      const full = path.join(root, entry.name);
      if (excluded && path.resolve(full) === excluded) continue;
      try {
        const st = fs.lstatSync(full);
        if (!st.isDirectory() || st.isSymbolicLink() || st.mtimeMs > cutoff) continue;
        fs.rmSync(full, { recursive: true, force: true, maxRetries: 2, retryDelay: 40 });
        swept++;
      } catch {
        // leave busy dirs for later
      }
    }
  } catch {
    // best-effort sweep
  }
}

export function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch (err) {
    // Windows antivirus or exiting child processes can briefly lock temp dirs;
    // never discard a completed model result or discovery list on cleanup EPERM.
    recordTempCleanupWarning(err);
    sweepStalePluginTempDirs(dir);
  }
}

export function which(name) {
  const pathEnv = process.env.PATH || "";
  const rawExts = IS_WIN
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
    : [""];
  const hasExt = IS_WIN && rawExts.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase()));
  const exts = hasExt ? [""] : rawExts;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function findCodex() {
  if (IS_WIN && process.env.LOCALAPPDATA) {
    const base = path.join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
    try {
      const entries = fs
        .readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => ({
          exe: path.join(base, d.name, "codex.exe"),
          mtime: fs.statSync(path.join(base, d.name)).mtimeMs,
        }))
        .filter((x) => isFile(x.exe))
        .sort((a, b) => b.mtime - a.mtime);
      if (entries.length) return entries[0].exe;
    } catch {
      // ignore missing dir
    }
  }
  const fromPath = which("codex");
  if (fromPath) return fromPath;

  const extra = IS_MAC
    ? [
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        path.join(os.homedir(), ".local/bin/codex"),
      ]
    : [path.join(os.homedir(), ".local/bin/codex")];
  for (const p of extra) {
    if (isFile(p)) return p;
  }
  throw new Error("未找到 Codex CLI，请先安装或将其加入 PATH。");
}

export function findAgy() {
  const fromPath = which("agy");
  if (fromPath) return fromPath;

  const extra = IS_WIN
    ? [
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe"),
        path.join(os.homedir(), ".local", "bin", "agy.exe"),
      ]
    : IS_MAC
      ? [
          path.join(os.homedir(), ".local/bin/agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "/Applications/Antigravity.app/Contents/MacOS/agy",
        ]
      : [path.join(os.homedir(), ".local/bin/agy"), "/usr/local/bin/agy"];

  for (const p of extra) {
    if (isFile(p)) return p;
  }
  throw new Error("未找到 agy，请先安装 Antigravity CLI 或将其加入 PATH。");
}

export function findOpencode() {
  const fromPath = which("opencode");
  if (fromPath) return fromPath;

  const extra = IS_WIN
    ? [
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "opencode", "opencode.exe"),
        path.join(os.homedir(), ".opencode", "bin", "opencode.exe"),
        path.join(os.homedir(), ".local", "bin", "opencode.exe"),
      ]
    : IS_MAC
      ? [
          "/opt/homebrew/bin/opencode",
          "/usr/local/bin/opencode",
          path.join(os.homedir(), ".opencode/bin/opencode"),
          path.join(os.homedir(), ".local/bin/opencode"),
        ]
      : [
          path.join(os.homedir(), ".opencode/bin/opencode"),
          path.join(os.homedir(), ".local/bin/opencode"),
          "/usr/local/bin/opencode",
        ];

  for (const p of extra) {
    if (isFile(p)) return p;
  }
  throw new Error("未找到 opencode，请先安装 OpenCode CLI 或将其加入 PATH。");
}

function runCommand(cmd, args, { stdin = "", cwd, timeoutMs = 45_000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      reject(new Error(`命令超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`客户端命令失败（退出码 ${code}），请检查登录状态与模型权限。`));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });

    child.stdin.on("error", () => {});
    if (stdin) child.stdin.write(stdin, "utf8");
    child.stdin.end();
  });
}

/**
 * Minimal TOML parser tailored to ~/.codex/config.toml provider extraction.
 * Parses top-level `model_provider` and `[model_providers.<k>]` / `.http_headers` / `.env_http_headers`.
 */
export function parseCodexProviderToml(text) {
  let provider = "openai";
  let section = "";
  const providers = {};

  function parseScalar(raw) {
    const s = raw.trim();
    if (s === "true") return true;
    if (s === "false") return false;
    if (/^-?\d+$/.test(s)) return Number(s);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      if (s.startsWith('"')) {
        try {
          return JSON.parse(s);
        } catch {
          return s.slice(1, -1);
        }
      }
      return s.slice(1, -1);
    }
    return s;
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_."-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].replace(/^["']|["']$/g, "");
    // Strip trailing unquoted comment
    let valPart = kv[2].trim();
    if (!valPart.startsWith('"') && !valPart.startsWith("'")) {
      valPart = valPart.replace(/\s+#.*$/, "").trim();
    }
    const val = parseScalar(valPart);

    if (!section && key === "model_provider" && typeof val === "string") {
      provider = val;
      continue;
    }
    const pm = section.match(/^model_providers\.([A-Za-z0-9_-]+)(?:\.(http_headers|env_http_headers))?$/);
    if (!pm) continue;
    const [, name, sub] = pm;
    providers[name] ||= { fields: {}, http_headers: {}, env_http_headers: {} };
    if (sub) {
      providers[name][sub][key] = String(val);
    } else {
      providers[name].fields[key] = val;
    }
  }

  return { provider, config: providers[provider] || null };
}

/**
 * Open a scoped JSON-RPC session against `codex app-server`.
 */
export async function withCodexRpc(fn, { timeoutMs = 45_000, codexBin } = {}) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const exe = codexBin || findCodex();

  const proc = spawn(exe, ["app-server"], {
    cwd: dir,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });

  const rl = readline.createInterface({ input: proc.stdout });
  let nextId = 1;
  const pending = new Map();
  let closed = false;

  const failAll = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };

  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // tolerate non-JSON noise on stdout
    }
    if (msg && msg.id != null && !("method" in msg) && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || "Codex RPC error"));
      else resolve(msg.result);
    }
  });

  proc.on("error", (err) => failAll(err));
  proc.on("close", () => {
    closed = true;
    failAll(new Error("Codex app-server 已关闭"));
  });

  const timer = setTimeout(() => {
    proc.kill("SIGKILL");
    failAll(new Error("Codex app-server 响应超时"));
  }, timeoutMs);

  const rpc = (method, params = {}, notify = false) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error("Codex app-server 已关闭"));
      const msg = { method, params };
      if (!notify) {
        msg.id = nextId++;
        pending.set(msg.id, { resolve, reject });
      }
      proc.stdin.write(JSON.stringify(msg) + "\n");
      if (notify) resolve();
    });

  try {
    await rpc("initialize", {
      clientInfo: { name: "agent_session_namer", version: VERSION },
      capabilities: { experimentalApi: true },
    });
    await rpc("initialized", {}, true);
    return await fn(rpc);
  } finally {
    clearTimeout(timer);
    rl.close();
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    if (!closed) {
      await new Promise((r) => {
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          r();
        }, 1500);
        proc.once("close", () => {
          clearTimeout(killTimer);
          r();
        });
      });
    }
  }
}

function tomlValue(val) {
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  return JSON.stringify(String(val));
}

export function needsTempCodexHome(parsed) {
  return Boolean(
    parsed &&
      parsed.provider !== "openai" &&
      parsed.config &&
      (Object.keys(parsed.config.http_headers || {}).length > 0 ||
        Object.keys(parsed.config.env_http_headers || {}).length > 0 ||
        Boolean(parsed.config.fields?.experimental_bearer_token))
  );
}

export function buildAgyPrintArgs(c, instructions, payload) {
  return [
    "--model",
    c.model,
    "--mode",
    "plan",
    "--sandbox",
    "--disable-slash-commands",
    "--print-timeout",
    "40s",
    `--print=${instructions}\n${payload}`,
  ];
}

export async function runCodexExec(c, instructions, payload) {
  const exe = findCodex();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "namer-codex-"));
  try {
    const instFile = path.join(tmp, "instructions.txt");
    fs.writeFileSync(instFile, instructions, { encoding: "utf8", mode: 0o600 });

    const cfgFile = path.join(codexHome(), "config.toml");
    const parsed = isFile(cfgFile)
      ? parseCodexProviderToml(fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, ""))
      : { provider: "openai", config: null };

    const env = { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" };
    const args = [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "--disable",
      "hooks",
      "-s",
      "read-only",
      "-m",
      c.model,
    ];

    if (needsTempCodexHome(parsed)) {
      if (!/^[\w-]+$/.test(parsed.provider)) throw new Error("无效的 Codex provider");
      // Keep provider secrets (http_headers / experimental_bearer_token) in a 0600 temp CODEX_HOME
      // instead of exposing them via CLI -c flags.
      const homeTmp = path.join(tmp, "codex-home");
      fs.mkdirSync(homeTmp, { mode: 0o700 });
      const lines = [
        `model_provider = ${tomlValue(parsed.provider)}`,
        `project_doc_max_bytes = 0`,
        `model_reasoning_effort = ${tomlValue(c.effort)}`,
        `model_instructions_file = ${tomlValue(instFile.replace(/\\/g, "/"))}`,
        "",
        `[model_providers.${parsed.provider}]`,
      ];
      for (const key of [
        "name",
        "base_url",
        "wire_api",
        "requires_openai_auth",
        "supports_websockets",
        "env_key",
        "experimental_bearer_token",
      ]) {
        if (key in parsed.config.fields) {
          lines.push(`${key} = ${tomlValue(parsed.config.fields[key])}`);
        }
      }
      if (Object.keys(parsed.config.http_headers).length) {
        lines.push("", `[model_providers.${parsed.provider}.http_headers]`);
        for (const [hk, hv] of Object.entries(parsed.config.http_headers)) {
          lines.push(`${JSON.stringify(hk)} = ${tomlValue(hv)}`);
        }
      }
      if (Object.keys(parsed.config.env_http_headers).length) {
        lines.push("", `[model_providers.${parsed.provider}.env_http_headers]`);
        for (const [hk, hv] of Object.entries(parsed.config.env_http_headers)) {
          lines.push(`${JSON.stringify(hk)} = ${tomlValue(hv)}`);
        }
      }
      fs.writeFileSync(path.join(homeTmp, "config.toml"), lines.join("\n") + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      const authSrc = path.join(codexHome(), "auth.json");
      if (isFile(authSrc)) {
        try {
          fs.symlinkSync(authSrc, path.join(homeTmp, "auth.json"));
        } catch {
          fs.copyFileSync(authSrc, path.join(homeTmp, "auth.json"));
        }
      }
      env.CODEX_HOME = homeTmp;
    } else {
      args.push("--ignore-user-config");
      const opts = {
        project_doc_max_bytes: 0,
        model_reasoning_effort: c.effort,
        model_instructions_file: instFile.replace(/\\/g, "/"),
      };
      if (parsed.provider !== "openai" && parsed.config) {
        if (!/^[\w-]+$/.test(parsed.provider)) throw new Error("无效的 Codex provider");
        opts.model_provider = parsed.provider;
        for (const key of [
          "name",
          "base_url",
          "wire_api",
          "requires_openai_auth",
          "supports_websockets",
          "env_key",
        ]) {
          if (key in parsed.config.fields) {
            opts[`model_providers.${parsed.provider}.${key}`] = parsed.config.fields[key];
          }
        }
      }
      for (const [k, v] of Object.entries(opts)) {
        args.push("-c", `${k}=${JSON.stringify(v)}`);
      }
    }

    args.push("-");
    const { stdout } = await runCommand(exe, args, {
      stdin: payload,
      cwd: tmp,
      timeoutMs: 50_000,
      env,
    });
    return stdout;
  } finally {
    removeTempDir(tmp);
  }
}

export async function runAgyPrint(c, instructions, payload) {
  const exe = findAgy();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "namer-agy-"));
  try {
    const { stdout } = await runCommand(exe, buildAgyPrintArgs(c, instructions, payload), {
      cwd: tmp,
      timeoutMs: 48_000,
      env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" },
    });
    return stdout;
  } finally {
    removeTempDir(tmp);
  }
}

export function parseOpencodeNdjson(output) {
  const texts = [];
  let sawJson = false;
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      sawJson = true;
      if (msg?.type === "text" && typeof msg.part?.text === "string") {
        texts.push(msg.part.text);
      }
    } catch {
      // ignore non-JSON lines when NDJSON is present
    }
  }
  if (sawJson) return texts.join("").trim();
  return String(output || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(">"))
    .join("\n")
    .trim();
}

async function isOpenCodeV1(exe) {
  const { stdout } = await runCommand(exe, ["--version"], {
    timeoutMs: 5000, env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" },
  });
  return /^v?1\./.test(stdout);
}

export async function runOpencodeRun(c, instructions, payload) {
  const exe = findOpencode();
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { stdout } = await runCommand(
    exe,
    ["run", ...(await isOpenCodeV1(exe) ? [] : ["--archived"]), "--format", "json", "--model", c.model, `${instructions}\n${payload}`],
    {
      cwd: dir,
      timeoutMs: 48_000,
      env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" },
    }
  );
  return parseOpencodeNdjson(stdout);
}

const suggestionApps = ["workbuddy", "minimax", "zcode"];

function filesBelow(dir, depth, suffix) {
  if (!depth) return isFile(path.join(dir, suffix)) ? [path.join(dir, suffix)] : [];
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .flatMap(d => filesBelow(path.join(dir, d.name), depth - 1, suffix));
}

function newest(files) {
  return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function programs() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData/Local"), "Programs");
}

function clientCommand(app) {
  let script;
  if (app === "workbuddy") {
    script = newest(filesBelow(path.join(programs(), "WorkBuddyAI/versions"), 1,
      "resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs"));
  } else if (app === "minimax") {
    const base = path.join(os.homedir(), ".minimax-code");
    const current = path.join(base, "current");
    const version = isFile(current) && fs.readFileSync(current, "utf8").trim();
    if (version && /^[a-z0-9][\w.-]*$/i.test(version)) {
      script = path.join(base, "releases", version, "node_modules/@minimax-ai/code/cli.js");
    }
  } else if (app === "zcode") {
    script = path.join(programs(), "ZCode/resources/glm/zcode.cjs");
  }
  if (isFile(script)) return [process.execPath, script];
  const bin = which({ workbuddy: "codebuddy", minimax: "mcode", zcode: "zcode" }[app]);
  if (!bin || /\.(cmd|bat)$/i.test(bin)) throw new Error(`未找到可直接运行的 ${app} CLI`);
  return [bin];
}

function readObject(file) {
  return isFile(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : {};
}

function zPaths() {
  const home = path.join(os.homedir(), ".zcode/v2");
  const builtin = newest(filesBelow(path.join(home, "runtime/provider"), 3, "zcode-builtin.json"))
    || path.join(programs(), "ZCode/resources/config/provider/zcode-builtin.json");
  return { home, builtin, personal: path.join(home, "provider_config.json") };
}

function zCatalog(rows) {
  const { home, builtin, personal } = zPaths();
  const cfg = readObject(path.join(home, "setting.json"));
  const family = cfg.providerFamilyDomain;
  const kind = cfg.providerFamilyConnectionSelections?.[family]?.kind;
  for (const file of [builtin, personal]) {
    const config = readObject(file).config;
    const rules = config?.modelConfigRules;
    for (const provider of config?.providerConfigRules?.providerRules || []) {
      const id = provider.providerId;
      if (!id || provider.config?.enabled === false) continue;
      if (file === builtin && family && kind && id !== `account:${family}-${kind}`) continue;
      const ids = new Set(provider.config?.builtinModelIds || []);
      for (const key of ["builtinProviderModelRules", "providerModelRules", "manualProviderModelRules"]) {
        for (const r of rules?.[key] || []) {
          if (r.providerId !== id || !r.modelId) continue;
          if (r.config?.enabled === false) ids.delete(r.modelId);
          else ids.add(r.modelId);
        }
      }
      for (const model of ids) addModelRow(rows, id + "/" + model, model);
    }
  }
}

function desktopCatalog(rows, official) {
  const file = path.join(os.homedir(), ".minimax/config.yaml");
  if (!isFile(file)) return;
  let active, provider, models;
  for (const line of fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^\S/.test(line)) {
      active = line.trim() === "provider:";
      provider = models = null;
    }
    if (!active) continue;
    if (/^  \S/.test(line)) {
      provider = /^  ([\w.-]+):\s*$/.exec(line)?.[1];
      models = false;
    }
    if (/^    \S/.test(line)) models = line.trim() === "models:";
    const id = /^      ['"]?([\w./:-]+?)['"]?:\s*$/.exec(line)?.[1];
    if (provider && models && id) {
      addModelRow(rows, (provider === "minimax" && official || provider) + "/" + id, id);
    }
  }
}

async function runSuggestionCli(app, args, stdin = "", timeoutMs = 15000) {
  const [bin, ...base] = clientCommand(app);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "namer-"));
  try {
    const env = { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" };
    return (await runCommand(bin, [...base, ...args], { stdin, cwd, env, timeoutMs })).stdout;
  } finally {
    removeTempDir(cwd);
  }
}

async function suggestionCatalog(app, rows) {
  if (app === "zcode") {
    zCatalog(rows);
    return "ZCode · 本地套餐与模型目录";
  }
  if (app === "workbuddy") {
    const help = await runSuggestionCli(app, ["--help"]);
    const list = /--model <model>[^\n]*?supported:\s*\(([^)]*)\)/i.exec(help)?.[1];
    for (const id of list?.split(",") || []) addModelRow(rows, id.trim());
    return "WorkBuddy · 内置 CLI";
  }
  let official;
  try {
    const raw = await runSuggestionCli(app, ["provider", "list", "--json"]);
    for (const p of JSON.parse(raw).providers || []) {
      if (p.enabled === false || !p.providerId) continue;
      if (p.active && ["minimax_oauth", "minimax_api"].includes(p.providerId)) official = p.providerId;
      for (const m of p.models || []) {
        const id = typeof m === "string" ? m : m.modelId || m.id;
        if (id) addModelRow(rows, p.providerId + "/" + id, id);
      }
    }
  } catch (err) {
    desktopCatalog(rows);
    if (!rows.size) throw err;
    return "MiniMax · 仅桌面目录，独立调用需 CLI 支持";
  }
  desktopCatalog(rows, official);
  return "MiniMax · CLI 提供商与桌面配置";
}

async function zGenerate(model, prompt) {
  const split = model.indexOf("/");
  if (split <= 0 || split === model.length - 1) throw new Error("请选择 ZCode 提供商/模型");
  const providerId = model.slice(0, split), modelId = model.slice(split + 1);
  const [bin, ...args] = clientCommand("zcode");
  const { builtin, personal } = zPaths();
  const env = { ...process.env, ASN_GENERATING: "1" };
  if (isFile(builtin) && isFile(personal)) {
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "namer-"));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(bin, [...args, "app-server"], { cwd, env, windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"] });
      const fail = () => reject(new Error("ZCode 未返回所选模型的标题，请检查 CLI 与模型权限。"));
      let answer;
      const timer = setTimeout(() => child.kill(), 48000);
      child.on("error", fail);
      child.stdin.on("error", () => child.kill());
      child.on("close", () => {
        clearTimeout(timer);
        if (answer) resolve(answer);
        else fail();
      });
      readline.createInterface({ input: child.stdout }).on("line", line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.id !== 1) return;
        const { selection, text } = msg.result || {};
        if (selection?.modelId === modelId && selection.providerId === providerId && typeof text === "string") {
          answer = text.trim();
        }
        child.stdin.end();
        child.kill();
      });
      child.stdin.write(JSON.stringify({ id: 1, method: "workspace/generateText", params: {
        workspace: { workspacePath: cwd, workspaceKey: cwd }, selection: { providerId, modelId },
        prompt, querySource: "session-title", maxOutputTokens: 256,
      } }) + "\n");
    });
  } finally {
    removeTempDir(cwd);
  }
}

export async function runClientGenerator(app, c, instructions, payload) {
  if (app === "codex") return runCodexExec(c, instructions, payload);
  if (app === "antigravity") return runAgyPrint(c, instructions, payload);
  if (app === "opencode") return runOpencodeRun(c, instructions, payload);
  if (app === "workbuddy") return runSuggestionCli(app, ["--print", "--model", c.model, "--tools", "",
    "--no-session-persistence", "--strict-mcp-config", "--system-prompt", instructions], payload, 48000);
  if (app === "minimax") return runSuggestionCli(app, ["exec", "--input", "-", "--model", c.model,
    "--mode", "lightweight", "--max-steps", "1", "--system-prompt", instructions, "--timeout", "40s"], payload, 48000);
  if (app === "zcode") return zGenerate(c.model, instructions + "\n" + payload);
  throw new Error("不支持的客户端");
}

function addModelRow(rows, id, label) {
  if (typeof id !== "string" || !MODEL_RE.test(id)) return;
  const name = typeof label === "string" && LABEL_RE.test(label) ? label : id;
  rows.set(id, { id, name });
}

export async function listModels(app) {
  const rows = new Map();
  let source = "";

  if (app === "codex") {
    await withCodexRpc(async (rpc) => {
      let cursor = null;
      for (let i = 0; i < 5; i++) {
        const params = { limit: 100, includeHidden: false };
        if (cursor) params.cursor = cursor;
        const page = await rpc("model/list", params);
        for (const m of page.data || []) {
          if (!m.hidden) addModelRow(rows, m.id, m.displayName);
        }
        cursor = page.nextCursor;
        if (!cursor) break;
      }
    });
    source = "Codex · model/list";
  } else if (app === "antigravity") {
    const exe = findAgy();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "namer-agy-"));
    try {
      const { stdout, stderr } = await runCommand(exe, ["models"], {
        cwd: tmp,
        timeoutMs: 15_000,
        env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" },
      });
      for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
        const idx = line.indexOf("\t");
        if (idx === -1) continue;
        addModelRow(rows, line.slice(0, idx).trim(), line.slice(idx + 1).trim());
      }
    } finally {
      removeTempDir(tmp);
    }
    source = "Antigravity · agy models";
  } else if (app === "opencode") {
    const exe = findOpencode();
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let stdout;
    try {
      ({ stdout } = await runCommand(exe, ["models"], {
        cwd: dir,
        timeoutMs: 15_000,
        env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1", OPENCODE_DISABLE_AUTOUPDATE: "true" },
      }));
    } catch (err) {
      const folder = process.env.OPENCODE_CONFIG_DIR || path.join(
        process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
      const config = readObject(process.env.OPENCODE_CONFIG || path.join(folder, "opencode.json"));
      for (const [provider, value] of Object.entries(config.provider || {})) {
        if (config.disabled_providers?.includes(provider)) continue;
        if (config.enabled_providers && !config.enabled_providers.includes(provider)) continue;
        for (const [id, model] of Object.entries(value.models || {})) {
          addModelRow(rows, provider + "/" + id, model.name);
        }
      }
      if (!rows.size) throw err;
      return { models: [...rows.values()], source: "OpenCode · CLI 不可用，仅列本地配置" };
    }
    for (const rawLine of stdout.split(/\r?\n/)) {
      const id = rawLine.trim();
      if (!id || id.includes(" ")) continue;
      const shortName = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
      addModelRow(rows, id, shortName);
    }
    source = "OpenCode · opencode models";
  } else if (suggestionApps.includes(app)) {
    source = await suggestionCatalog(app, rows);
  } else {
    throw new Error("未知客户端");
  }

  if (!rows.size) {
    throw new Error("没有读到可选模型，请检查客户端登录状态和版本。");
  }
  return { models: [...rows.values()], source };
}

// --- Antigravity local ConversationService (HTTP+JSON) ---

function parseLocalAddress(addr) {
  if (!addr || typeof addr !== "string") return null;
  let u;
  try {
    u = new URL(addr.includes("://") ? addr : `http://${addr}`);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(host) || !u.port) {
    return null;
  }
  return u.origin;
}

export function getAgyApiConfig(env = process.env) {
  const origin = parseLocalAddress(env.ANTIGRAVITY_LS_ADDRESS);
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!origin || !csrf) return null;
  return { origin, csrf };
}

async function agyConversationRpc(method, body, env = process.env, { timeoutMs = 8_000 } = {}) {
  const api = getAgyApiConfig(env);
  if (!api) throw new Error("未检测到 Antigravity 本地会话接口环境变量。");

  const res = await fetch(`${api.origin}/product.v1.ConversationService/${method}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": api.csrf,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let code = "";
    let detail = "";
    try {
      const text = await res.text();
      try {
        const parsed = JSON.parse(text);
        code = typeof parsed?.code === "string" ? parsed.code : "";
        detail = typeof parsed?.message === "string" ? parsed.message : text;
      } catch {
        detail = text;
      }
    } catch {
      // ignore body read error
    }
    const err = new Error(
      `Antigravity ConversationService/${method} 返回 HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`
    );
    err.status = res.status;
    err.code = code;
    err.detail = detail;
    throw err;
  }
  const json = await res.json();
  return json?.conversation || json;
}

export async function getAgyConversation(conversationId, env = process.env, options = {}) {
  return agyConversationRpc("GetConversation", { conversationId }, env, options);
}

export async function updateAgyTitle(conversationId, title, env = process.env, options = {}) {
  return agyConversationRpc(
    "UpdateConversation",
    { conversationId, annotations: { title } },
    env,
    options
  );
}

// --- OpenCode local server API via `opencode api` ---

export async function getOpencodeSession(sessionID, { opencodeBin } = {}) {
  const exe = opencodeBin || findOpencode();
  if (await isOpenCodeV1(exe)) throw new Error("OpenCode 1.x 请在客户端内通过插件的会话接口写回");
  const { stdout } = await runCommand(
    exe,
    ["api", "session.get", "--param", `sessionID=${sessionID}`],
    {
      timeoutMs: 10_000,
      env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" },
    }
  );
  const parsed = JSON.parse(stdout);
  return parsed?.data ?? parsed;
}

export async function updateOpencodeTitle(sessionID, title, { opencodeBin } = {}) {
  const exe = opencodeBin || findOpencode();
  if (await isOpenCodeV1(exe)) throw new Error("OpenCode 1.x 请在客户端内通过插件的会话接口写回");
  const { stdout } = await runCommand(
    exe,
    [
      "api",
      "session.update",
      "--param",
      `sessionID=${sessionID}`,
      "--data",
      JSON.stringify({ title }),
    ],
    {
      timeoutMs: 10_000,
      env: { ...process.env, ASN_GENERATING: "1", NO_COLOR: "1" },
    }
  );
  if (!stdout) return { id: sessionID, title };
  try {
    const parsed = JSON.parse(stdout);
    return parsed?.data ?? parsed;
  } catch {
    return { id: sessionID, title };
  }
}

function sanitizeDiagnosticError(err) {
  const msg = clean(err instanceof Error ? err.message : String(err || "")).slice(0, 200);
  if (!msg || isSensitive(msg)) return "客户端检测失败";
  return msg;
}

/**
 * Return a secret-free diagnostic snapshot for Node, Codex, Antigravity, and OpenCode.
 * Never exposes tokens, headers, local API origins, or credentials.
 */
export function diagnoseClients({
  env = process.env,
  findCodexFn = findCodex,
  findAgyFn = findAgy,
  findOpencodeFn = findOpencode,
} = {}) {
  let codex;
  try {
    codex = { ok: true, path: String(findCodexFn()) };
  } catch (err) {
    codex = { ok: false, error: sanitizeDiagnosticError(err) };
  }

  const hasLocalApi = Boolean(getAgyApiConfig(env));
  let antigravity;
  try {
    antigravity = { ok: true, path: String(findAgyFn()), hasLocalApi };
  } catch (err) {
    antigravity = { ok: false, hasLocalApi, error: sanitizeDiagnosticError(err) };
  }

  let opencode;
  try {
    opencode = { ok: true, path: String(findOpencodeFn()) };
  } catch (err) {
    opencode = { ok: false, error: sanitizeDiagnosticError(err) };
  }

  return {
    ...Object.fromEntries(suggestionApps.map(app => {
      try { return [app, { ok: true, path: clientCommand(app).at(-1) }]; }
      catch (err) { return [app, { ok: false, error: sanitizeDiagnosticError(err) }]; }
    })),
    nodeVersion: process.version,
    platform: process.platform,
    codex,
    antigravity,
    opencode,
  };
}
