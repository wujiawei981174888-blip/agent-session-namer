import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { cloneDefaults, loadConfig, saveConfig } from "../core.mjs";
import {
  applyRename,
  handleHook,
  readRecentActivity,
  recentActivityPath,
  statePathFor,
} from "../hook.mjs";
import { createPanelServer } from "../panel.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("hooks, sidebar rename, panel security & build sync", () => {
  let tmp;
  const origHome = process.env.ASN_HOME;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asn-hook-test-"));
    process.env.ASN_HOME = tmp;
    saveConfig({
      ...cloneDefaults(),
      aliases: { 星河: "星河游记" },
      overrides: { codex: { extra: "codex-only-rule" } },
    });
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.ASN_HOME;
    else process.env.ASN_HOME = origHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("serializes rename, rejects stale replies and keeps protection across host/client switches", async () => {
    const sid = "aaaaaaaa-2222-4333-8444-555555555555";
    const event = turn_id => ({ session_id: sid, prompt: "星河更新地图", turn_id });
    let name = "auto";
    const deps = {
      waitBackoffMs: [0],
      withCodexRpc: fn => fn(async (method, params) => {
        if (method === "thread/name/set") name = params.name;
        return { thread: { name } };
      }),
      generate: async () => "星河-地图",
    };
    const config = { ...cloneDefaults(), frequency: "dynamic", protect: true };
    const state = () => JSON.parse(fs.readFileSync(statePathFor("codex", sid), "utf8"));
    saveConfig({ ...config, engine: "client", model: "gpt-6.2-sol" });
    await handleHook("codex", event("a"), deps);
    assert.equal(name, "星河-地图");
    saveConfig(config);
    await handleHook("codex", event("b"), deps);
    const stale = state().request;
    await handleHook("codex", event("c"), deps);
    assert.equal(state().title, name);
    assert.equal((await applyRename("codex", sid, "旧结果", { deps, request: stale })).reason, "stale_request");
    const options = { deps, request: state().request };
    const first = applyRename("codex", sid, "新结果", options);
    assert.equal((await applyRename("codex", sid, "并发", options)).reason, "busy");
    assert.equal((await first).status, "applied");
    assert.equal(state().turn, "c");
    name = "用户手改";
    await handleHook("codex", event("d"), deps);
    assert.equal(state().title, "新结果");
    assert.equal((await applyRename("codex", sid, "覆盖", { deps, request: state().request })).status, "changed");
    assert.equal((await applyRename("codex", sid, "覆盖", { deps })).status, "changed");
    saveConfig({ ...config, engine: "local" });
    await handleHook("codex", event("e"), deps);
    assert.equal(name, "用户手改");
    assert.equal(state().status, "changed");
  });

  it("preserves opaque data and the original bytes on panel save and restore", async () => {
    const legacy = {
      platforms: { future: "custom", codex: "codex", minimax: "native", workbuddy: "native" },
      overrides: { future: { endpoint: "opaque" }, codex: { extra: "保留", unknown: 3, model: "gpt-6.2-sol" },
        workbuddy: { model: "wb" }, minimax: { model: "test/mini" } },
      disabled: ["zcode", "future"], future: { keep: true },
    };
    const raw = JSON.stringify(legacy) + "\r\n";
    fs.writeFileSync(path.join(tmp, "settings.json"), raw);
    const panel = createPanelServer();
    const { origin, token } = await panel.start();
    const post = async (name, body) => (await fetch(origin + "/" + name, {
      method: "POST", headers: { Origin: origin, "X-ASN": token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })).json();
    try {
      const { settings, revision } = await post("load", {});
      settings.limit = 15;
      delete settings.platforms.future;
      delete settings.overrides.future;
      delete settings.overrides.codex.unknown;
      settings.disabled = ["zcode"];
      const saved = await post("save", { settings, revision });
      assert.equal(loadConfig().limit, 15);
      assert.equal(loadConfig().platforms.future, "custom");
      assert.deepEqual(loadConfig().disabled, legacy.disabled);
      assert.deepEqual(loadConfig().overrides, legacy.overrides);
      const back = await post("restore", { revision: saved.revision });
      assert.equal(back.settings.limit, 18);
      assert.equal(back.settings.platforms.future, "custom");
      assert.deepEqual(back.settings.disabled, legacy.disabled);
      assert.deepEqual(loadConfig().overrides, legacy.overrides);
      assert.deepEqual(loadConfig().future, legacy.future);
      assert.equal(fs.readFileSync(path.join(tmp, "settings.pre-upgrade.json"), "utf8"), raw);
    } finally { panel.close(); }
  });

  it("runs all four suggestion bundles in host and independent modes", () => {
    for (const target of ["minimax-cli", "agent-session-namer", "workbuddy", "zcode"]) {
      const app = target === "agent-session-namer" || target === "minimax-cli" ? "minimax" : target;
      const dir = path.join(ROOT, "plugins", target);
      for (const file of ["core.mjs", "clients.mjs", "hook.mjs"]) {
        assert.deepEqual(fs.readFileSync(path.join(dir, file)), fs.readFileSync(path.join(ROOT, file)));
      }
      const run = engine => {
        saveConfig({ ...cloneDefaults(), engine, overrides: { [app]: { extra: "独立提示" } } });
        return JSON.parse(execFileSync(process.execPath, [path.join(dir, "hook.mjs"), app], {
          input: JSON.stringify({ session_id: target + engine, prompt: "《星河游记》更新地图缩放" }),
          encoding: "utf8", env: { ...process.env, ASN_GENERATING: "" },
        }));
      };
      const text = run("host").hookSpecificOutput.additionalContext;
      assert.match(text, /独立提示/);
      assert.doesNotMatch(text, /hook\.mjs/);
      const reply = run("local");
      assert.match(reply.systemMessage || reply.hookSpecificOutput.additionalContext, /建议/);
      assert.equal(readRecentActivity(app)[0].status, "suggested");
    }
  });

  it("host mode injects safe rename command without leaking raw prompt", async () => {
    const codexSid = "11111111-2222-4333-8444-555555555555";
    const codexReply = await handleHook("codex", {
      session_id: codexSid,
      prompt: "星河改进地图拖动功能",
      turn_id: "t1",
    });
    const codexCtx = codexReply.hookSpecificOutput.additionalContext;
    assert.match(codexCtx, /星河游记/);
    assert.match(codexCtx, /codex-only-rule/);
    assert.match(codexCtx, /rename codex/);
    assert.match(codexCtx, /--stdin --sid/);
    assert.doesNotMatch(codexCtx, /<标题>|require_escalated/);
    assert.match(codexCtx, new RegExp(codexSid));
    assert.doesNotMatch(codexCtx, /改进地图拖动功能/);
    // Second trigger skipped in `once` mode
    assert.deepEqual(
      await handleHook("codex", { session_id: codexSid, prompt: "星河再改一次", turn_id: "t2" }),
      {}
    );

    const agyReply = await handleHook("antigravity", {
      conversationId: "conv-abc-123",
      lastUserInput: "星河改进地图拖动功能",
      invocationNum: 0,
      initialNumSteps: 0,
    });
    const agyCtx = agyReply.injectSteps[0].systemMessage.systemMessage;
    assert.match(agyCtx, /星河游记/);
    assert.match(agyCtx, /rename antigravity/);
    assert.doesNotMatch(agyCtx, /codex-only-rule/);
    assert.doesNotMatch(agyCtx, /改进地图拖动功能/);
  });

  it("gates Antigravity PreInvocation strictly on invocationNum === 0", async () => {
    saveConfig({ ...cloneDefaults(), frequency: "dynamic" });
    const baseEvent = {
      conversationId: "conv-gate-1",
      lastUserInput: "优化首页加载性能",
      initialNumSteps: 0,
    };
    const r0 = await handleHook("antigravity", { ...baseEvent, invocationNum: 0 });
    assert.ok(r0.injectSteps?.length === 1);
    // invocationNum === 1 (tool follow-up inside same turn) MUST be skipped
    assert.deepEqual(await handleHook("antigravity", { ...baseEvent, invocationNum: 1 }), {});
    // duplicate invocationNum === 0 on same step+prompt MUST be skipped
    assert.deepEqual(await handleHook("antigravity", { ...baseEvent, invocationNum: 0 }), {});
    // next turn (new initialNumSteps) triggers again in dynamic mode
    const rNext = await handleHook("antigravity", {
      ...baseEvent,
      lastUserInput: "补充缓存测试",
      invocationNum: 0,
      initialNumSteps: 6,
    });
    assert.ok(rNext.injectSteps?.length === 1);
  });

  it("renames Antigravity sidebar via ConversationService and protects manual edits", async () => {
    const conv = {
      id: "conv-live-1",
      metadata: { parentConversationId: "" },
      annotations: { title: "Auto English Title" },
    };
    const updates = [];
    const deps = {
      hasAgyApi: () => true,
      getAgyConversation: async () => structuredClone(conv),
      updateAgyTitle: async (_id, title) => {
        conv.annotations.title = title;
        updates.push(title);
      },
    };

    // First rename overwrites Antigravity's auto-generated title
    const res1 = await applyRename("antigravity", "conv-live-1", "星河游记-优化地图", { deps });
    assert.equal(res1.status, "applied");
    assert.equal(conv.annotations.title, "星河游记-优化地图");

    // Simulate manual user edit in sidebar
    conv.annotations.title = "我手动改的标题";
    const res2 = await applyRename("antigravity", "conv-live-1", "星河游记-新标题", { deps });
    assert.equal(res2.status, "changed");
    assert.equal(conv.annotations.title, "我手动改的标题");
    assert.deepEqual(updates, ["星河游记-优化地图"]);

    // Subagent conversation must be skipped
    conv.metadata.parentConversationId = "parent-1";
    const res3 = await applyRename("antigravity", "conv-live-1", "星河游记-子任务", {
      force: true,
      deps,
    });
    assert.equal(res3.status, "skipped");
    assert.equal(res3.reason, "subagent");
  });

  it("renames Codex thread via RPC and protects manual/concurrent edits", async () => {
    const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const thread = { createdAt: 9999999999, name: "initial" };
    const renamed = [];
    const withCodexRpc = async (fn) =>
      fn(async (method, params) => {
        if (method === "thread/read") return { thread: { ...thread } };
        if (method === "thread/name/set") {
          thread.name = params.name;
          renamed.push(params.name);
          return {};
        }
        throw new Error("unexpected " + method);
      });

    saveConfig({ ...cloneDefaults(), engine: "local", frequency: "dynamic" });
    await handleHook(
      "codex",
      { session_id: sid, prompt: "《星河游记》调整样式", turn_id: "a" },
      { withCodexRpc, waitBackoffMs: [0] }
    );
    assert.equal(thread.name, "星河游记-调整样式");

    // Duplicate turn ignored
    await handleHook(
      "codex",
      { session_id: sid, prompt: "《星河游记》调整样式", turn_id: "a" },
      { withCodexRpc, waitBackoffMs: [0] }
    );
    assert.equal(renamed.length, 1);

    // Manual edit detected on next turn
    thread.name = "用户手动标题";
    await handleHook(
      "codex",
      { session_id: sid, prompt: "《星河游记》调整配色", turn_id: "b" },
      { withCodexRpc, waitBackoffMs: [0] }
    );
    assert.equal(thread.name, "用户手动标题");
    assert.equal(JSON.parse(fs.readFileSync(statePathFor("codex", sid), "utf8")).status, "changed");
  });

  it("enforces panel origin/token security, optimistic lock, backup restore & model errors", async () => {
    const panel = createPanelServer({
      listModels: async (app) => {
        if (app === "codex") return { models: [{ id: "gpt-mini", name: "GPT Mini" }], source: "mock" };
        throw new Error("未找到 agy，请先安装 Antigravity CLI");
      },
    });
    const { origin, token } = await panel.start();
    const post = async (endpoint, body, headers = {}) => {
      const res = await fetch(`${origin}${endpoint}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "X-ASN": token,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    try {
      assert.equal((await post("/load", {}, { Origin: "https://evil.invalid" })).status, 403);
      assert.equal((await post("/load", {}, { "X-ASN": "wrong" })).status, 403);

      const load1 = await post("/load", {});
      assert.equal(load1.status, 200);
      assert.equal(load1.data.hasPrevious, false);

      // Save & conflict check
      const next = structuredClone(load1.data.settings);
      next.limit = 15;
      const saved = await post("/save", { settings: next, revision: load1.data.revision });
      assert.equal(saved.status, 200);
      assert.equal(saved.data.hasPrevious, true);
      assert.equal(loadConfig().limit, 15);
      // Stale revision rejected
      const stale = await post("/save", { settings: next, revision: load1.data.revision });
      assert.equal(stale.status, 409);

      // Restore previous backup
      const restored = await post("/restore", { revision: saved.data.revision });
      assert.equal(restored.status, 200);
      assert.equal(loadConfig().limit, 18);

      // Model discovery returns readable error instead of swallowing it
      const okModels = await post("/models", { app: "codex" });
      assert.equal(okModels.status, 200);
      assert.equal(okModels.data.models[0].id, "gpt-mini");

      const failModels = await post("/models", { app: "antigravity" });
      assert.equal(failModels.status, 422);
      assert.match(failModels.data.error, /未找到 agy/);
    } finally {
      panel.close();
    }
  });

  it("records desensitized recent activity for requested, applied, suggested & changed (capped at 10)", async () => {
    const secretPrompt = "星河修复问题 SECRET_RAW_PROMPT_9911";
    await handleHook("codex", {
      session_id: "22222222-3333-4444-8555-666666666666",
      prompt: secretPrompt,
      turn_id: "act-1",
    });

    const codexLog = readRecentActivity("codex");
    assert.equal(codexLog.length, 1);
    assert.equal(codexLog[0].status, "requested");
    assert.equal(codexLog[0].engine, "host");
    assert.equal(codexLog[0].title, "");
    assert.ok(codexLog[0].time > 0);
    const rawCodexFile = fs.readFileSync(recentActivityPath("codex"), "utf8");
    assert.doesNotMatch(rawCodexFile, /SECRET_RAW_PROMPT_9911/);

    // Antigravity suggested (no local API)
    await applyRename("antigravity", "conv-act-suggest", "星河游记-离线建议", {
      deps: { hasAgyApi: () => false },
    });
    let agyLog = readRecentActivity("antigravity");
    assert.equal(agyLog[0].status, "suggested");
    assert.equal(agyLog[0].title, "星河游记-离线建议");
    assert.equal(agyLog[0].reason, "no_local_api");

    // Antigravity applied then manual edit -> changed
    const conv = {
      id: "conv-act-live",
      metadata: { parentConversationId: "" },
      annotations: { title: "Auto Title" },
    };
    const deps = {
      hasAgyApi: () => true,
      getAgyConversation: async () => structuredClone(conv),
      updateAgyTitle: async (_id, title) => {
        conv.annotations.title = title;
      },
    };
    await applyRename("antigravity", "conv-act-live", "星河游记-首轮改名", { deps });
    conv.annotations.title = "用户手工改名";
    await applyRename("antigravity", "conv-act-live", "星河游记-不应覆盖", { deps });

    agyLog = readRecentActivity("antigravity");
    assert.equal(agyLog[0].status, "changed");
    assert.equal(agyLog[0].reason, "manual_edit");
    assert.equal(agyLog[0].title, "");
    assert.equal(agyLog[1].status, "applied");
    assert.equal(agyLog[1].title, "星河游记-首轮改名");

    // Cap at latest 10 entries
    for (let i = 1; i <= 12; i++) {
      await applyRename("antigravity", `conv-cap-${i}`, `星河游记-记录${i}`, {
        deps: { hasAgyApi: () => false },
      });
    }
    agyLog = readRecentActivity("antigravity");
    assert.equal(agyLog.length, 10);
    assert.equal(agyLog[0].title, "星河游记-记录12");
    assert.equal(agyLog[9].title, "星河游记-记录3");
  });

  it("returns recentActivity in panel /load snapshot and renders history card", async () => {
    await handleHook("codex", {
      session_id: "33333333-4444-4555-8666-777777777777",
      prompt: "星河新增诊断命令",
      turn_id: "panel-t1",
    });
    await applyRename("antigravity", "conv-panel-1", "星河游记-面板验证", {
      deps: { hasAgyApi: () => false },
    });

    const panel = createPanelServer();
    const { origin, token } = await panel.start();
    try {
      const htmlRes = await fetch(`${origin}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /最近命名记录/);

      const res = await fetch(`${origin}/load`, {
        method: "POST",
        headers: {
          Origin: origin,
          "X-ASN": token,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.recentActivity.codex[0].status, "requested");
      assert.equal(data.recentActivity.antigravity[0].status, "suggested");
      assert.equal(data.recentActivity.antigravity[0].title, "星河游记-面板验证");
    } finally {
      panel.close();
    }
  });

  it("executes node hook.mjs doctor CLI and outputs clean secret-free JSON", () => {
    fs.writeFileSync(
      path.join(tmp, "error-codex.json"),
      JSON.stringify({ type: "Error", stage: "test_stage", message: "mock failure", time: 1700000000 }),
      "utf8"
    );
    const out = execFileSync(process.execPath, [path.join(ROOT, "hook.mjs"), "doctor"], {
      env: {
        ...process.env,
        ASN_HOME: tmp,
        ASN_API_KEY: "SUPER_SECRET_API_KEY_DO_NOT_LEAK",
        ANTIGRAVITY_CSRF_TOKEN: "SUPER_SECRET_CSRF_TOKEN_DO_NOT_LEAK",
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.doesNotMatch(out, /SUPER_SECRET_API_KEY_DO_NOT_LEAK/);
    assert.doesNotMatch(out, /SUPER_SECRET_CSRF_TOKEN_DO_NOT_LEAK/);

    const report = JSON.parse(out);
    assert.equal(report.ok, true);
    assert.equal(report.config.ok, true);
    assert.equal(typeof report.clients, "object");
    assert.equal(typeof report.plugins.codex.installed, "boolean");
    assert.equal(typeof report.plugins.antigravity.installed, "boolean");
    assert.equal(typeof report.plugins.opencode.installed, "boolean");
    assert.equal(report.recentErrors.codex.stage, "test_stage");
    assert.equal(report.recentErrors.codex.message, "mock failure");

    // Corrupt config should still output valid JSON with ok: false
    fs.writeFileSync(path.join(tmp, "settings.json"), "{invalid json", "utf8");
    const badOut = execFileSync(process.execPath, [path.join(ROOT, "hook.mjs"), "doctor"], {
      env: { ...process.env, ASN_HOME: tmp },
      encoding: "utf8",
      timeout: 10000,
    });
    const badReport = JSON.parse(badOut);
    assert.equal(badReport.ok, false);
    assert.equal(badReport.config.ok, false);
    assert.ok(badReport.config.error);
  });

  it("keeps packaged plugin bundles in sync and executable", () => {
    for (const app of ["codex", "antigravity"]) {
      const dir = path.join(ROOT, "plugins", app);
      for (const file of ["core.mjs", "clients.mjs", "hook.mjs"]) {
        assert.deepEqual(
          fs.readFileSync(path.join(dir, file)),
          fs.readFileSync(path.join(ROOT, file)),
          `drift detected in plugins/${app}/${file}`
        );
      }
      assert.doesNotMatch(
        fs.readFileSync(path.join(dir, "skills/session-title/SKILL.md"), "utf8"),
        /__HOST__/
      );
      assert.doesNotMatch(
        fs.readFileSync(path.join(dir, "skills/session-settings/panel.mjs"), "utf8"),
        /__HOST__/
      );

      const ev =
        app === "antigravity"
          ? { conversationId: "pkg-conv-1", lastUserInput: "星河重构架构", invocationNum: 0 }
          : { session_id: "11111111-2222-4333-8444-555555555555", prompt: "星河重构架构" };
      const out = execFileSync(process.execPath, [path.join(dir, "hook.mjs"), app], {
        input: JSON.stringify(ev),
        env: { ...process.env, ASN_HOME: tmp, ASN_GENERATING: "" },
        encoding: "utf8",
        timeout: 8000,
      });
      assert.match(out, /星河游记/);
    }
  });

  it("uses scratch --from-file handoff on Antigravity and cleans up the temp file", async () => {
    const artifactDir = path.join(tmp, "agy-artifact");
    const sid = "conv-from-file-1";
    const reply = await handleHook("antigravity", {
      conversationId: sid,
      lastUserInput: "星河修复改名通道",
      invocationNum: 0,
      initialNumSteps: 0,
      artifactDirectoryPath: artifactDir,
    });
    const ctx = reply.injectSteps[0].systemMessage.systemMessage;
    assert.match(ctx, /write_file/);
    assert.match(ctx, /--from-file/);
    const reqMatch = ctx.match(/--request ([0-9a-f]{24})/);
    assert.ok(reqMatch);
    const request = reqMatch[1];

    const titleFile = path.join(artifactDir, "scratch", `asn-title-${request}.txt`);
    fs.mkdirSync(path.dirname(titleFile), { recursive: true });
    fs.writeFileSync(titleFile, "星河游记-文件传参改名\n", "utf8");

    // Reject mismatched filename
    const badFile = path.join(artifactDir, "scratch", "other.txt");
    fs.writeFileSync(badFile, "非法路径\n", "utf8");
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [path.join(ROOT, "hook.mjs"), "rename", "antigravity", "--from-file", badFile, "--sid", sid, "--request", request],
        {
          env: { ...process.env, ASN_HOME: tmp, ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" },
          encoding: "utf8",
        }
      )
    );

    const out = execFileSync(
      process.execPath,
      [path.join(ROOT, "hook.mjs"), "rename", "antigravity", "--from-file", titleFile, "--sid", sid, "--request", request],
      {
        env: { ...process.env, ASN_HOME: tmp, ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" },
        encoding: "utf8",
      }
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.status, "suggested");
    assert.equal(parsed.suggestion, "星河游记-文件传参改名");
    assert.equal(fs.existsSync(titleFile), false);
  });

  it("reads first non-empty line in rename --stdin on non-TTY pipes without waiting for EOF", async () => {
    const child = spawn(
      process.execPath,
      [path.join(ROOT, "hook.mjs"), "rename", "antigravity", "--stdin", "--sid", "conv-pipe-no-eof"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ASN_HOME: tmp, ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" },
      }
    );
    let stdout = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    // Intentionally omit child.stdin.end() to verify non-TTY line-based exit
    child.stdin.write("\n星河游记-无EOF管道\n");
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("rename --stdin hung waiting for EOF on non-TTY pipe"));
      }, 4000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.status, "suggested");
    assert.equal(parsed.suggestion, "星河游记-无EOF管道");
  });

  it("skips real slash commands while allowing prompts starting with Unix file paths", async () => {
    const slashReply = await handleHook("antigravity", {
      conversationId: "conv-slash-1",
      lastUserInput: "/compact",
      invocationNum: 0,
      initialNumSteps: 0,
    });
    assert.deepEqual(slashReply, {});
    assert.equal(fs.existsSync(statePathFor("antigravity", "conv-slash-1")), false);

    const btwReply = await handleHook("antigravity", {
      conversationId: "conv-slash-2",
      lastUserInput: "/btw 这个问题怎么回事",
      invocationNum: 0,
      initialNumSteps: 0,
    });
    assert.deepEqual(btwReply, {});

    const pathReply = await handleHook("antigravity", {
      conversationId: "conv-unix-path-1",
      lastUserInput: "/Users/jkc_mac/.codex/visualizations/2026/12/20/01a29434-0c2b-7f62-ba51-1c4db0a99f9a/Mizar-productization-TODO.md\n读取文件。你认为是否合理。",
      invocationNum: 0,
      initialNumSteps: 0,
    });
    assert.equal(pathReply.injectSteps?.length, 1);
    assert.match(pathReply.injectSteps[0].systemMessage.systemMessage, /rename antigravity/);
  });

  it("renames cleanly on turn 2 via UUID-free --from-file --request and recovers mistyped UUIDs", async () => {
    const artifactDir = path.join(tmp, "agy-turn2");
    const sid = "d41bd3ac-4cf9-4bd6-a955-291d1a314786";
    // Turn 1 skipped by slash command -> no state recorded
    assert.deepEqual(
      await handleHook("antigravity", {
        conversationId: sid,
        lastUserInput: "/plan",
        invocationNum: 0,
        initialNumSteps: 0,
        artifactDirectoryPath: artifactDir,
      }),
      {}
    );

    // Turn 2 triggers with initialNumSteps > 0 and emits UUID-free shell command
    const reply = await handleHook("antigravity", {
      conversationId: sid,
      lastUserInput: "星河修订产品化待办",
      invocationNum: 0,
      initialNumSteps: 21,
      artifactDirectoryPath: artifactDir,
    });
    const ctx = reply.injectSteps[0].systemMessage.systemMessage;
    const reqMatch = ctx.match(/rename antigravity --from-file --request ([0-9a-f]{24})/);
    assert.ok(reqMatch, `expected UUID-free rename command, got: ${ctx}`);
    assert.doesNotMatch(ctx, /--from-file '.*' --sid/);
    const request = reqMatch[1];

    const titleFile = path.join(artifactDir, "scratch", `asn-title-${request}.txt`);
    fs.mkdirSync(path.dirname(titleFile), { recursive: true });
    fs.writeFileSync(titleFile, "星河游记-第二轮改名\n", "utf8");

    // 1. UUID-free invocation resolves sid from ANTIGRAVITY_CONVERSATION_ID and titleFile from state
    const out1 = execFileSync(
      process.execPath,
      [path.join(ROOT, "hook.mjs"), "rename", "antigravity", "--from-file", "--request", request],
      {
        env: {
          ...process.env,
          ASN_HOME: tmp,
          ANTIGRAVITY_CONVERSATION_ID: sid,
          ANTIGRAVITY_LS_ADDRESS: "",
          ANTIGRAVITY_CSRF_TOKEN: "",
        },
        encoding: "utf8",
      }
    );
    const parsed1 = JSON.parse(out1.trim());
    assert.equal(parsed1.status, "suggested");
    assert.equal(parsed1.suggestion, "星河游记-第二轮改名");
    assert.equal(fs.existsSync(titleFile), false);

    // 2. Also recovers if caller explicitly passed a mistyped UUID while env SID matches request
    saveConfig({ ...cloneDefaults(), frequency: "dynamic" });
    const reply2 = await handleHook("antigravity", {
      conversationId: sid,
      lastUserInput: "星河再次触发",
      invocationNum: 0,
      initialNumSteps: 30,
      artifactDirectoryPath: artifactDir,
    });
    const req2 = reply2.injectSteps[0].systemMessage.systemMessage.match(/--request ([0-9a-f]{24})/)[1];
    const titleFile2 = path.join(artifactDir, "scratch", `asn-title-${req2}.txt`);
    fs.writeFileSync(titleFile2, "星河游记-纠偏改名\n", "utf8");

    const mistypedSid = "d41bd3ac-4cf9-4bd6-a955-1c4db0a99f9a";
    const mistypedPath = path.join(tmp, mistypedSid, "scratch", `asn-title-${req2}.txt`);
    const out2 = execFileSync(
      process.execPath,
      [
        path.join(ROOT, "hook.mjs"),
        "rename",
        "antigravity",
        "--from-file",
        mistypedPath,
        "--sid",
        mistypedSid,
        "--request",
        req2,
      ],
      {
        env: {
          ...process.env,
          ASN_HOME: tmp,
          ANTIGRAVITY_CONVERSATION_ID: sid,
          ANTIGRAVITY_LS_ADDRESS: "",
          ANTIGRAVITY_CSRF_TOKEN: "",
        },
        encoding: "utf8",
      }
    );
    const parsed2 = JSON.parse(out2.trim());
    assert.equal(parsed2.status, "suggested");
    assert.equal(parsed2.suggestion, "星河游记-纠偏改名");
    assert.equal(fs.existsSync(titleFile2), false);
  });

  it("does not hook Antigravity side questions or subagents", async () => {
    saveConfig({ ...cloneDefaults(), frequency: "dynamic" });

    // 1. Side question detected via GetConversation 404 (CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION)
    const sideSid = "f5484326-efa5-4b29-af80-1c0f3e471b0e";
    let sideCalls = 0;
    const sideDeps = {
      hasAgyApi: () => true,
      getAgyConversation: async () => {
        sideCalls++;
        const err = new Error("Antigravity ConversationService/GetConversation 返回 HTTP 404");
        err.status = 404;
        err.code = "not_found";
        err.detail =
          "not_found: conversation not found: trajectory has type CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION: trajectory is not a conversation";
        throw err;
      },
    };
    assert.deepEqual(
      await handleHook(
        "antigravity",
        { conversationId: sideSid, lastUserInput: "侧对话测试", invocationNum: 0, initialNumSteps: 33 },
        sideDeps
      ),
      {}
    );
    // Subsequent turns short-circuit from cached skipped state without another RPC call
    assert.deepEqual(
      await handleHook(
        "antigravity",
        { conversationId: sideSid, lastUserInput: "侧对话第二轮", invocationNum: 0, initialNumSteps: 40 },
        sideDeps
      ),
      {}
    );
    assert.equal(sideCalls, 1);
    const directSide = await applyRename("antigravity", sideSid, "星河-侧对话", { deps: sideDeps });
    assert.equal(directSide.status, "skipped");
    assert.equal(directSide.reason, "not_a_conversation");

    // 2. Subagent detected in 0ms via ANTIGRAVITY_ROOT_CONVERSATION_ID !== ANTIGRAVITY_CONVERSATION_ID
    const subSidEnv = "sub-conv-env-1";
    assert.deepEqual(
      await handleHook(
        "antigravity",
        { conversationId: subSidEnv, lastUserInput: "子代理任务", invocationNum: 0, initialNumSteps: 0 },
        {
          env: {
            ANTIGRAVITY_CONVERSATION_ID: subSidEnv,
            ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-conv-1",
          },
        }
      ),
      {}
    );

    // 3. Subagent detected via GetConversation metadata.parentConversationId / rootConversationId
    const subSidApi = "sub-conv-api-1";
    assert.deepEqual(
      await handleHook(
        "antigravity",
        { conversationId: subSidApi, lastUserInput: "子代理任务二", invocationNum: 0, initialNumSteps: 0 },
        {
          hasAgyApi: () => true,
          getAgyConversation: async () => ({
            id: subSidApi,
            metadata: { parentConversationId: "parent-conv-1", rootConversationId: "root-conv-1" },
          }),
        }
      ),
      {}
    );
    assert.equal(JSON.parse(fs.readFileSync(statePathFor("antigravity", subSidApi), "utf8")).reason, "subagent");
  });

  it("includes Plan Mode read-only fallback guidance in Antigravity host file-handoff prompt", async () => {
    const reply = await handleHook("antigravity", {
      conversationId: "conv-plan-mode-hint-1",
      lastUserInput: "检查一下当前插件状态",
      invocationNum: 0,
      initialNumSteps: 0,
      artifactDirectoryPath: path.join(tmp, "plan-mode-artifact"),
    });
    const ctx = reply.injectSteps[0].systemMessage.systemMessage;
    assert.match(ctx, /Plan Mode/);
    assert.match(ctx, /write_file/);
    assert.match(ctx, /建议标题/);
  });

  it("ignores EPERM errors when removing temporary directories", async () => {
    const { removeTempDir } = await import("../clients.mjs");
    const orig = fs.rmSync;
    fs.rmSync = () => {
      const err = new Error("EPERM: simulated lock");
      err.code = "EPERM";
      throw err;
    };
    try {
      assert.doesNotThrow(() => removeTempDir(path.join(tmp, "locked-temp-dir")));
    } finally {
      fs.rmSync = orig;
    }
  });

  it("hands off Antigravity generated titles via --from-state when hook lacks local API env", async () => {
    const savedCfg = loadConfig();
    saveConfig({ ...savedCfg, platforms: { ...savedCfg.platforms, antigravity: "local" } });
    const sid = "conv-from-state-1";
    let updatedTitle = "";
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body || "{}");
      res.setHeader("Content-Type", "application/json");
      if (req.url.endsWith("/GetConversation")) {
        res.end(
          JSON.stringify({
            id: payload.conversationId,
            metadata: { parentConversationId: "", rootConversationId: payload.conversationId },
            annotations: { title: "New chat" },
          })
        );
        return;
      }
      if (req.url.endsWith("/UpdateConversation")) {
        updatedTitle = payload.annotations?.title || "";
        res.end(JSON.stringify({}));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const reply = await handleHook(
        "antigravity",
        {
          conversationId: sid,
          lastUserInput: "星河修复侧栏自动改名",
          invocationNum: 0,
          initialNumSteps: 0,
        },
        { hasAgyApi: () => false }
      );
      const ctx = reply.injectSteps[0].systemMessage.systemMessage;
      assert.match(ctx, /rename antigravity --from-state --request ([0-9a-f]{24})/);
      assert.doesNotMatch(ctx, /write_file/);
      const request = ctx.match(/--request ([0-9a-f]{24})/)[1];
      const state = JSON.parse(fs.readFileSync(statePathFor("antigravity", sid), "utf8"));
      assert.equal(state.request, request);
      assert.ok(state.pendingTitle);

      const out = await new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [path.join(ROOT, "hook.mjs"), "rename", "antigravity", "--from-state", "--request", request],
          {
            env: {
              ...process.env,
              ASN_HOME: tmp,
              ANTIGRAVITY_CONVERSATION_ID: sid,
              ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
              ANTIGRAVITY_CSRF_TOKEN: "test-csrf",
            },
            encoding: "utf8",
          },
          (err, stdout, stderr) =>
            err ? reject(new Error(`${err.message}\nstdout=${stdout}\nstderr=${stderr}`)) : resolve(stdout)
        );
      });
      const parsed = JSON.parse(out.trim());
      assert.equal(parsed.status, "applied");
      assert.equal(parsed.title, state.pendingTitle);
      assert.equal(updatedTitle, state.pendingTitle);
      const finalState = JSON.parse(fs.readFileSync(statePathFor("antigravity", sid), "utf8"));
      assert.equal(finalState.status, "applied");
      assert.equal(finalState.title, state.pendingTitle);
    } finally {
      server.close();
      saveConfig(savedCfg);
    }
  });

  it("pauses naming when configured settings disappear instead of falling back to host", async () => {
    saveConfig({ ...cloneDefaults(), platforms: { antigravity: "client" }, overrides: { antigravity: { model: "gemini-4-hydrogen-low" } } });
    fs.rmSync(path.join(tmp, "settings.json"), { force: true });
    const reply = await handleHook("antigravity", {
      conversationId: "conv-missing-cfg-1",
      lastUserInput: "星河排查配置丢失",
      invocationNum: 0,
      initialNumSteps: 0,
    });
    assert.deepEqual(reply, {});
    const errLog = JSON.parse(fs.readFileSync(path.join(tmp, "error-antigravity.json"), "utf8"));
    assert.equal(errLog.stage, "config");
  });

  it("enforces disable switch and TTL on pending handoff, supports Route A retry and strict_silent", async () => {
    // 1. strict_silent: true records suggested without injecting any command
    saveConfig({
      ...cloneDefaults(),
      platforms: { antigravity: "local" },
      overrides: { antigravity: { strict_silent: true } },
    });
    const silentReply = await handleHook(
      "antigravity",
      { conversationId: "conv-strict-silent-1", lastUserInput: "星河严格静默验证", invocationNum: 0 },
      { hasAgyApi: () => false }
    );
    assert.deepEqual(silentReply, {});
    assert.equal(JSON.parse(fs.readFileSync(statePathFor("antigravity", "conv-strict-silent-1"), "utf8")).status, "suggested");

    // 2. Route A (strict_silent: false): unapplied handoff retries on turn 2 without re-calling generate
    saveConfig({
      ...cloneDefaults(),
      platforms: { antigravity: "client" },
      overrides: { antigravity: { model: "gemini-4-hydrogen-low", strict_silent: false } },
    });
    let genCalls = 0;
    const mockGen = async () => {
      genCalls++;
      return "星河游记-客户端低档拟题";
    };
    const r1 = await handleHook(
      "antigravity",
      { conversationId: "conv-route-a-1", lastUserInput: "星河第一轮", invocationNum: 0, initialNumSteps: 0 },
      { hasAgyApi: () => false, generate: mockGen }
    );
    const ctx1 = r1.injectSteps[0].systemMessage.systemMessage;
    assert.match(ctx1, /指定模型/);
    const req1 = ctx1.match(/--request ([0-9a-f]{24})/)[1];
    assert.equal(genCalls, 1);

    // Turn 2 with different turn key reuses pendingTitle & request without calling mockGen again
    const r2 = await handleHook(
      "antigravity",
      { conversationId: "conv-route-a-1", lastUserInput: "星河第二轮追问", invocationNum: 0, initialNumSteps: 2 },
      { hasAgyApi: () => false, generate: mockGen }
    );
    assert.equal(genCalls, 1);
    assert.match(r2.injectSteps[0].systemMessage.systemMessage, new RegExp(`--request ${req1}`));

    // Disabling plugin cancels pending request on applyRename
    saveConfig({ ...loadConfig(), enabled: false });
    const disabledRes = await applyRename("antigravity", "conv-route-a-1", "星河游记-客户端低档拟题", {
      request: req1,
      deps: {
        hasAgyApi: () => true,
        getAgyConversation: async () => ({ id: "conv-route-a-1", metadata: {}, annotations: { title: "New" } }),
        updateAgyTitle: async () => {
          throw new Error("should not update when disabled");
        },
      },
    });
    assert.equal(disabledRes.status, "skipped");
    assert.equal(disabledRes.reason, "disabled");

    // Re-enable and simulate expired TTL
    saveConfig({ ...loadConfig(), enabled: true });
    const stPath = statePathFor("antigravity", "conv-route-a-1");
    const st = JSON.parse(fs.readFileSync(stPath, "utf8"));
    st.createdAt = Date.now() - 31 * 60 * 1000;
    fs.writeFileSync(stPath, JSON.stringify(st));
    const expiredRes = await applyRename("antigravity", "conv-route-a-1", "星河游记-客户端低档拟题", {
      request: req1,
      deps: { hasAgyApi: () => true },
    });
    assert.equal(expiredRes.status, "skipped");
    assert.equal(expiredRes.reason, "stale_request");

    // Unquotable Windows path with '!' must never emit 'node null rename'
    if (process.platform === "win32") {
      const bangReply = await handleHook(
        "antigravity",
        { conversationId: "conv-bang-path-1", lastUserInput: "星河特殊路径", invocationNum: 0 },
        { hasAgyApi: () => false, generate: mockGen, scriptPath: "C:\\dir!bad\\hook.mjs" }
      );
      assert.doesNotMatch(JSON.stringify(bangReply), /node null rename/);
    }
  });

  it("keeps --from-file temp file intact when session lock is busy", async () => {
    saveConfig({ ...cloneDefaults(), platforms: { antigravity: "host" } });
    const artifactDir = path.join(tmp, "busy-artifact");
    const sid = "conv-busy-file-1";
    const reply = await handleHook("antigravity", {
      conversationId: sid,
      lastUserInput: "星河忙锁保留文件",
      invocationNum: 0,
      initialNumSteps: 0,
      artifactDirectoryPath: artifactDir,
    });
    const req = reply.injectSteps[0].systemMessage.systemMessage.match(/--request ([0-9a-f]{24})/)[1];
    const titleFile = path.join(artifactDir, "scratch", `asn-title-${req}.txt`);
    fs.mkdirSync(path.dirname(titleFile), { recursive: true });
    fs.writeFileSync(titleFile, "星河游记-忙锁测试\n", "utf8");

    const lockPath = statePathFor("antigravity", sid).replace(/\.json$/, ".lock");
    fs.writeFileSync(lockPath, "");
    try {
      const out = execFileSync(
        process.execPath,
        [path.join(ROOT, "hook.mjs"), "rename", "antigravity", "--from-file", "--request", req],
        {
          env: {
            ...process.env,
            ASN_HOME: tmp,
            ANTIGRAVITY_CONVERSATION_ID: sid,
            ANTIGRAVITY_LS_ADDRESS: "",
            ANTIGRAVITY_CSRF_TOKEN: "",
          },
          encoding: "utf8",
        }
      );
      const parsed = JSON.parse(out.trim());
      assert.equal(parsed.status, "skipped");
      assert.equal(parsed.reason, "busy");
      assert.equal(fs.existsSync(titleFile), true);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });

  it("splits Codex RPC into separate read and write sessions around model generation", async () => {
    const sid = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const thread = { createdAt: 9999999999, name: "initial" };
    let rpcSessions = 0;
    let inRpcDuringGen = false;
    let activeRpc = false;
    const withCodexRpc = async (fn) => {
      rpcSessions++;
      activeRpc = true;
      try {
        return await fn(async (method, params) => {
          if (method === "thread/read") return { thread: { ...thread } };
          if (method === "thread/name/set") {
            thread.name = params.name;
            return {};
          }
          throw new Error("unexpected " + method);
        });
      } finally {
        activeRpc = false;
      }
    };
    saveConfig({ ...cloneDefaults(), engine: "local", frequency: "once" });
    await handleHook(
      "codex",
      { session_id: sid, prompt: "《星河游记》拆连验证", turn_id: "split-1" },
      {
        withCodexRpc,
        waitBackoffMs: [0],
        generate: async () => {
          inRpcDuringGen = activeRpc;
          return "星河游记-拆连验证";
        },
      }
    );
    assert.equal(rpcSessions, 2);
    assert.equal(inRpcDuringGen, false);
    assert.equal(thread.name, "星河游记-拆连验证");
  });
});
