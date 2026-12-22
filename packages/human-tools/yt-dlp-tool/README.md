# 公开视频信息与下载插件

`@human/yt-dlp-tool` 提供 `yt-dlp.video.info@1.0` 和 yt-dlp.video.download@1.0。默认禁用。输入是公开 http/https 链接，不支持登录凭据、播放列表或任意命令参数。链接可能进入任务历史并发送给目标网站及上游提取器，请勿提交包含私密信息的链接。

## 下载视频

仅用户可调用，输入 url 和已有可写目录 outputDir。仅保存有权下载的公开单视频。优先使用音视频合一的 MP4，其次 WebM 或其他受支持的单流，最长 30 分钟。部分仅提供分离音轨或需登录的站点无法下载。使用独立暂存目录、固定参数与随机文件名，返回 filePath 和 sizeBytes。取消或失败时清理本次暂存，已发布的文件会保留。更新已有登记时应同步包声明并重新加载后端。

## 信息提取接入评估

1. 信息提取提供一次性只读查询。标题必填，最多 500 个字符。作者按 uploader、channel、creator、extractor_key、未知作者依次回退，最多 200 个字符。时长四舍五入到秒，未知或无效为 0。网页地址无法通过公网 URL 和 DNS 检查时返回原输入的规范地址。
2. 选择上游稳定 CLI。核对 [2025.06.30 README](https://github.com/yt-dlp/yt-dlp/blob/2025.06.30/README.md) 第 269、421、652、663、683 行及 [当前参数说明](https://github.com/yt-dlp/yt-dlp#usage-and-options)。此版本是审查快照，不是安装建议。固定参数为 `--ignore-config --no-playlist --dump-single-json --skip-download --no-warnings -- URL`，禁用用户配置和 shell 解释。
3. 以进程关闭且 JSON 校验成功为完成。步骤 30 秒，取消时先 SIGTERM，2 秒后仍存活才 SIGKILL，等待 close。仅回收直接子进程，不承诺回收独立孙进程。
4. 用户管理本机二进制，宿主仅启动本次调用。上游源码采用 [Unlicense](https://github.com/yt-dlp/yt-dlp/blob/master/LICENSE)，发行文件可能含其他许可的组件。本包不分发上游程序。
5. 需要 Node 22.19 以上、包依赖 undici 和用户自行准备的 yt-dlp。首次登记和静态预检不会自动安装或探测它。
6. 结论为已适配模式 A，Mock 已验证，真实站点与环境待真人回测。输入一个公开单视频 URL，成功应返回 title、uploader、duration、webpageUrl 四个标量。原始 stdout 限 2 MiB，stderr 限 64 KiB，最终 JSON 小于 64 KiB。失败时只返回受控错误，不附加原始输出。

## 网络限制

macOS 虚拟 DNS 兼容范围：只有 youtube.com、www.youtube.com、youtu.be、bilibili.com、www.bilibili.com、b23.tv 的标准 HTTPS 端口，且所有解析结果均在 198.18.0.0/15 或 2001:2::/48 时，才读取系统 HTTPS 代理。仅接受已启用的 127.0.0.1 代理。HEAD 经代理按域名建立隧道，保留 TLS 验证，逐跳复核并禁止切换代理模式。子进程单独接收 HTTPS 代理环境变量。请确认系统代理可信并由它限制目标网络，插件无法核实代理最终连接的 IP。直接输入虚拟地址、混有内网解析或非白名单域名不会获得此例外。缺少所需代理时报 PROXY_REQUIRED。

入口拒绝控制字符、内嵌凭据和非公网地址。执行前检查全部 DNS 答案，直连 HEAD 请求使用已审查地址，手动检查最多五跳，每跳最多五秒，允许上游拒绝 HEAD。HEAD 与实际请求可能不同。独立 yt-dlp 进程会自行解析域名，仍存在跨进程 DNS 重绑定、检查与使用之间的竞态、代理、提取器附加请求、子清单和分片二次跳转等风险。预检不能替代网络隔离。需要强制限制出站访问时，必须另设网络策略。

## 工程操作

在仓库根目录运行 `yarn workspace @human/yt-dlp-tool build`，再用 `yarn workspace @human/yt-dlp-tool test` 跑离线替身测试。测试不需要真实二进制。以下操作供真人验收，先检查来源与依赖。

```sh
node scripts/tool-plugin.mjs preflight packages/human-tools/yt-dlp-tool --tool yt-dlp
node scripts/tool-plugin.mjs register @human/yt-dlp-tool --tool yt-dlp --origin bundled
node scripts/tool-plugin.mjs doctor yt-dlp
```

确认依赖和权限后才使用 `enable yt-dlp`。命令行更改重启后端后生效。停用和移除分别使用同一脚本的 `disable yt-dlp` 与 `remove yt-dlp`，保留上游二进制与历史结果。打包迁移使用构建后的 npm 包，外部插件目录需包含其运行依赖，并按 installed 来源登记。
