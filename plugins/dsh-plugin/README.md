# @aether/dsh-plugin

实验性的 DSH / Cordis 桥接。注册本机 Aether MCP 端点，提供 `aggregateFanoutResults`，在宿主压缩上下文时按显式绑定的任务生成恢复提示。

安装主程序后，运行 `aether connect dsh --profile default` 先预览配置层，追加 `--apply` 写入。按宿主要求加载生成文件。使用 `aether disconnect dsh --profile default --apply` 移除未被手动修改的配置层。

- `endpoint` 仅支持本机 HTTP 地址。
- 访问凭据由 `tokenFile` 指向本机 `.access-mcp` 文件，或从 `AETHER_MCP_TOKEN` 读取。不要在公开配置中保存令牌。
- `taskId` 或 `AETHER_TASK_ID` 指定允许恢复的任务。未绑定、任务已结束或服务不可用时不注入其他任务。
- `autoInjectResumeAnchor: false` 关闭压缩恢复提示。

普通 MCP 接入不需要该插件。插件上下文、接口与产物可以在本机验证。具体 DSH 宿主版本兼容性需另行验证。
