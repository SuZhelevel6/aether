# 连接 AI 宿主

Aether 由本机服务保存任务。宿主负责执行工具、选择模型和实际编辑。工作台、CLI、MCP 使用不同凭据。请勿把工作台配对链接、数据目录或令牌贴进提示词。

## 推荐接入 · stdio

先构建项目并运行服务。以下示例假定 `aether` 已在 PATH 中。若从源码运行，用 Node 的绝对路径作为 command，将构建后的 `dist/server/cli.js` 绝对路径作为第一个参数。不要在两个宿主中使用不同的数据目录。

```json
{
  "mcpServers": {
    "aether": {
      "command": "aether",
      "args": ["mcp"]
    }
  }
}
```

### Claude Code

在目标项目内执行。移除时也应在同一项目中操作。

```sh
claude mcp add --transport stdio aether -- aether mcp
claude mcp list
claude mcp remove aether
```

本次在隔离的 Claude Code 2.1.92 上实测添加、连接检查和移除。使用 SDK 独立验证过任务读写与跨重启恢复。没有以真实付费模型完成盲评。若出现连接失败，先运行 `aether doctor`，再确认服务端口和 `--home`。

### Cursor

`aether connect cursor` 先显示拟写入的配置。确认目标无误后执行 `aether connect cursor --apply`。移除使用 `aether disconnect cursor --apply`。不同内容的同名条目会阻止写入，损坏的 JSON 会报错。工具仅处理 `aether` 条目，建议自行备份已有宿主配置。

### OpenCode · 实验性

在 OpenCode 2.5.1 的临时环境中，项目配置和独立的用户配置都能写入，但 `opencode mcp list --standalone` 没有列出服务。当前不能据此声明端到端可用。请优先使用上面已验证的 Claude Code 路径或直接复制交接摘要。

### DSH 插件 · 实验性

`aether connect dsh --profile default` 预览覆盖层，追加 `--apply` 写入。按宿主要求加载该覆盖层。移除使用 `aether disconnect dsh --profile default --apply`。压缩恢复需要显式配置 `taskId` 或环境变量 `AETHER_TASK_ID`。没有绑定时不会枚举其他任务。已做模拟插件上下文与本机 HTTP 端点测试，未在真实 DSH 中验证。

### Streamable HTTP · 高级接入

默认地址为 `http://127.0.0.1:7520/mcp`。仅在宿主能安全地读取本地密钥时使用。将数据目录中 `.access-mcp` 的内容作为 Bearer 凭据，不要写入源码、URL 或可共享的配置。普通用户推荐 stdio，它会自动读取这个文件。工作台的配对凭据不适用于 MCP。MCP 客户端没有放行任务或批准笔记的工具。

## 交接约定

1. `aether_ready` 查看队列。可以用 `baseline_id` 筛选，用 `completed_since` 查询指定 ISO 时间之后的完成项。沿 `next_offset` 继续分页。
2. `aether_start` 传入目标，可选流程编号与项目设置。建议生成唯一 `request_id`，网络重试复用它。`aether_note` 记录证据或带 `abandoned: true` 的排除项。
3. 在新会话调用 `aether_next(task_id)`。有多项任务时必须明确选择。恢复区折叠长文本，可用 `evidence_ref: "index"` 查看目录，再按 `out:步骤编号`、`note:序号` 或 `input:字段名` 和 `offset` 逐段读取。`execution_blocked` 为真时先请求用户缩小范围。
4. `aether_step_done` 使用刚读取的 `node_id`、`attempt`、`expected_revision` 和独立请求编号。不可反复把相同证据提交给下一步。遇到 `needs_you` 等待人工决定，遇到冲突要重读现场。参见[提交示例](workflows.md)。
5. `aether_kb_search` 与 `aether_kb_read` 可传 `task_id` 限制项目。读取长章节按 `next_offset` 翻页。`aether_asset_query` 只在已配置范围内查询。`aether_propose_memory` 只提交待审提案。

工具同时返回结构化对象和兼容旧客户端的文本。优先读取 `structuredContent`，错误使用 `isError` 与稳定错误码。协议版本以本次依赖的 MCP SDK 支持范围为准。
