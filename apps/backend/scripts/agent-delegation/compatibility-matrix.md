# Agent 委派 ACP / 模型兼容性矩阵

> 这是 human-ogp.1 Spike 的证据表。未实测保持“未验证”；ACP 可连通不等于模型、权限或文件范围合格。

## 本机入口盘点（2026-11-27）

| 候选 | ACP 启动入口 | 本机状态 | 模型/认证状态 | 结论 |
|---|---|---|---|---|
| OpenCode | `opencode acp` | curl 安装的 CLI 2.4.2（`~/.opencode/bin/opencode`）；ACP v1 initialize/session/new 通过，未发送 prompt | 未验证 | 候选；模型调用、只读边界、取消仍待验证 |
| Codex | `codex-acp`（ACP adapter） | `codex` CLI 存在；ACP adapter 未在 PATH 发现 | 未验证 | ACP adapter 需单独安装/确认，不把 CLI 存在当成 ACP 可用 |
| Claude Agent SDK | `claude-agent-acp` | `claude` CLI 存在；ACP adapter 未在 PATH 发现 | 未验证 | 官方 ACP adapter 可选；第三方 provider/凭据边界另测 |
| Pi Coding Agent | `pi-acp` | 未在 PATH 发现 | Human Pi profile 与 ACP adapter 是两条独立路径 | adapter 安装前不宣称支持 |
| ZCode | `zcode-acp-server` | `/Applications/ZCode.app` 存在；`zcode` 与 ACP bridge 未在 PATH 发现 | ZCode GLM Coding Plan 未验证 | 仅候选；需审计第三方 bridge、授权与依赖 |
| Human 内嵌 Pi | `PiWorkspaceExecutor`（非 ACP） | 代码已存在 | Human GLM/MiniMax profile 未在此 Spike 运行 | 保留作为无 ACP 路径候选；另建真实模型回测记录 |

## Gate 状态

| Gate | ACP/Agent | 协议/版本 | 模型/profile | stream | cancel | 只读边界 | 凭据/计费 | 状态 |
|---|---|---|---|---|---|---|---|---|
| Fixture wire smoke | 仓库 mock ACP Agent | stable ACP v1 fixture | 无模型调用 | 通过（用户 2026-11-27） | 通过（用户 2026-11-27） | 临时空目录 | 无凭据 | 通过；仅协议夹具 |
| A1 | OpenCode | CLI 2.4.2 (`~/.opencode/bin/opencode`) / ACP agentInfo 2.4.2 / ACP v1 | 未选模型；本探针不请求模型 | 未验证 | 未验证 | 未验证 | 隔离临时 HOME/XDG，禁用 models.dev 拉取；无模型请求 | initialize + session/new 通过（Node 22.19 实测）；其余能力未验证 |
| A2 | Codex ACP adapter | 待安装/探测 | 当前 Codex 登录/profile | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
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
- `zcode-acp` README 当前标记 active development，要求 Node 22 和 ZCode CLI/凭据；在依赖许可、安全与权限审计完成前不纳入产品依赖。

## 参考

- [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)
- [ACP TypeScript library docs](https://agentclientprotocol.com/libraries/typescript)
- [OpenCode ACP CLI](https://opencode.ai/docs/cli/acp)
- [Codex ACP adapter](https://www.npmjs.com/package/@agentclientprotocol/codex-acp)
- [Claude Agent ACP adapter](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp)
- [Pi ACP adapter](https://github.com/Attamusc/pi-acp)
- [zcode-acp](https://github.com/william0wang/zcode-acp)
