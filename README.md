# Agent Session Namer · 会话命名助手

Configurable session titles for desktop AI coding assistants — Codex, Antigravity, OpenCode, MiniMax, WorkBuddy and ZCode. Node.js 20+, no third-party runtime dependencies. Titles follow the host session's own model by default; the plugin never swaps your chat model, writes to client databases, or requires an `AGENTS.md` in your project. Install from the Codex plugin marketplace: `codex plugin marketplace add wujiawei981174888-blip/agent-session-namer`

为 Codex、Antigravity、OpenCode、MiniMax、WorkBuddy 和 ZCode 生成会话标题。3.2 采用 Node.js 20+，没有第三方运行时依赖。MiniMax 桌面版和 CLI 分别打包，共用一套命名偏好。

默认跟随宿主的会话模型或原生标题流程。例如任务是「《星河游记》修复地图缩放」，模板 `{project}-{task}` 可生成「星河游记-修复地图缩放」。插件不更换聊天模型，不写入客户端数据库，不要求项目添加 `AGENTS.md`。

## 安装

先确保客户端能从 PATH 启动 `node`。仓库已包含构建好的插件。按下表选择一端，安装后在宿主中检查启用状态和 Hook 权限。

| 客户端 | 安装入口 | 标题去向 |
| --- | --- | --- |
| Codex | [插件市场](.agents/plugins/marketplace.json) 或 `npm run install:local -- --only codex` | 通过 app-server 读写当前线程。跟随模式需要宿主允许执行命令并独立传入标题 |
| Antigravity | [插件目录](plugins/antigravity) 或 `npm run install:local -- --only antigravity` | 本地 ConversationService 可用时写回，否则给出建议 |
| OpenCode | `npm run install:local -- --only opencode`，重启客户端 | v2 用原生 title / prompt 钩子。1.x 通过插件 SDK 读取和更新会话，跟随模式仅在宿主提供匹配的标题提示时生效 |
| MiniMax 桌面 | [桌面市场](.minimax-plugin/marketplace.json) 或 [桌面目录](plugins/agent-session-namer) | 提供标题建议 |
| MiniMax CLI | [兼容市场](.claude-plugin/marketplace.json) 或 [CLI 目录](plugins/minimax-cli) | 需支持插件和 UserPromptSubmit 的版本，提供建议 |
| WorkBuddy | [CodeBuddy 市场](.codebuddy-plugin/marketplace.json) 或 [插件目录](plugins/workbuddy) | 提供标题建议 |
| ZCode | [ZCode 市场](.zcode-plugin/marketplace.json) 或 [插件目录](plugins/zcode) | 通过 additionalContext 提醒，独立生成的建议可在设置页最近记录中查看 |

后三端按各自的插件管理器导入市场或目录。宿主没有插件入口时，可从源码打开设置和试写，无法自动接收会话事件。

Codex 也可以直接从 GitHub 安装。

```sh
codex plugin marketplace add wujiawei981174888-blip/agent-session-namer
codex plugin add agent-session-namer@session-namer
```

在 Codex 的 Hooks 中审核 `UserPromptSubmit`。更新后若出现变更提示，请重新审核。卸载使用 `codex plugin remove agent-session-namer@session-namer`。

源码目录下直接运行 `npm run install:local` 会尝试安装或刷新已检测到的 Codex、Antigravity 和 OpenCode。可加 `-- --dry-run` 预览目标。已有同名 Codex 市场指向其他来源时会停止该端安装。OpenCode 安装器先检查 `~/.config/opencode/plugins` 和 `skills` 中的目标。遇到无安装记录的同名目录、旧版 .mjs 入口、链接或已修改的受管文件时会保留原件并报告冲突。先核实并备份冲突项，避免直接覆盖。

## 选择命名模型

在会话中要求「用 session-settings 打开会话命名设置」，也可在仓库根目录运行 `node panel.mjs`。只输出本机链接可加 `--link`。面板仅监听回环地址，请勿分享含访问令牌的链接。

1. 选中某个客户端，点击 **读取可选模型**。在 **全局默认** 页点击 **读取六端模型** 可一次查询六端。打开、切换、刷新和保存均不会主动查询名单，也没有模型轮询。
2. 选择 **跟随当前会话模型** 或一个明确的命名模型。全局页里的每个下拉框也只改变对应客户端。没有读到原模型时仍保留已保存的值。可在独立设置中手填客户端认可的模型 ID。
3. 启用 **独立设置** 调整模板、语言、长度、风格、附加提示词、频率与手改保护。项目别名全局共用，可把仓库名或关键词映射为正式名称。模板必须含一个 `{task}`，可加入 `{project}` 和 `{app}`。
4. 保存后下次触发生效。自动预览使用本地示例或离线规则。主动点击在线试写会发送示例并可能消耗额度。最后一个页面断开后，服务约 8 至 9 秒退出，刷新和其他活动标签页会保留连接。

| 引擎 | 行为 |
| --- | --- |
| `host` | 让宿主拟题。Codex、Antigravity 的固定改名命令从独立标准输入读取标题。工具不支持时仅建议，不把标题拼入 shell 命令。OpenCode 的原生标题模型及时机由宿主决定 |
| `client` | 单独使用所选客户端模型。Codex 用临时 exec，Antigravity 用 print，OpenCode 用 run。1.x 不传不支持的 archived 参数，可能留下命名会话 |
| `api` | 通过 OpenAI 兼容的 Chat Completions 生成，使用 HTTPS 或环回 HTTP。配置中只写密钥环境变量名 |
| `local` | 按首句、项目名和别名离线生成，无模型调用 |

MiniMax 合并 CLI 提供商和桌面配置中的模型，独立调用需要 mcode exec 支持对应模型。WorkBuddy 读取内置 CLI 的支持项，独立调用 print。ZCode 读取本地提供商和套餐目录，调用 workspace/generateText 并核对返回的模型。OpenCode 优先查询 models，失败时仅尝试读取本机 opencode.json 显式配置的模型。能列出模型不代表有推理权限。

## 保护、迁移与排查

- 默认 `once` 仅处理首次明确任务。`dynamic` 按宿主事件重复拟题。插件记录最近成功写入的标题，在生成期间复查侧栏。启用 `protect` 后发现手动修改会停手。首次写入前缺少比较基准，宿主自行改名也不受插件锁控制。
- 独立模型和 API 会发送截断后的当前任务及项目线索，可能产生费用。不要在任务或自定义提示词中放入密钥。状态目录包含标题、诊断和配置备份，分享日志前请核对隐私内容。
- 配置默认位于 `~/.agent-session-namer-plugin/settings.json`，可用 `ASN_HOME` 隔离。参见 [配置示例](settings.example.json)。读取 2.x 文件时只在内存迁移。首次覆盖已有文件前保留 `settings.pre-upgrade.json`，面板另存 `settings.previous.json` 用于回滚。未知平台、独立字段与禁用项会保留。
- `node hook.mjs doctor` 检查配置、客户端路径、部分安装位置和最近活动。诊断不发起推理。详情见 [Windows 回归与验收边界](TESTING.md)。

修改根目录源码后执行 `npm run build` 和 `npm test`。插件目录由 `build.mjs` 生成。项目采用 [GPL-3.0-only](LICENSE)。
