# `@aether/dsh-plugin`

面向 **DeepSeek Harness (DSH)** 的 Cordis 薄桥接插件，零状态复制地将 DSH 会话接入本机常驻 `aetherd`（默认 `http://127.0.0.1:7520`）。

## 核心职责

1. **MCP 自动桥接注册**：向 DSH 注入 `aether` Streamable HTTP MCP 端点（`http://127.0.0.1:7520/mcp`）。
2. **上下文压缩恢复锚点（Context Compaction Anchor）**：当长对话触发上下文裁剪时，自动从 `aetherd` 拉取当前活跃任务的精简锚点并注入系统提示，引导 Agent 调用 `aether_next(task_id)` 满血恢复。
3. **Fanout 子代理结果聚合辅助**：提供 `aggregateFanoutResults()` 辅助函数，将 DSH 多子代理并行排查结果规范化为 `aether_step_done.sub_items` 结构。

## 安装与挂载

```bash
# 在项目根目录执行
npm run build:plugin
```

在 DSH 配置中合并 `cordis.patch.yml` 或直接加载 `@aether/dsh-plugin`。
