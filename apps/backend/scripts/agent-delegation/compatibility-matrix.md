# Agent 委派 ACP / 模型兼容性矩阵

> 这是 human-ogp.1 Spike 的证据表。未实测保持“未验证”；ACP 可连通不等于模型、权限或文件范围合格。

## 本机入口盘点（2026-11-27）

| 候选 | ACP 启动入口 | 本机状态 | 模型/认证状态 | 结论 |
|---|---|---|---|---|
| OpenCode | `opencode acp` | curl 安装的 CLI 2.4.2（`~/.opencode/bin/opencode`）；ACP v1 initialize/session/new 通过，未发送 prompt | 未验证 | 候选；模型调用、只读边界、取消仍待验证 |
| Codex | 官方 `@agentclientprotocol/codex-acp@2.12.1` | `codex` CLI 存在；adapter 由固定版本 npx 执行并缓存于 npm `_npx`，未安装到工程或全局 | 用户显式提供 `/Users/zhou/.codex` 后空会话创建成功；未发 prompt | ACP initialize/session/new 真人验证通过；只读权限实际效果、stream/cancel 和模型路径仍待验证 |
| Claude Agent SDK | 官方 `@agentclientprotocol/claude-agent-acp` | `claude` CLI 存在；adapter 未安装 | Claude SDK/provider 路径未验证 | 可作为 Claude 控制候选；ACP v2 仍 preview，第三方 provider/凭据边界另测 |
| Pi Coding Agent | `@openma/pi-acp` / 独立维护的 `pi-acp` fork | adapter 未安装 | `@openma/pi-acp` 要求 Node >=22.19 与 Pi SDK >=1.3，并复用 Pi 用户配置、凭据、extensions、skills 与 sessions | 不直接作为 Human production profile；先完成配置/工具隔离审查 |
| ZCode | `zcode-acp-server` | `/Applications/ZCode.app` 存在；`zcode` 与 ACP bridge 未在 PATH 发现 | ZCode GLM Coding Plan 未验证 | 仅候选；需审计第三方 bridge、授权与依赖 |
| Human 内嵌 Pi | `PiWorkspaceExecutor`（非 ACP） | 代码已存在 | Human GLM/MiniMax profile 未在此 Spike 运行 | 保留作为无 ACP 路径候选；另建真实模型回测记录 |

## Gate 状态

| Gate | ACP/Agent | 协议/版本 | 模型/profile | stream | cancel | 只读边界 | 凭据/计费 | 状态 |
|---|---|---|---|---|---|---|---|---|
| Fixture wire smoke | 仓库 mock ACP Agent | stable ACP v1 fixture | 无模型调用 | 通过（用户 2026-11-27） | 通过（用户 2026-11-27） | 临时空目录 | 无凭据 | 通过；仅协议夹具 |
| A1 | OpenCode | CLI 2.4.2 (`~/.opencode/bin/opencode`) / ACP agentInfo 2.4.2 / ACP v1 | 未选模型；本探针不请求模型 | 未验证 | 未验证 | 未验证 | 隔离临时 HOME/XDG，禁用 models.dev 拉取；无模型请求 | initialize + session/new 通过（Node 22.19 实测）；其余能力未验证 |
| A2 | Codex ACP adapter | adapter 2.12.1 / ACP v1 | `/Users/zhou/.codex` 登录目录（用户显式 opt-in） | 未验证 | 未验证 | 配置 `INITIAL_AGENT_MODE=read-only`；实际权限效果未测 | 未发 prompt、未请求模型；仅使用本机 Codex 登录态建立空会话 | initialize + session/new 真人验证通过（2026-11-30）；stream/cancel/只读边界/模型仍未验证 |
| A3 | Claude Agent ACP | 待安装/探测 | 官方或第三方 provider 分开验证 | 未验证 | 未验证 | 未验证 | 不使用 Claude OAuth 转接 | 未验证 |
| A4 | Pi ACP adapter | 待安装/探测 | 与 Human profile 分开验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| A5 | zcode-acp | 待审计/探测 | ZCode GLM Coding Plan | 未验证 | 未验证 | 未验证 | ZCode 自己管理账户 | 未验证 |
| B1 | Human 内嵌 Pi | 非 ACP | GLM profile | 未验证 | — | Job workspace tools | Human profile | 未验证 |
| B2 | Human 内嵌 Pi | 非 ACP | MiniMax profile | 未验证 | — | Job workspace tools | Human profile / Token Plan 需核对 | 未验证 |

## 协议选择记录

- 首个探针限定 stable ACP v1；官方 TypeScript SDK README 将默认入口标为稳定 v1，ACP v2 入口明确仍为 experimental。尚未确定 production Host 是否直接依赖官方 SDK。
- 探针使用协议 fixture，不会自动安装全局 ACP adapter、读取用户凭据或发起计费模型请求。
- OpenCode 官方文档有原生 `opencode acp` stdio 入口；实际版本和模型/权限能力仍需本机实测。
- 本机安装并存有两份 CLI：Volta PATH 首位曾解析到 v1.19.5，curl 安装的 v2.4.2 位于 `~/.opencode/bin/opencode`。探针现优先选该 v2 安装路径，改用 v1/v2 共同支持的 `--print-logs acp` 参数，再完成 ACP v1 `initialize` 与空目录 `session/new`；Node 22.19 实测通过，未发 prompt。探针隔离 HOME/XDG 并设置 `OPENCODE_DISABLE_MODELS_FETCH=1`。
- 2026-11-30：Codex ACP adapter `2.12.1` 以固定 npx 包启动；默认临时 `CODEX_HOME` 下 ACP `initialize` 通过，`session/new` 返回 `Authentication required`。随后用户显式提供 `/Users/zhou/.codex` 并实测 `initialize` 与空 `session/new` 通过；未发送 prompt、未请求模型。adapter 缓存于 npm `_npx`，未进入工程依赖或全局安装。默认探针仍隔离认证目录。Codex 启动使用当前 Node 对应的 npm CLI，避免临时 HOME 下的 Volta shim 丢失 Node；其初始化预算为 30 秒。
- 候选静态审阅（2026-11-30，未安装/未运行）：官方 Codex adapter 提供 ACP `read-only` 初始模式与 custom gateway 配置，因此适合优先做本机权限 handshake；GLM/MiniMax 仍需独立真实模型验证。[Codex ACP](https://github.com/agentclientprotocol/codex-acp)
- 官方 Claude Agent ACP adapter 基于 Claude Agent SDK，支持工具权限请求；ACP v2 标为 preview。Claude 使用第三方模型与 ACP 控制 Claude 是不同 Gate。[Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp)
- Pi ACP 生态有多个独立实现。`@openma/pi-acp` 复用 Pi 的用户配置、凭据、extensions、skills 和 sessions；未确认这些能力可被 Human 宿主严格隔离前，不将其当作 production adapter。[openma-ai/pi-acp](https://github.com/openma-ai/pi-acp) [regadas/pi-acp](https://github.com/regadas/pi-acp)
- `zcode-acp` README 当前标记 active development，要求 Node 22 和 ZCode CLI/凭据；在依赖许可、安全与权限审计完成前不纳入产品依赖。

## 参考

- [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)
- [ACP TypeScript library docs](https://agentclientprotocol.com/libraries/typescript)
- [OpenCode ACP CLI](https://opencode.ai/docs/cli/acp)
- [Codex ACP adapter](https://www.npmjs.com/package/@agentclientprotocol/codex-acp)
- [Claude Agent ACP adapter](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp)
- [Pi ACP adapter](https://github.com/Attamusc/pi-acp)
- [zcode-acp](https://github.com/william0wang/zcode-acp)
