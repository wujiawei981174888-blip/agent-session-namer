import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { resolveHookCommand } from "../build.mjs";
import {
  buildAgyPrintArgs,
  diagnoseClients,
  needsTempCodexHome,
  parseCodexProviderToml,
} from "../clients.mjs";
import {
  DEFAULT,
  cloneDefaults,
  effective,
  extractFolderHint,
  generate,
  isConfiguredButMissing,
  isGreeting,
  isSensitive,
  loadConfig,
  migrate,
  parseModelOutput,
  projectHint,
  saveConfig,
  validate,
  writeAtomic,
} from "../core.mjs";
import { installLocal } from "../scripts/install-local.mjs";

describe("core config, migration & title parsing", () => {
  let tmp;
  const origHome = process.env.ASN_HOME;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asn-core-test-"));
    process.env.ASN_HOME = tmp;
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.ASN_HOME;
    else process.env.ASN_HOME = origHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("migrates legacy 2.x settings cleanly", () => {
    const legacy = {
      engine: "codex",
      platforms: { codex: "codex", antigravity: "native", zcode: "local" },
      disabled: ["workbuddy", "antigravity"],
      overrides: {
        codex: { limit: 12 },
        zcode: { limit: 10 },
      },
    };
    const m = validate(migrate(legacy));
    assert.equal(m.engine, "client");
    assert.deepEqual(m.platforms, { codex: "client", antigravity: "client", zcode: "local", workbuddy: "host", minimax: "host", opencode: "host" });
    assert.equal(m.model, "gpt-6.2-sol");
    assert.deepEqual(m.disabled, legacy.disabled);
    assert.deepEqual(m.overrides, legacy.overrides);
    assert.equal(effective(m, "antigravity").engine, "client");
  });

  it("rejects unsafe config values", () => {
    const base = cloneDefaults();
    for (const [k, v] of [
      ["endpoint", "http://example.com/v1"],
      ["endpoint", "https://user:pass@example.com/v1"],
      ["template", "{task.__class__}"],
      ["template", "{project}"],
      ["model", "--help"],
      ["limit", -2],
      ["key_env", "BAD-KEY"],
    ]) {
      assert.throws(() => validate({ ...base, [k]: v }), /./, `expected throw for ${k}=${v}`);
    }
  });

  it("saves and reloads settings atomically", () => {
    const cfg = { ...cloneDefaults(), limit: 14, aliases: { "demo-app": "演示后台" } };
    saveConfig(cfg);
    const loaded = loadConfig();
    assert.equal(loaded.limit, 14);
    assert.equal(loaded.aliases["demo-app"], "演示后台");
  });

  it("filters greetings and sensitive secrets", () => {
    assert.equal(isGreeting("你好"), true);
    assert.equal(isGreeting("ok!"), true);
    assert.equal(isGreeting("修复登录态刷新"), false);
    assert.equal(isSensitive("debug token=abcd1234"), true);
    assert.equal(isSensitive("sk-1234567890abcdef"), true);
    assert.equal(isSensitive("重构认证中间件"), false);
  });

  it("preserves hyphenated repo names and falls back on generic subdirectories", () => {
    assert.equal(extractFolderHint("/Users/dev/Code/agent-session-namer"), "agent-session-namer");
    assert.equal(extractFolderHint("/Users/dev/Code/my-cool-web-app"), "my-cool-web-app");
    assert.equal(extractFolderHint("/Users/dev/Code/demo-app/server"), "demo-app");
    assert.equal(extractFolderHint("/Users/dev/Documents/2026-12-13"), "");
    assert.equal(extractFolderHint("/Users/dev/new-chat"), "");
  });

  it("parses pipe-delimited and hyphenated project names accurately", () => {
    assert.deepEqual(parseModelOutput("agent-session-namer | 迁移为纯JS", ""), {
      project: "agent-session-namer",
      task: "迁移为纯JS",
    });
    assert.deepEqual(parseModelOutput("`标题：demo-app | 修复重连`", ""), {
      project: "demo-app",
      task: "修复重连",
    });
    // Fallback when model uses hyphen instead of pipe
    assert.deepEqual(parseModelOutput("agent-session-namer-迁移为纯JS", ""), {
      project: "agent-session-namer",
      task: "迁移为纯JS",
    });
    assert.equal(parseModelOutput("WAIT", ""), null);
    assert.equal(parseModelOutput("wait.", ""), null);
  });

  it("generates local and OpenAI-compatible API titles", async () => {
    const localCfg = {
      ...DEFAULT,
      engine: "local",
      aliases: { tour: "旅行手记" },
      limit: 12,
    };
    assert.equal(
      await generate(localCfg, "codex", "请给《旅行手记》优化地图"),
      "旅行手记-优化地图"
    );
    assert.equal(
      await generate(localCfg, "antigravity", "启动预览", "/tmp/tour"),
      "旅行手记-启动预览"
    );
    assert.equal(
      await generate(localCfg, "antigravity", "修复构建", "/Users/me/agent-session-namer"),
      "agent-session-namer-修复构建"
    );
    assert.equal(await generate(localCfg, "codex", "你好"), "");
    assert.equal(await generate(localCfg, "codex", "调试 password=secret"), "");

    // Loopback OpenAI-compatible mock server
    let received = null;
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "agent-session-namer | 双端JS重构" } }],
          })
        );
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address();
      const apiCfg = {
        ...cloneDefaults(),
        engine: "api",
        model: "qwen-flash",
        template: "{project}-{task}",
        endpoint: `http://127.0.0.1:${port}/v1`,
      };
      const title = await generate(apiCfg, "antigravity", "把项目重构为JS并适配Mac和Win");
      assert.equal(title, "agent-session-namer-双端JS重构");
      assert.equal(received.model, "qwen-flash");
    } finally {
      server.close();
    }
  });

  it("parses Codex config.toml custom provider including http_headers", () => {
    const toml = `
model_provider = "custom_proxy"

[model_providers.custom_proxy]
name = "Custom Proxy"
base_url = "https://proxy.example/v1"
wire_api = "responses"
requires_openai_auth = false

[model_providers.custom_proxy.http_headers]
"x-api-key" = "demo-secret"
`;
    const parsed = parseCodexProviderToml(toml);
    assert.equal(parsed.provider, "custom_proxy");
    assert.equal(parsed.config.fields.base_url, "https://proxy.example/v1");
    assert.equal(parsed.config.fields.requires_openai_auth, false);
    assert.equal(parsed.config.http_headers["x-api-key"], "demo-secret");
    assert.equal(needsTempCodexHome(parsed), true);

    // Provider with only experimental_bearer_token must also trigger 0600 temp CODEX_HOME isolation
    const bearerToml = `
model_provider = "corp"

[model_providers.corp]
name = "Corp Proxy"
base_url = "https://corp.example/v1"
experimental_bearer_token = "bearer-secret-123"
`;
    const bearerParsed = parseCodexProviderToml(bearerToml);
    assert.equal(bearerParsed.provider, "corp");
    assert.equal(bearerParsed.config.fields.experimental_bearer_token, "bearer-secret-123");
    assert.equal(needsTempCodexHome(bearerParsed), true);

    const plainToml = `
model_provider = "local"

[model_providers.local]
base_url = "http://127.0.0.1:11434/v1"
`;
    assert.equal(needsTempCodexHome(parseCodexProviderToml(plainToml)), false);

    // agy --print must attach prompt via --print=... after other flags
    const agyArgs = buildAgyPrintArgs({ model: "gemini-4-hydrogen-low" }, "INST", "PAYLOAD");
    assert.equal(agyArgs[0], "--model");
    assert.equal(agyArgs[1], "gemini-4-hydrogen-low");
    assert.equal(agyArgs[agyArgs.length - 1], "--print=INST\nPAYLOAD");
  });

  it("detects Git repo root from nested directories and worktree .git files", () => {
    // 1. Standard repo with .git directory and deeply nested subdirectory
    const repoRoot = path.join(tmp, "agent-session-namer");
    const nestedDir = path.join(repoRoot, "docs", "guides", "deep");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });
    assert.equal(extractFolderHint(nestedDir), "agent-session-namer");
    assert.equal(extractFolderHint(repoRoot), "agent-session-namer");

    // 2. Git worktree (.git file with absolute gitdir: .../.git/worktrees/<name>)
    const absWorktree = path.join(tmp, "2026-12-13");
    const absWtSubdir = path.join(absWorktree, "packages", "ui");
    fs.mkdirSync(absWtSubdir, { recursive: true });
    fs.writeFileSync(
      path.join(absWorktree, ".git"),
      `gitdir: ${path.join(repoRoot, ".git", "worktrees", "wt-fix-1")}\n`,
      "utf8"
    );
    assert.equal(extractFolderHint(absWorktree), "agent-session-namer");
    assert.equal(extractFolderHint(absWtSubdir), "agent-session-namer");

    // 3. Git worktree with relative gitdir path
    const relWorktree = path.join(tmp, "wt-rel");
    const relWtSubdir = path.join(relWorktree, "internal", "api");
    fs.mkdirSync(relWtSubdir, { recursive: true });
    fs.writeFileSync(
      path.join(relWorktree, ".git"),
      "gitdir: ../agent-session-namer/.git/worktrees/wt-rel\n",
      "utf8"
    );
    assert.equal(extractFolderHint(relWtSubdir), "agent-session-namer");

    // 4. Bare repo worktree (<repo>.git/worktrees/<name>)
    const bareWorktree = path.join(tmp, "wt-bare");
    fs.mkdirSync(bareWorktree, { recursive: true });
    fs.writeFileSync(
      path.join(bareWorktree, ".git"),
      `gitdir: ${path.join(tmp, "demo-app.git", "worktrees", "wt-bare")}\n`,
      "utf8"
    );
    assert.equal(extractFolderHint(bareWorktree), "demo-app");

    // 5. Malformed .git file falls back safely without throwing
    const badGitRepo = path.join(tmp, "fallback-app");
    fs.mkdirSync(badGitRepo, { recursive: true });
    fs.writeFileSync(path.join(badGitRepo, ".git"), "not a valid gitdir pointer", "utf8");
    assert.equal(extractFolderHint(badGitRepo), "fallback-app");

    // 6. Alias matching via projectHint works from deep subdir & worktree
    const cfg = { ...cloneDefaults(), aliases: { "agent-session-namer": "会话命名助手" } };
    assert.equal(projectHint(cfg, "修复测试", absWtSubdir), "会话命名助手");

    // 7. Cross-platform Windows path string fallback
    assert.equal(extractFolderHint("C:\\Users\\dev\\demo-app\\server"), "demo-app");
    assert.equal(extractFolderHint("C:\\src"), "");
  });

  it("returns secret-free client diagnostics via diagnoseClients()", () => {
    const fakeSecret = "super-secret-csrf-token-1234567890";
    const okDiag = diagnoseClients({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: fakeSecret,
      },
      findCodexFn: () => "/opt/homebrew/bin/codex",
      findAgyFn: () => "/Users/dev/.local/bin/agy",
    });
    assert.equal(okDiag.nodeVersion, process.version);
    assert.equal(okDiag.platform, process.platform);
    assert.deepEqual(okDiag.codex, { ok: true, path: "/opt/homebrew/bin/codex" });
    assert.deepEqual(okDiag.antigravity, {
      ok: true,
      path: "/Users/dev/.local/bin/agy",
      hasLocalApi: true,
    });
    const serializedOk = JSON.stringify(okDiag);
    assert.doesNotMatch(serializedOk, new RegExp(fakeSecret));
    assert.doesNotMatch(serializedOk, /5387/);

    const errDiag = diagnoseClients({
      env: {},
      findCodexFn: () => {
        throw new Error("未找到 Codex CLI");
      },
      findAgyFn: () => {
        throw new Error("debug token=sk-1234567890abcdef leaked");
      },
    });
    assert.deepEqual(errDiag.codex, { ok: false, error: "未找到 Codex CLI" });
    assert.equal(errDiag.antigravity.ok, false);
    assert.equal(errDiag.antigravity.hasLocalApi, false);
    assert.doesNotMatch(JSON.stringify(errDiag), /sk-1234567890abcdef/);
  });

  it("keeps hooks.json commands cross-platform safe and installs/refreshes cleanly", () => {
    const agyCmd = resolveHookCommand("antigravity");
    const codexCmd = resolveHookCommand("codex");
    assert.equal(agyCmd, "node ./hook.mjs antigravity");
    assert.equal(codexCmd, 'node "${PLUGIN_ROOT}/hook.mjs" codex');
    // Must not inject POSIX-only PATH= or export syntax that breaks Windows cmd /c
    assert.doesNotMatch(agyCmd, /\bPATH=|\bexport\b/);
    assert.doesNotMatch(codexCmd, /\bPATH=|\bexport\b/);

    let buildCount = 0;
    const calls = [];
    const res = installLocal({
      targets: ["antigravity", "codex"],
      buildFn: () => {
        buildCount += 1;
      },
      findAgyFn: () => "/usr/local/bin/agy",
      findCodexFn: () => "/usr/local/bin/codex",
      runCliFn: (exe, args) => {
        calls.push([path.basename(exe), ...args]);
        if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "list") {
          return {
            ok: true,
            status: 0,
            stdout: "MARKETPLACE ROOT\n",
            stderr: "",
            error: "",
          };
        }
        return { ok: true, status: 0, stdout: "", stderr: "", error: "" };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(buildCount, 1);
    assert.equal(res.results.antigravity.status, "refreshed");
    assert.equal(res.results.codex.status, "installed");
    assert.ok(calls.some((c) => c[0] === "agy" && c[2] === "uninstall"));
    assert.ok(calls.some((c) => c[0] === "agy" && c[2] === "install"));
    assert.ok(!calls.some(c => c[0] === "codex" && c.includes("remove")));
    const conflict = installLocal({
      targets: ["codex"], buildFn: () => {}, findCodexFn: () => "codex",
      runCliFn: (_exe, args) => {
        assert.deepEqual(args, ["plugin", "marketplace", "list"]);
        return { ok: true, stdout: "session-namer /other/source" };
      },
    });
    assert.equal(conflict.ok, false);
    assert.ok(calls.some((c) => c[0] === "codex" && c[2] === "marketplace" && c[3] === "add"));
    assert.ok(calls.some((c) => c[0] === "codex" && c[2] === "add"));

    // First-time install where uninstall/remove returns not-found must still succeed
    const freshRes = installLocal({
      targets: ["antigravity", "codex"],
      buildFn: () => {},
      findAgyFn: () => "/usr/local/bin/agy",
      findCodexFn: () => {
        throw new Error("未找到 Codex CLI");
      },
      runCliFn: (_exe, args) => {
        if (args[1] === "uninstall") {
          return { ok: false, status: 1, stdout: "", stderr: "not installed", error: "" };
        }
        return { ok: true, status: 0, stdout: "", stderr: "", error: "" };
      },
    });
    assert.equal(freshRes.ok, true);
    assert.equal(freshRes.results.antigravity.status, "installed");
    assert.equal(freshRes.results.codex.status, "skipped");
  });

  it("preserves original settings on persistent writeAtomic EPERM and detects missing configured file", () => {
    assert.equal(isConfiguredButMissing(), false);
    const saved = saveConfig({
      ...cloneDefaults(),
      platforms: { antigravity: "client" },
      overrides: { antigravity: { model: "gemini-4-hydrogen-low" } },
    });
    assert.equal(saved.platforms.antigravity, "client");
    assert.equal(isConfiguredButMissing(), false);

    const cfgPath = path.join(tmp, "settings.json");
    const originalBytes = fs.readFileSync(cfgPath, "utf8");
    const origRename = fs.renameSync;
    fs.renameSync = () => {
      const err = new Error("EPERM: simulated persistent lock");
      err.code = "EPERM";
      throw err;
    };
    try {
      assert.throws(() => writeAtomic(cfgPath, { broken: true }), /EPERM/);
      assert.equal(fs.existsSync(cfgPath), true);
      assert.equal(fs.readFileSync(cfgPath, "utf8"), originalBytes);
    } finally {
      fs.renameSync = origRename;
    }

    fs.rmSync(cfgPath, { force: true });
    assert.equal(isConfiguredButMissing(), true);
  });
});
