# 单次 CLI 模板

示例只调用 jq 的版本命令。复制到独立目录后同步替换 package.json、config/example-cli.json 文件名与内容、src/index.ts 的命令和返回校验。src/cli.ts 是可复制的执行辅助，视频信息包保留相同副本，测试检查两者一致。

在有 TypeScript 和 Node 类型的开发环境构建。仓库根目录可运行以下命令。

```sh
node_modules/.bin/tsc -p scripts/tool-plugin/template
node scripts/tool-plugin.mjs preflight scripts/tool-plugin/template --tool example-cli
```

只接受固定程序和审核过的参数数组。默认 stdout、stderr 各 64 KiB。取消后等待 2 秒再强制终止，直到 close 才释放调用。仅适用于无常驻子进程的操作。使用者自行准备依赖，不自动安装。发布前依据 [接入清单](../../../doc/plugins/oss-tool-plugin-skill.md) 评估，移除登记不删除依赖。
