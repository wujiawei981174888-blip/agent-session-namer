import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseOpencodeNdjson } from "../clients.mjs";
import { cloneDefaults, saveConfig } from "../core.mjs";
import { applyRename, readRecentActivity, statePathFor } from "../hook.mjs";
import { buildOpenCodeTitleSystemPrompt, createOpenCodePlugin } from "../opencode-plugin.mjs";
import { installLocal } from "../scripts/install-local.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("OpenCode adapter, native plugin, rename & packaging", () => {
  let tmp;
  const origHome = process.env.ASN_HOME;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asn-opencode-test-"));
    process.env.ASN_HOME = tmp;
    saveConfig({
      ...cloneDefaults(),
      aliases: { "agent-session-namer": "会话命名助手", 星河: "星河游记" },
    });
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.ASN_HOME;
    else process.env.ASN_HOME = origHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("parses opencode run --format json NDJSON output cleanly", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start", sessionID: "ses_1" }),
      JSON.stringify({ type: "text", part: { type: "text", text: "agent-session-namer | " } }),
      JSON.stringify({ type: "text", part: { type: "text", text: "适配OpenCode" } }),
      JSON.stringify({ type: "step_finish", reason: "stop" }),
    ].join("\n");
    assert.equal(parseOpencodeNdjson(ndjson), "agent-session-namer | 适配OpenCode");

    // Plain text fallback strips `> build · ...` banner lines
    assert.equal(
      parseOpencodeNdjson("> build · deepseek-v4.1-flash-free\nagent-session-namer | 适配OpenCode"),
      "agent-session-namer | 适配OpenCode"
    );
  });

  it("renames OpenCode sessions, skips subagents, and protects manual edits", async () => {
    const session = { id: "ses_demo_1", title: "New session", parentID: null };
    const updates = [];
    const deps = {
      getOpencodeSession: async () => ({ ...session }),
      updateOpencodeTitle: async (_sid, title) => {
        session.title = title;
        updates.push(title);
      },
    };

    const r1 = await applyRename("opencode", "ses_demo_1", "星河游记-优化路由", { deps });
    assert.equal(r1.status, "applied");
    assert.equal(session.title, "星河游记-优化路由");

    // Manual edit protection
    session.title = "用户手改标题";
    const r2 = await applyRename("opencode", "ses_demo_1", "星河游记-新标题", { deps });
    assert.equal(r2.status, "changed");
    assert.equal(session.title, "用户手改标题");
    assert.deepEqual(updates, ["星河游记-优化路由"]);

    // Subagent session must be skipped
    session.parentID = "ses_parent";
    const r3 = await applyRename("opencode", "ses_demo_1", "星河游记-子代理", { force: true, deps });
    assert.equal(r3.status, "skipped");
    assert.equal(r3.reason, "subagent");
  });

  it("wires OpenCode v2 title/prompt hooks in host mode and local independent mode", async () => {
    const hooks = {};
    let eventHandler = null;
    const session = {
      id: "ses_v2_1",
      title: "",
      parentID: null,
      location: { directory: "/Users/dev/Code/agent-session-namer" },
    };
    const updatedTitles = [];

    const ctx = {
      location: { directory: "/Users/dev/Code/agent-session-namer" },
      session: {
        hook: async (name, fn) => {
          hooks[name] = fn;
        },
        get: async () => ({ data: { ...session } }),
        update: async ({ title }) => {
          session.title = title;
          updatedTitles.push(title);
        },
      },
      event: {
        subscribe: async (fn) => {
          eventHandler = fn;
        },
      },
    };

    const plugin = createOpenCodePlugin();
    await plugin.setup(ctx);
    assert.equal(typeof hooks.title, "function");
    assert.equal(typeof hooks.prompt, "function");

    // 1. Default `host` mode: `prompt` caches text/cwd, `title` mutates `e.system` in-place
    await hooks.prompt({
      sessionID: "ses_v2_1",
      messageID: "msg_1",
      prompt: { text: "优化 OpenCode 插件加载速度" },
    });
    const titleEvent = {
      sessionID: "ses_v2_1",
      system: [{ type: "text", text: "default opencode prompt" }],
      messages: [{ role: "user", content: "优化 OpenCode 插件加载速度" }],
    };
    await hooks.title(titleEvent);
    assert.equal(titleEvent.system.length, 1);
    assert.match(titleEvent.system[0].text, /会话命名助手/);
    assert.match(titleEvent.system[0].text, /\{project\}-\{task\}/);

    // Event telemetry records applied title when OpenCode updates session
    await eventHandler({
      type: "session.updated",
      data: { sessionID: "ses_v2_1", title: "会话命名助手-优化插件加载" },
    });
    const state = JSON.parse(fs.readFileSync(statePathFor("opencode", "ses_v2_1"), "utf8"));
    assert.equal(state.status, "applied");
    assert.equal(state.title, "会话命名助手-优化插件加载");
    assert.equal(readRecentActivity("opencode")[0].title, "会话命名助手-优化插件加载");

    // 2. Independent `local` mode updates sidebar asynchronously via ctx.session.update
    saveConfig({
      ...cloneDefaults(),
      platforms: { opencode: "local" },
      aliases: { 星河: "星河游记" },
    });
    await hooks.prompt({
      sessionID: "ses_v2_2",
      messageID: "msg_2",
      prompt: { text: "《星河游记》重构本地状态管理" },
    });
    // Wait briefly for detached promise inside prompt hook
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(updatedTitles.at(-1), "星河游记-重构本地状态管理");
  });

  it("uses the v1 SDK for chat events and rechecks before even the first write", async () => {
    saveConfig({ ...cloneDefaults(), engine: "local", frequency: "dynamic" });
    let title = "Auto", reads = 0, writes = 0;
    const hooks = await createOpenCodePlugin().server({ directory: tmp, client: { session: {
      get: async ({ path }) => {
        reads++;
        if (path.id === "ses_race" && reads === 2) title = "手动";
        return { data: { id: path.id, title } };
      },
      update: async ({ path, body }) => {
        writes++;
        title = body.title;
        return { data: { id: path.id, title } };
      },
    } } });
    const submit = async (sessionID, messageID) => {
      await hooks["chat.message"]({ sessionID, messageID }, {
        parts: [{ type: "text", text: "《星河游记》修复地图" }],
      });
      await new Promise(resolve => setImmediate(resolve));
    };
    await submit("ses_race", "m1");
    assert.equal(title, "手动");
    assert.equal(writes, 0);
    await submit("ses_main", "m2");
    assert.equal(title, "星河游记-修复地图");
    title = "用户改名";
    await submit("ses_main", "m3");
    assert.equal(title, "用户改名");
    assert.equal(writes, 1);
    saveConfig(cloneDefaults());
    const output = { system: ["Check the title field of this file"] };
    await hooks["experimental.chat.system.transform"]({}, output);
    assert.equal(output.system[0], "Check the title field of this file");
    output.system = ["You are a title generator"];
    await hooks["experimental.chat.system.transform"]({}, output);
    assert.match(output.system[0], /OpenCode 会话/);
  });

  it("refuses conflicting skills and modified installs without removing unrelated files", () => {
    const install = homeDir => installLocal({
      homeDir, buildFn: () => {}, targets: ["opencode"], findOpencodeFn: () => "opencode",
    });
    const folder = path.join(tmp, ".config/opencode/skills/session-title");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "custom");
    assert.equal(install(tmp).ok, false);
    assert.equal(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8"), "custom");
    assert.equal(fs.existsSync(path.join(tmp, ".config/opencode/plugins")), false);
    const other = path.join(tmp, "other");
    assert.equal(install(other).ok, true);
    const dest = path.join(other, ".config/opencode/skills/session-title");
    fs.writeFileSync(path.join(dest, "notes"), "keep");
    assert.equal(install(other).results.opencode.status, "refreshed");
    assert.equal(fs.readFileSync(path.join(dest, "notes"), "utf8"), "keep");
    fs.writeFileSync(path.join(dest, "SKILL.md"), "edited");
    assert.equal(install(other).ok, false);
    assert.equal(fs.readFileSync(path.join(dest, "SKILL.md"), "utf8"), "edited");
  });

  it("keeps plugins/opencode bundle in sync and installLocal installs into isolated homeDir", () => {
    const dir = path.join(ROOT, "plugins", "opencode");
    const lib = path.join(dir, "agent-session-namer");
    for (const file of ["core.mjs", "clients.mjs", "hook.mjs", "opencode-plugin.mjs"]) {
      assert.deepEqual(
        fs.readFileSync(path.join(lib, file)),
        fs.readFileSync(path.join(ROOT, file)),
        `drift detected in plugins/opencode/agent-session-namer/${file}`
      );
    }
    assert.match(
      fs.readFileSync(path.join(dir, "agent-session-namer.js"), "utf8"),
      /\.\/agent-session-namer\/opencode-plugin\.mjs/
    );

    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "asn-oc-home-"));
    try {
      const res = installLocal({
        buildFn: () => {},
        findOpencodeFn: () => "/opt/homebrew/bin/opencode",
        targets: ["opencode"],
        homeDir: fakeHome,
      });
      assert.equal(res.ok, true);
      assert.equal(res.results.opencode.status, "installed");
      assert.equal(
        fs.existsSync(path.join(fakeHome, ".config/opencode/plugins/agent-session-namer.js")),
        true
      );
      assert.equal(
        fs.existsSync(path.join(fakeHome, ".config/opencode/skills/session-settings/panel.mjs")),
        true
      );
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("builds concise OpenCode title prompt with folder hint", () => {
    const prompt = buildOpenCodeTitleSystemPrompt(
      cloneDefaults(),
      "修复登录态刷新",
      "/Users/dev/Code/demo-app"
    );
    assert.match(prompt, /demo-app/);
    assert.match(prompt, /\{project\}-\{task\}/);
  });

  it("skips slash commands and subagents in OpenCode title/prompt hooks and enforces dryRun preflight", async () => {
    saveConfig({ ...cloneDefaults(), platforms: { opencode: "host" } });
    const hooks = {};
    const sessions = {
      ses_slash: { id: "ses_slash", title: "", location: { directory: tmp } },
      ses_sub: { id: "ses_sub", parentID: "ses_root", title: "", location: { directory: tmp } },
    };
    const plugin = createOpenCodePlugin();
    await plugin.setup({
      location: { directory: tmp },
      session: {
        hook: async (name, fn) => {
          hooks[name] = fn;
        },
        get: async ({ sessionID }) => ({ data: sessions[sessionID] }),
        update: async () => {},
      },
    });

    const slashEvent = {
      sessionID: "ses_slash",
      messages: [{ role: "user", content: "/compact" }],
      system: [{ type: "text", text: "original" }],
    };
    await hooks.title(slashEvent);
    assert.equal(slashEvent.system[0].text, "original");
    assert.equal(fs.existsSync(statePathFor("opencode", "ses_slash")), false);

    const subEvent = {
      sessionID: "ses_sub",
      messages: [{ role: "user", content: "子会话任务" }],
      system: [{ type: "text", text: "original" }],
    };
    await hooks.title(subEvent);
    assert.equal(subEvent.system[0].text, "original");
    assert.equal(fs.existsSync(statePathFor("opencode", "ses_sub")), false);

    // dryRun must detect local modifications just like real install
    const dryHome = fs.mkdtempSync(path.join(os.tmpdir(), "asn-oc-dry-"));
    try {
      const first = installLocal({
        buildFn: () => {},
        findOpencodeFn: () => "opencode",
        targets: ["opencode"],
        homeDir: dryHome,
      });
      assert.equal(first.ok, true);
      fs.writeFileSync(
        path.join(dryHome, ".config/opencode/plugins/agent-session-namer/clients.mjs"),
        "// modified locally"
      );
      const dryCheck = installLocal({
        buildFn: () => {},
        findOpencodeFn: () => "opencode",
        targets: ["opencode"],
        homeDir: dryHome,
        dryRun: true,
      });
      assert.equal(dryCheck.ok, false);
      assert.equal(dryCheck.results.opencode.status, "failed");
    } finally {
      fs.rmSync(dryHome, { recursive: true, force: true });
    }
  });
});
