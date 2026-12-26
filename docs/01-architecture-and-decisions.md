# Aether 需求理解与架构决策路线图

> 本文保留立项时的设计记录。运行要求、授权方式与当前功能以 [快速开始](quickstart.md)、[流程说明](workflows.md) 和 [B 至 D 批验收](05-bcd-review.md) 为准。

> **状态**：已完成全部 4 阶段 12 项架构决策拍板，正式规格书见 [`02-prd.md`](./02-prd.md)


---

## 1. 核心需求理解：Aether 解决什么本质矛盾？

Aether 的核心定位是运行在本地的**个人研发 AI 外置大脑**，将职责严格收敛在两个脑区，**绝不重造 IDE、终端执行器或大模型调用层**：

- **前额叶（流程编排与客观门禁）**：用可视化的「`Workflow 母图` × `Baseline 项目基线` × `Guard 节点护栏`」替代繁琐的前置契约仪式与硬编码状态机。不管宿主是日常交互的 Cursor、支持并发扇出的 DeepSeek Harness（DSH），还是夜间无人值守的无头 CLI，都共享同一套进度状态机、抗上下文压缩恢复能力与客观产物校验（严格区分 `pass / fail / not-run`）。
- **海马体（双向本地知识库与长期记忆）**：确立 **Markdown 即唯一真相（Vault-First），SQLite + FTS5 即实时索引与关系镜像**。消除纯向量记忆碎片化、与人类笔记脱节的痛点——人类改本地 `.md` 秒级增量入库；AI 产出的新经验必须经 Web「待审经验池（Staging）」人工确认后才格式化回写 `.md`；被人类打回的错误方向沉淀为「拒绝记忆（Rejection Memory）」，在对应节点永久置顶拦截重犯。

### 核心边界（做什么 vs 坚决不做什么）

| 维度 | Aether 负责（Brain） | 交给宿主或刻意不做（Hands / Drop） |
|---|---|---|
| **执行与工具** | 下发当前节点合成简报、提供 8 个正交 MCP 原语、运行节点完成后的客观校验器 | 代码读写、终端命令执行、大模型推理全部由 Cursor / DSH / Headless CLI 执行 |
| **流程约束** | 启动即合成生效；布尔门禁 `checkpoint: auto \| human`；无人值守强制 `non-destructive` 边界 | 砍掉前置逐节点重写契约（`n_prep`）、知识冻结仪式（`op:bind`）、原话摘录与字数政审 |
| **知识加载** | 两级按需检索：节点简报仅带「标题 + 1 行触发特征」，命中后再调 `aether_kb_read` 展开章节 | 不把长篇 Skill 全量塞进初始 Prompt；不引入重型外部向量数据库或云端容器 |
| **经验进化** | AI 提案进 Staging 池 → Web 预览 Diff → 批准回写 `.md` / 拒绝转入死胡同红线 | 禁止 AI 未经人工确认静默篡改正式 Markdown 知识母本或母图拓扑 |

---

## 2. 运行环境与本地配置

使用 Node.js 22.13.0 或更高版本。首次初始化时可以通过 `--vault` 指定 Markdown 目录。请把个人流程、项目基线和本地路径放在项目外的 Aether 数据目录中。

---

## 3. 系统核心闭环梳理

### 3.1 四大核心数据流

1. **交互式推进闭环（Cursor / DSH → Aether Core）**
   `aether_ready` 查看待办与母图 → `aether_start(workflow, baseline)` 即时合成首节点简报（含 Action、注入的 Baseline 变量、关联知识 1 行摘要、硬约束与历史拒绝记忆） → 宿主按需 `aether_kb_search / aether_kb_read` 与 `aether_asset_query` 排查并记录 `aether_note` → `aether_step_done` 触发服务端客观校验器（文件/JSON/脚本检查） → 通过后流转下一节点或停在 `Needs You` 队列；若会话上下文压缩，随时通过 `aether_next` 从只追加事件流无损恢复。
2. **知识双向同步闭环（Vault ⇄ SQLite FTS5）**
   - 正向：监听本地 Vault Markdown 变更 → 增量解析标题层级、标签、触发特征与正文 → 更新 SQLite 关系表与 FTS5 索引。
   - 反向：宿主调用 `aether_propose_memory` 提交新经验 → 进入 Staging 池 → 用户在 Web 工作台预览目标 Markdown Diff → **批准**则格式化写入本地 `.md` 并更新索引，**打回**则记录否决原因转入对应节点/全局的「拒绝记忆」。
3. **多线程工作台感知闭环（Event Log → Web Workbench）**
   基于任务依赖图与门禁状态，实时计算并向 Web 端 SSE 推送四栏状态：`待你拍板 (Needs You)`、`就绪可推进 (Ready)`、`后台运行中 (Running)`、`等待外部条件 (Blocked/Waiting)`。
4. **无人值守定时闭环（Cron → Headless Spawner → MCP）**
   内置调度器按 Cron 触发无头执行器（`dsh` / `claude -p` / `opencode run`），挂载同一套 Aether MCP 自动生成每日任务摘要，并在 `non-destructive` 策略护栏下将任何涉及改源码、外发消息、改正式文档的操作自动拦截在 `Needs You` 队列。

---

## 4. 后续讨论路线图（5 阶段决策树）

设计愿景已经非常清晰，但在落笔写代码前，仍有一批决定工程结构与日常手感的**隐含分支**需要我们逐一讨论拍板：

### 阶段一：产品形态与运行环境（当前进入）
- **1.1 守护进程与 MCP 连接拓扑**：唯一常驻守护进程 `aetherd`（HTTP `:7520` + 薄 stdio 桥接自动拉起） vs 按需多进程直连 SQLite vs 桌面托盘客户端壳。
- **1.2 母图（Workflow）与基线（Baseline）的真相源载体**：它们是仅存在 `~/.aether/aether.sqlite` 里通过 Web 编辑，还是同样作为结构化文件（如 YAML / Markdown Frontmatter）存放在本地 Vault 中随 Git 一起版本化管理？
- **1.3 与现有 Obsidian 知识库的挂载边界**：全库监听 vs 指定子目录挂载；是否允许 Aether 在现有 `.md` 中维护轻量 YAML Frontmatter / 锚点注释，还是保持纯零侵入解析？

### 阶段二：功能点细化与 MVP 优先级
- **2.1 Phase 1 最小闭环范围**：验证示例流程时，客观校验器（Artifact Check）支持哪几种原语？是否首期包含 Git 代码现场快照（Aider 模式）？
- **2.2 本地资产扫描器（Asset Scanners）首期边界**：历史日志包目录、本地 Git 提交时间窗、Cursor/DSH 历史会话记录——哪几个在 Phase 1 落地，哪几个放到 Phase 3 配合每日经验提炼落地？
- **2.3 旧版数据迁移方式**：一次性导入脚本转换为 Aether 格式 vs 手工重构首张标杆母图。

### 阶段三：界面与交互流设计
- **3.1 `human` 门禁的双端协同体验**：当任务停在 `Needs You` 时，除了在 Web 工作台点放行，是否允许用户在当前 Cursor / DSH 对话框内直接口头确认放行（还是严格只能在 Web 点击以防模型伪造授权）？
- **3.2 Staging 经验回写 Markdown 的交互与定位方式**：追加到指定章节末尾、新建独立原子卡片 `.md`，还是支持行级替换合并？打回为「拒绝记忆」时如何绑定生效范围（全局 vs 特定母图节点）？
- **3.3 四大视图（Workbench / Constellation / Vault & Assets / Automations）的布局与星图编辑深度**：星图在首期 Web 中是「可视化连线编辑器 + 实时 Prompt 合成预览」，还是「YAML/表单编辑 + 实时关系图渲染」？

### 阶段四：技术栈与数据模型
- **4.1 仓库与包组织结构**：单包 CLI（内嵌 Web 静态产物） vs `pnpm workspace` 多包架构（`packages/core`、`packages/web`、`packages/dsh-plugin`）。
- **4.2 Web 与服务端技术选型**：轻量 HTTP/SSE 框架、前端视图栈与有向图画布库（如 `@xyflow/react`）选型。
- **4.3 核心数据模型与 Schema 定稿**：Workflow / Node / Edge / Baseline / Knowledge Chunk / Staging Proposal / Rejection Memory / Task Event 流与 8 个 MCP 工具的精确输入输出契约。

### 阶段五：生成正式 PRD 并分模块实现
- 汇总前四阶段全部已拍板决策，输出《Aether 需求规格说明书（PRD）与分阶段实施计划》，经确认后按模块逐步编码与验证。
