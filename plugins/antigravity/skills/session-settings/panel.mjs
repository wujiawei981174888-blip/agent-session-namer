/**
 * On-demand local settings server for Agent Session Namer.
 * Zero third-party dependencies (Node.js >= 20). Binds 127.0.0.1 only.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB_CANDIDATES = [
  HERE,
  path.resolve(HERE, "..", ".."),
  path.resolve(HERE, "..", "..", "agent-session-namer"),
  path.resolve(HERE, "..", "..", "plugins", "agent-session-namer"),
];
const LIB_DIR =
  LIB_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, "core.mjs"))) ||
  path.resolve(HERE, "..", "..");

const E = await import(pathToFileURL(path.join(LIB_DIR, "core.mjs")).href);
const C = await import(pathToFileURL(path.join(LIB_DIR, "clients.mjs")).href);
const H = await import(pathToFileURL(path.join(LIB_DIR, "hook.mjs")).href);

let HOST = "antigravity";
if (!E.PLATFORMS.includes(HOST)) HOST = "codex";

function revision() {
  const file = E.settingsPath();
  const buf = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function previousPath() {
  return E.settingsPath().replace(/\.json$/, ".previous.json");
}

function readRecentErrors() {
  const out = {};
  for (const app of E.PLATFORMS) {
    const err = E.readJsonIfExists(path.join(E.dataDir(), `error-${app}.json`));
    if (err && typeof err === "object") {
      out[app] = {
        type: String(err.type || "Error"),
        stage: String(err.stage || ""),
        message: String(err.message || ""),
        time: Number(err.time || 0),
      };
    }
  }
  return out;
}

function readRecentActivityMap() {
  const out = {};
  for (const app of E.PLATFORMS) {
    out[app] = H.readRecentActivity(app);
  }
  return out;
}

export function snapshot(host = HOST) {
  const cfg = E.loadConfig();
  const settings = {};
  for (const k of Object.keys(E.DEFAULT)) settings[k] = cfg[k];
  return {
    settings,
    defaults: E.cloneDefaults(),
    host,
    version: E.VERSION,
    revision: revision(),
    scope: [...E.SCOPED],
    hasPrevious: fs.existsSync(previousPath()),
    recentErrors: readRecentErrors(),
    recentActivity: readRecentActivityMap(),
  };
}

function timingSafeMatch(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function sendJsonOrHtml(res, status, body) {
  const isHtml = Buffer.isBuffer(body);
  const data = isHtml ? body : Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": `${isHtml ? "text/html" : "application/json"}; charset=utf-8`,
    "Content-Length": String(data.length),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(data);
}

function readBody(req, maxBytes = 98304) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers["content-length"] || "0");
    if (!Number.isFinite(len) || len <= 0 || len > maxBytes) {
      reject(Object.assign(new Error("内容过长，请精简后再试。"), { status: 413 }));
      return;
    }
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("内容过长，请精简后再试。"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("请求 JSON 无效。"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export function createPanelServer({ host = HOST, listModels = C.listModels, generateFn } = {}) {
  const token = crypto.randomBytes(24).toString("base64url");
  const started = Date.now();
  let last = started;
  let deadline = null;

  let previewBusy = false;
  const reading = new Set();
  const sseStreams = new Map();
  let origin = "";

  const runGen =
    generateFn || ((c, app, prompt) => E.generate(c, app, prompt, "", C.runClientGenerator));

  const server = http.createServer(async (req, res) => {
    const hostHeader = req.headers.host || "";
    const isLocalHost = hostHeader === origin.slice("http://".length);

    if (req.method === "GET") {
      if (!isLocalHost || req.url !== "/") {
        return sendJsonOrHtml(res, 404, {});
      }
      return sendJsonOrHtml(res, 200, fs.readFileSync(path.join(HERE, "panel.html")));
    }

    if (req.method !== "POST") {
      return sendJsonOrHtml(res, 405, {});
    }

    const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (
      !isLocalHost ||
      req.headers.origin !== origin ||
      !timingSafeMatch(req.headers["x-asn"], token) ||
      contentType !== "application/json"
    ) {
      return sendJsonOrHtml(res, 403, { error: "请从插件重新打开设置。" });
    }

    try {
      const body = await readBody(req);
      last = Date.now();

      const page = body.pageId || "default";
      if (req.url === "/close") {
        sseStreams.get(page)?.end();
        sseStreams.delete(page);
        if (!sseStreams.size) deadline = last + 8_000;
        return sendJsonOrHtml(res, 200, {});
      }
      if (req.url === "/live") {
        deadline = null;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
        });
        sseStreams.get(page)?.end();
        sseStreams.set(page, res);
        res.flushHeaders();
        const tick = setInterval(() => {
          res.write(": local\\n\\n");
          last = Date.now();
        }, 1000);
        res.on("close", () => {
          clearInterval(tick);
          if (sseStreams.get(page) !== res) return;
          sseStreams.delete(page);
          if (!sseStreams.size) deadline = Date.now() + 8_000;
        });
        return;
      }
      if (req.url === "/load") {
        return sendJsonOrHtml(res, 200, snapshot(host));
      }

      if (req.url === "/models") {
        const app = body.app;
        if (!E.PLATFORMS.includes(app)) {
          return sendJsonOrHtml(res, 400, { error: "请选择客户端。" });
        }
        if (reading.has(app)) {
          return sendJsonOrHtml(res, 429, { error: "正在读取，请稍候。" });
        }
        reading.add(app);
        try {
          const result = await listModels(app);
          return sendJsonOrHtml(res, 200, result);
        } catch (err) {
          const msg = E.clean(err?.message || "").slice(0, 140);
          return sendJsonOrHtml(res, 422, {
            error: msg || "未读到可选模型，请检查该客户端是否已安装并登录。",
          });
        } finally {
          reading.delete(app);
        }
      }

      if (req.url === "/restore") {
        if (body.revision !== revision()) {
          return sendJsonOrHtml(res, 409, { error: "配置已在另一处更改，请重新载入后再操作。" });
        }
        const prevFile = previousPath();
        if (!fs.existsSync(prevFile)) {
          return sendJsonOrHtml(res, 404, { error: "没有可恢复的上一版备份。" });
        }
        const prevCfg = E.validate(E.migrate(E.readJsonIfExists(prevFile)));
        if (fs.existsSync(E.settingsPath())) {
          E.writeAtomic(prevFile, fs.readFileSync(E.settingsPath(), "utf8"));
        }
        E.saveConfig(prevCfg);
        return sendJsonOrHtml(res, 200, snapshot(host));
      }

      if (req.url !== "/preview" && req.url !== "/save") {
        return sendJsonOrHtml(res, 404, {});
      }

      const c = body.settings;
      const expectedKeys = Object.keys(E.DEFAULT).sort().join(",");
      const gotKeys = c && typeof c === "object" ? Object.keys(c).sort().join(",") : "";
      if (gotKeys !== expectedKeys) {
        return sendJsonOrHtml(res, 400, { error: "设置项不完整，请重新打开面板。" });
      }
      E.validate(c);

      if (req.url === "/save") {
        if (body.revision !== revision()) {
          return sendJsonOrHtml(res, 409, { error: "配置已在另一处更改，请重新载入后再编辑。" });
        }
        const current = E.loadConfig();
        if (fs.existsSync(E.settingsPath())) {
          E.writeAtomic(previousPath(), fs.readFileSync(E.settingsPath(), "utf8"));
        }
        // Older panels and "reset defaults" may omit fields this version cannot edit.
        for (const key of ["platforms", "overrides"]) {
          for (const [app, value] of Object.entries(current[key])) {
            if (!E.PLATFORMS.includes(app)) {
              Object.defineProperty(c[key], app, { value, enumerable: true, configurable: true });
            } else if (key === "overrides") {
              const opaque = Object.entries(value).filter(([k]) => !E.SCOPED.includes(k));
              if (opaque.length) c.overrides[app] = { ...c.overrides[app], ...Object.fromEntries(opaque) };
            }
          }
        }
        for (const app of current.disabled) {
          if (!E.PLATFORMS.includes(app) && !c.disabled.includes(app)) c.disabled.push(app);
        }
        E.saveConfig({ ...current, ...c });
        return sendJsonOrHtml(res, 200, snapshot(host));
      }

      const app = body.app;
      const active = E.effective(c, app);
      if (active.engine === "host") {
        return sendJsonOrHtml(res, 400, { error: "请在对应客户端使用 session-title 试写。" });
      }
      if (active.engine !== "local" && !body.approved) {
        return sendJsonOrHtml(res, 400, { error: "请确认试写使用的模型服务。" });
      }
      if (previewBusy) {
        return sendJsonOrHtml(res, 429, { error: "上一条试写还在运行。" });
      }
      previewBusy = true;
      try {
        const title = await runGen(c, app, String(body.prompt || "").slice(0, 6000));
        return sendJsonOrHtml(res, 200, { title });
      } finally {
        previewBusy = false;
      }
    } catch (err) {
      const status = err?.status || 400;
      const msg = E.clean(err?.message || "请检查设置项。").slice(0, 120);
      return sendJsonOrHtml(res, status, { error: msg || "请检查设置项。" });
    }
  });

  const watchdog = setInterval(() => {
    const now = Date.now();
    if (!sseStreams.size && (now - last > 150_000 || (deadline && now > deadline))) {
      close();
    }
  }, 1000);
  watchdog.unref();

  function close() {
    clearInterval(watchdog);
    for (const s of sseStreams.values()) {
      try {
        s.end();
      } catch {
        // ignore
      }
    }
    sseStreams.clear();
    server.close();
    server.closeAllConnections();
  }

  return {
    server,
    token,
    close,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address();
          origin = `http://127.0.0.1:${port}`;
          resolve({ origin, port, token, url: `${origin}/#${token}` });
        });
      });
    },
  };
}

function openBrowser(url) {
  try {
    let child;
    if (process.platform === "darwin") {
      child = spawn("open", [url], { detached: true, stdio: "ignore" });
    } else if (process.platform === "win32") {
      child = spawn("cmd", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    }
    child.on("error", () => {
      // ignore spawn errors so the HTTP server stays alive for manual link access
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function launchDetached() {
  return new Promise((resolve, reject) => {
    const self = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [self, "--serve"], {
      cwd: HERE,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let buf = "";
    const timer = setTimeout(() => {
      reject(new Error("无法启动设置页（超时）"));
    }, 8_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        const url = buf.slice(0, nl).trim();
        child.stdout.destroy();
        child.unref();
        if (!url.startsWith("http://127.0.0.1:")) {
          reject(new Error("无法启动设置页"));
          return;
        }
        resolve(url);
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  if (process.argv.includes("--serve")) {
    const panel = createPanelServer();
    const { url } = await panel.start();
    process.stdout.write(url + "\n");
    if (process.argv.includes("--open")) {
      openBrowser(url);
    }
  } else {
    const url = await launchDetached();
    if (process.argv.includes("--link") || !openBrowser(url)) {
      process.stdout.write(url + "\n");
    } else {
      process.stdout.write("设置已在本机浏览器打开。\n");
    }
  }
}
