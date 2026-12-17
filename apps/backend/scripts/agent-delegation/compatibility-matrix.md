# Agent 委派 ACP / 模型兼容性矩阵

> 这是 human-ogp.1 Spike 的证据表。未实测保持“未验证”；ACP 可连通不等于模型、权限或文件范围合格。

## 本机入口盘点（2026-11-27）

| 候选 | ACP 启动入口 | 本机状态 | 模型/认证状态 | 结论 |
|---|---|---|---|---|
| OpenCode | `opencode acp` | curl 安装的 CLI 2.4.2（`~/.opencode/bin/opencode`）；生产 ACP profile 的 initialize/session/new 通过 | 用户 2026-12-02 反馈 OpenCode 功能回测无问题；本表尚未收到具体 Job/权限证据 | 已接入通用 Host；MCP/Skills 调用与权限细节仍需按实际回测记录补充 |
| Codex | 官方 `@agentclientprotocol/codex-acp@2.12.1` | `codex` CLI 存在；已接入共享 Host，读取本机适配器版本。2.12.1 为测试版本，未锁定；会话须确认 read-only | 用户显式提供 `/Users/zhou/.codex` 后空会话创建成功；未发 prompt | ACP initialize/session/new 真人验证通过；只读权限实际效果、stream/cancel 和模型路径仍待验证 |
| Claude Agent SDK | 官方 `@agentclientprotocol/claude-agent-acp` | `claude` CLI 存在；读取已安装包或 npx 缓存版本 | Claude SDK/provider 路径未验证 | 可作为 Claude 控制候选；ACP v2 仍 preview，第三方 provider/凭据边界另测 |
| Pi Coding Agent | `@openma/pi-acp` / 独立维护的 `pi-acp` fork | adapter 未安装 | `@openma/pi-acp` 要求 Node >=22.19 与 Pi SDK >=1.3，并复用 Pi 用户配置、凭据、extensions、skills 与 sessions | 不直接作为 Human production profile；先完成配置/工具隔离审查 |
| ZCode | `zcode-acp-server server` | Human profile 读取 bridge 实际版本，不锁定版本，从 PATH 自动发现；ZCode CLI 自动定位 `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`；外部桥接器需用户侧安装，未打进 Electron | ACP initialize/authenticate/session-new 真人验证通过；GLM Coding Plan 与真实模型未验证 | 已接入共享 Host；零 prompt 握手约 61.8 秒。Electron 实际任务、原生 MCP/Skills、read-only 权限边界仍待验证 |
| Human 内嵌 Pi | `PiWorkspaceExecutor`（非 ACP） | 代码已存在 | Human GLM/MiniMax profile 未在此 Spike 运行 | 保留作为无 ACP 路径候选；另建真实模型回测记录 |

## ACP 生态候选补充（2026-11-30；后续候选暂缓）

ACP 生态远不止 Codex 和 OpenCode。官方 Registry 的 2026-11-29 协议矩阵列出 42 个 agent，41 个通过 `initialize`；其中包括 Claude ACP、Gemini CLI、GitHub Copilot、Goose、Kimi、Mistral Vibe、Pi ACP、Qwen Code，以及面向 GLM 和 MiniMax 的 ACP agent。这个矩阵只证明对应发行包能完成协议探测，不代表它们在 Human 中已安装、已认证、模型可用或权限安全。

| 候选 | 对本项目的价值 | 当前证据与状态 |
|---|---|---|
| Claude Agent ACP | 本轮范围：控制 Claude Code | 官方 `@agentclientprotocol/claude-agent-acp` 适配器基于 Claude Agent SDK；空会话探针使用隔离配置目录，适配器版本不锁定。尚待真人本机握手；stream/cancel/只读权限仍待验证 |
| Gemini CLI | 后续候选 | 本机有 `gemini` 命令；本轮不验证 |
| Pi ACP | 后续候选 | Registry 有 `pi-acp`；本轮不验证。用户配置/凭据/extensions 隔离仍是风险 |
| GLM ACP Agent (`glm-acp-agent`) | 后续候选 | 面向 Z.AI GLM Coding Plan 的第三方项目；本轮不安装、不运行 |
| MiniMax Code ACP (`@minimax-ai/code-acp`) | 后续候选 | MiniMax 官方 CLI 有 ACP 入口；本轮不安装、不运行 |

本机 PATH 检查（2026-11-30）发现 `gemini`、`claude`、`opencode`、`codex`；未发现 MiniMax 或 GLM ACP 命令。按用户调整，本轮先打通 Codex、Claude Code、OpenCode；ZCode、MiniMax 及 GLM ACP 均延后到这三者完成基础验证后。若后续目标是“复用 Human 内现有 GLM/MiniMax profile”，应另行验证 Human Pi executor，不能把外部 ACP Agent 的账号体系当作同一 profile。

## Gate 状态

| Gate | ACP/Agent | 协议/版本 | 模型/profile | stream | cancel | 只读边界 | 凭据/计费 | 状态 |
|---|---|---|---|---|---|---|---|---|
| Fixture wire smoke | 仓库 mock ACP Agent | stable ACP v1 fixture | 无模型调用 | 通过（用户 2026-11-27） | 通过（用户 2026-11-27） | 临时空目录 | 无凭据 | 通过；仅协议夹具 |
| A1 | OpenCode | CLI 2.4.2 (`~/.opencode/bin/opencode`) / ACP agentInfo 2.4.2 / ACP v1 | 用户当前配置待实测 | ACP 固定 prompt 流式响应待真人验证 | 未验证 | 待验证 | 默认隔离临时 HOME/XDG；显式 `HUMAN_ACP_OPENCODE_HOME` 时复用当前用户登录态与配置，MCP/skills/plugins 可按原配置加载；禁用 models.dev 在线目录拉取 | 生产 profile 经通用 Host initialize + session/new 通过；零 prompt，不代表模型调用或 Electron 端到端通过 |
| A2 | Codex ACP adapter | adapter 2.12.1 / ACP v1 | `/Users/zhou/.codex` 登录目录（用户显式 opt-in） | 真实固定 prompt 收到流式 assistant 文本并正常结束（2026-11-30） | 未验证 | 配置 `INITIAL_AGENT_MODE=read-only`；实际权限效果未测。MCP/Skill 未被 prompt 调用，权限映射仍待验证 | 使用本机 Codex 登录态；该次请求成功，具体计费/订阅额度未核对 | `initialize`、`session/new`、一次真实 `session/prompt` 真人验证通过；尚未验证取消、真实文件读取/越界拒绝与只读执行边界 |
| A3 | Claude Agent ACP | 历史验证 `@agentclientprotocol/claude-agent-acp@0.113.0` / ACP v1 | Volta Claude Code 2.1.332 + 显式 `/Users/zhou/.claude` profile | 固定 prompt 原有回归通过；本轮 Skill/MCP 组合调用有流式响应 | 未验证 | 用户 Skills 已通过 ACP 命令清单暴露；Context7 原生 MCP 经 CLI `mcp list` 报 connected，但 ACP 中两次真实请求都只观察到 `ToolSearch`，未观察到 Context7 MCP tool call | 仅使用本机显式 Claude profile；模型请求可能计入 Claude 用量 | 升级后 ACP `initialize`、`session/new` 通过；可列出 `impeccable`、`beads` 等 Skills；Impeccable 测试观察到 `Load skill` / `Read File`；Context7 健康状态为 connected，但 ACP 到 MCP 工具执行链路仍未通过 |
| A4 | Pi ACP adapter | 暂缓 | 与 Human profile 分开验证 | 未验证 | 未验证 | 未验证 | 未验证 | 后续候选 |
| A5 | ZCode ACP | 历史验证版本 `zcode-acp-server@0.99.0` / ACP v1；Node >=22；Apache-2.0 | `~/.zcode` 原生认证/Coding Plan | 未验证 | 未验证 | profile 配置 plan 模式、禁用 Bash/Edit/Write/Agent，并复用 Human 单文件 read gate；真实 MCP/Skills 权限仍未验证 | 从 Volta/PATH 安装外部桥接器，不随 Electron 打包；桥接器默认 remote 被关闭 | 已接入 shared Host；待真人运行零 prompt ACP auth/session smoke，再决定是否进入真实工程 prompt 回测 |

## 协议选择记录

- 首个探针限定 stable ACP v1；官方 TypeScript SDK README 将默认入口标为稳定 v1，ACP v2 入口明确仍为 experimental。尚未确定 production Host 是否直接依赖官方 SDK。
- 探针使用协议 fixture，不会自动安装全局 ACP adapter、读取用户凭据或发起计费模型请求。
- OpenCode 官方文档有原生 `opencode acp` stdio 入口；实际版本和模型/权限能力仍需本机实测。
- 本机安装并存有两份 CLI：Volta PATH 首位曾解析到 v1.19.5，curl 安装的 v2.4.2 位于 `~/.opencode/bin/opencode`。探针现优先选该 v2 安装路径，改用 v1/v2 共同支持的 `--print-logs acp` 参数，再完成 ACP v1 `initialize` 与空目录 `session/new`；Node 22.19 实测通过，未发 prompt。探针隔离 HOME/XDG 并设置 `OPENCODE_DISABLE_MODELS_FETCH=1`。
- 2026-11-30：Codex ACP adapter `2.12.1` 以固定 npx 包启动；默认临时 `CODEX_HOME` 下 ACP `initialize` 通过，`session/new` 返回 `Authentication required`。随后用户显式提供 `/Users/zhou/.codex` 并实测 `initialize` 与空 `session/new` 通过；未发送 prompt、未请求模型。adapter 缓存于 npm `_npx`，未进入工程依赖或全局安装。默认探针仍隔离认证目录。Codex 启动使用当前 Node 对应的 npm CLI，避免临时 HOME 下的 Volta shim 丢失 Node；其初始化预算为 30 秒。
- 候选静态审阅（2026-11-30，未安装/未运行）：官方 Codex adapter 提供 ACP `read-only` 初始模式与 custom gateway 配置，因此适合优先做本机权限 handshake；GLM/MiniMax 仍需独立真实模型验证。[Codex ACP](https://github.com/agentclientprotocol/codex-acp)
- 官方 Claude Agent ACP adapter 基于 Claude Agent SDK，支持工具权限请求；ACP v2 标为 preview。Claude 使用第三方模型与 ACP 控制 Claude 是不同 Gate。[Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp)
- Pi ACP 生态有多个独立实现。`@openma/pi-acp` 复用 Pi 的用户配置、凭据、extensions、skills 和 sessions；未确认这些能力可被 Human 宿主严格隔离前，不将其当作 production adapter。[openma-ai/pi-acp](https://github.com/openma-ai/pi-acp) [regadas/pi-acp](https://github.com/regadas/pi-acp)
- `zcode-acp` README 当前标记 active development，要求 Node 22 和 ZCode CLI/凭据。Human 已将其作为用户侧 ACP bridge 候选接入共享 Host，使用 PATH 中的 `zcode-acp-server`，不加入 Electron/backend 依赖；计划模式、禁用高风险工具与原生 MCP/Skills 的真实权限边界仍须通过真人回测确认。
- 官方 ACP registry 的在线协议矩阵列出 MiniMax Code 与 `glm-acp-agent`；前者是 MiniMax 官方 CLI 的 ACP 入口，后者 README 声明针对 Z.AI GLM Coding Plan。按用户范围调整，这两者暂缓，不安装、不运行。[ACP Protocol Matrix](https://github.com/agentclientprotocol/registry/blob/main/.protocol-matrix/latest.md) [MiniMax Code ACP](https://www.npmjs.com/package/@minimax-ai/code-acp) [GLM ACP Agent](https://www.npmjs.com/package/glm-acp-agent)
- 2026-11-30 Claude 两次真人 npx 启动均在 ACP `initialize` 前 exit 127。检查到 npm npx 缓存内适配器已存在但没有 `node_modules/.bin` 启动链接；固定 Node 直接执行官方 adapter `dist/index.js` 后，ACP v1 `initialize` 得到有效响应。探针改为 `npx --package` 安装/定位固定依赖，再通过仓库 launcher 直接运行缓存中的 adapter；仍待用户通过完整命令复测。launcher 同时传入官方支持的 `CLAUDE_CODE_EXECUTABLE`。[Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp)
- 2026-11-30：用户通过完整 `verify:agent-delegation:claude` 命令实测 Claude ACP `initialize` 与空 `session/new` 成功；没有发送 prompt。钥匙串弹窗出现时用户询问后决定暂时忽略，弹窗不作为协议失败证据。当前新增显式付费风险提示的 prompt smoke，仅当传 `--prompt-smoke` 才发送固定无文件访问 prompt；默认探针仍不触发模型请求。
- 2026-11-30：用户运行 Claude `--prompt-smoke`，ACP `initialize`、`session/new` 与一次真实 `session/prompt` 均成功，收到流式 assistant 文本。钥匙串弹窗再次出现但请求成功；先记录为 macOS 凭据环境提示。该结果不证明取消、文件只读权限或凭据/计费归属已经验收。
- 2026-11-30：用户运行 Codex `--prompt-smoke`，ACP `initialize`、`session/new` 与一次真实 `session/prompt` 均成功，收到流式 assistant 文本；探针配置 `INITIAL_AGENT_MODE=read-only`。本次未请求文件读取或工具执行，因此只能判定 ACP 对话通路可用，不能据此判定真实只读边界或取消能力通过。
- 2026-11-30 安全复核：`session/new` 的 `mcpServers: []` 在 Codex ACP 2.12.1 源码中不会清除 CODEX_HOME 的既有 MCP 配置；该 adapter 在列表为空时保留有效 Codex 配置。尝试增加 `CODEX_CONFIG={"mcp_servers":{}}` 覆盖后，显式 `/Users/zhou/.codex` 的 initialize 探针超时，已撤回该覆盖。只检查 TOML 表头确认当前用户配置有 MCP 配置（未读取或记录其值）。按用户要求，当前探针允许显式使用完整本机配置，不再以“隔离 MCP”为前置；现有 MCP/Skill 实际调用、可见清单与授权边界仍是待实现/验证项。参考：[Codex ACP runtime config](https://github.com/agentclientprotocol/codex-acp/blob/main/src/CodexAcpClient.ts)。
- 2026-11-30：新增 `verify:agent-delegation:cancel:codex` 显式取消 smoke：等待真实 assistant 首个流式片段后发送 `session/cancel`，要求当前 prompt 以 `cancelled` 收敛。fixture 测试通过；真人测试未运行（用户当时正在使用 Codex）。
- 2026-11-30：新增 OpenCode `HUMAN_ACP_OPENCODE_HOME` opt-in，可复用当前用户的 HOME/XDG 配置与登录态；启用时原配置中的 MCP/skills/plugins 可能加载。默认 fixture/空会话探针继续隔离用户环境。真人真实 prompt 待用户运行。
- 2026-12-02：Human 增加 OpenCode 生产 ACP profile 并注册到共享 AgentDelegationWorker；默认解析 `~/.opencode/bin/opencode`，读取 CLI 实际版本，隔离子进程环境，显式 `HUMAN_ACP_OPENCODE_HOME` 才复用用户配置/登录态。OpenCode profile fixture、Companion agentId 传递、零 prompt 的真实 ACP initialize/session/new 均通过（CLI 2.4.2）。未发送 prompt；MCP/Skills 实际调用、取消、只读边界与 Electron 端到端尚未验证。
- 2026-12-02：ZCode 接入复用同一个 ACP Host、Job Executor 与 Electron 任务卡。Human 不携带 `zcode-acp-server` 依赖（其 npm 闭包会带入体积很大的 LibreOffice/ASR 等工具）；用户侧固定安装 `zcode-acp-server@0.99.0`，Human 从 PATH 验证精确版本并调用 `server` 子命令。profile 选择当前 Node 运行桥接器，并设置原生 `~/.zcode`、ACP plan 模式、关闭 bridge remote、禁用 Bash/Edit/Write/Agent；ACP 只读 permission gate 仅接受单路径 `read`/`allow_once`。ZCode 桥接器会合并原生 MCP/Skills，因此其真实调用与权限覆盖不能由 fixture 推定。自动化 profile/Host/Companion/Job/TypeScript/Body 主题门禁已通过。用户真人执行 `verify:agent-delegation:host:zcode`：initialize/authenticate/session-new 均通过、无模型 prompt，耗时约 61.8 秒；GLM 计费、文件只读和 Electron 任务流程仍待验证。
- 2026-11-30：本机 Claude Code 原 Volta 版本 2.1.38 被 ACP 0.113.0 会话初始化中的 `claude auth status --json` 拒绝；用户授权升级后通过 `volta install @anthropic-ai/claude-code@2.1.332` 更新同一 Volta 安装。检查发现 `~/.local/bin/claude` 另有原生安装 2.1.322，按用户“只保留 Volta 一份”要求移除原生二进制与版本目录；保留 `~/.claude` 配置、登录态、Skills、MCP。当前 `claude --version` 为 2.1.332，PATH 首选 Volta；cmux CLI shim 是包装入口，不是另一份安装。
- 2026-11-30：显式 Claude profile 现在同时设定用户 `HOME` 与 `CLAUDE_CONFIG_DIR`，使 `~/.claude.json` 的原生 MCP 配置进入 ACP 作用域。Volta Claude 2.1.332 下 ACP `initialize`、空 `session/new` 通过。`--capability-inventory` 通过异步 `available_commands_update` 收集到用户 Skills/slash commands；不发送模型请求。
- 2026-11-30：Claude Impeccable Skill 测试流观察到 ACP `tool_call` 标题 `Load skill` 和 `Read File`，证明 Skill 内容进入该会话。Context7 两次只读模型测试观察到 `ToolSearch`，没有 Context7 MCP tool call；ACP `/mcp` 可列出 Context7，随后 Claude CLI `mcp list` 独立健康检查判定其 `connected`。结论：Skill 已在 ACP 会话中可用；MCP server 已配置并连通，但 ACP 内实际 MCP 工具执行仍未通过。新增显式 `capabilities:claude`、`mcp:claude`、`mcp-status:claude` 探针。

## 参考

- [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)
- [ACP TypeScript library docs](https://agentclientprotocol.com/libraries/typescript)
- [OpenCode ACP CLI](https://opencode.ai/docs/cli/acp)
- [Codex ACP adapter](https://www.npmjs.com/package/@agentclientprotocol/codex-acp)
- [Claude Agent ACP adapter](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp)
- [Pi ACP adapter](https://github.com/Attamusc/pi-acp)
- [zcode-acp](https://github.com/william0wang/zcode-acp)
