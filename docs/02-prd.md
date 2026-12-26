# Aether 需求规格说明书（PRD）与分模块实施蓝图

> 本文保留立项时的设计记录。运行要求、授权方式与当前功能以 [快速开始](quickstart.md)、[流程说明](workflows.md) 和 [B 至 D 批验收](05-bcd-review.md) 为准。

> A 批已调整步骤提交、审批、Markdown 写回及 Git 快照恢复。现行调用参数、行为和兼容性说明见 [A 批验收记录](./04-batch-a-review.md)。

> **版本**：v1.1（纳入并发一致性、中文 FTS5、防死循环与安全红线加固）  
> **状态**：已合入审阅修订意见  
> **默认服务地址**：`http://127.0.0.1:7520`

---

## 1. 产品定位与核心设计约束

### 1.1 一句话定位
Aether 是运行在本地的**个人研发 AI 外置大脑（前额叶流程编排 + 海马体双向长期记忆）**，以 **「单一常驻守护进程 `aetherd` + MCP 主壳 + DSH 薄插件壳 + Web 四视图工作台 + Cron 无头调度」** 的极简形态，让 Cursor、DeepSeek Harness（DSH）与夜间无人值守 CLI 共享同一套可视化流程母图、本地 Obsidian/Markdown 知识母本与越用越准的防错记忆。

### 1.2 四条铁律（不可退让的工程红线）
1. **造脑不造手脚（严守执行边界）**：Aether **绝不内置自主推理规划循环（LLM Tool-calling Agent Loop）、通用代码编辑器或自由交互 Shell**；它只负责下发当前节点合成简报、提供两级按需知识与本地资产检索、沉淀经验与拒绝记忆。内核中仅有的两处外部进程调用严格受限：① 节点校验器 `command_exit_zero` 仅按 YAML 静态配置执行无交互、带短超时的确定性断言命令；② 无头调度器 `Spawner` 仅作为操作系统进程管理器拉起外部宿主 CLI（`claude` / `opencode` / `dsh`），二者均不越界充当自主 Agent。
2. **文件即真相，SQLite 即索引与运行态**：
   - 知识母本：本地 Markdown 目录（如 `~/.aether/vault`）；
   - 母图、基线、拒绝记忆：`~/.aether/` 下的纯净 YAML 文件（不含画布像素坐标噪音）；
   - `~/.aether/aether.sqlite`（WAL + FTS5）：作为上述文件的实时解析镜像，以及任务只追加事件流（Append-only Event Log）与当前状态投影的强一致事务存储。
3. **物理确权与前置脱敏**：砍掉前置重写契约、知识冻结仪式与苛刻字数校验；但凡遇到 `checkpoint: human` 门禁、回路超限熔断、Staging 经验写入正式 `.md`、或无人值守任务触碰 `mutating` 节点，**MCP 工具层一律不暴露人工授权写接口**，只能由人类在 Web 工作台点击或在本机终端执行 `aether approve` 物理放行；且一切注入简报、写入事件/提案或落盘日志的文本均经过前置 `SecretRedactor` 脱敏。
4. **诚实校验状态**：所有节点客观校验项严格区分 `pass`、`fail`、`not_run` 三态，未执行的校验严禁混淆为通过；重启后异常中断的无头任务诚实标记为 `interrupted`。

### 1.3 运行环境基线
- **操作系统**：macOS（`LaunchAgent` 常驻管理）及 Linux（`systemd --user` 兼容）。
- **Node.js**：`>= 22.13.0`（直接采用原生内置 `node:sqlite`、`node:http`、`node:fs`、`node:test`，**零 C++ 原生编译依赖**）。

---

## 2. 仓库结构与本机运行时目录规范

### 2.1 源码仓库结构
遵循「文件越少越好、标准库优先」原则，主包一体化承载 Daemon、CLI、MCP 与 Web，仅将需要 `@deepseek-ai/cordis` 对等依赖的 DSH 薄插件独立放在 `plugins/dsh-plugin`：

```text
aether/
├── docs/
│   ├── 01-architecture-and-decisions.md   # 需求消化与 12 项架构决策记录
│   └── 02-prd.md                          # 本需求规格说明书
├── src/
│   ├── shared/                            # 前后端共享 TypeScript 类型与 Zod Schema
│   │   ├── types.ts                       # Workflow / Baseline / KB / Task / API 契约
│   │   └── schemas.ts                     # YAML 与 MCP 入参校验 Schema
│   ├── server/
│   │   ├── cli.ts                         # CLI 入口 (init / serve / mcp / connect / approve ...)
│   │   ├── daemon.ts                      # aetherd 守护进程主入口 (HTTP + SSE + MCP + Watchers + Cron)
│   │   ├── config.ts                      # ~/.aether/config.yaml 加载与初始化
│   │   ├── db/
│   │   │   ├── schema.ts                  # node:sqlite 建表 DDL 与迁移
│   │   │   └── store.ts                   # BEGIN IMMEDIATE 原子事务封装、镜像同步与事件投影
│   │   ├── security/
│   │   │   └── redactor.ts                # 前置敏感信息脱敏器（字典精确匹配 + 密钥正则掩码）
│   │   ├── sync/
│   │   │   └── write-queue.ts             # 单写者串行队列、原子重命名落盘与三元组回声抑制窗口
│   │   ├── graph/
│   │   │   ├── loader.ts                  # workflows/*.yaml & baselines/*.yaml 双向监听与写回
│   │   │   ├── synthesizer.ts             # 节点合成简报生成器（含变量注入、两级知识摘要、Token 估算）
│   │   │   ├── checker.ts                 # 客观产物校验器 (file / json / md_heading / command)
│   │   │   └── git-snapshot.ts            # Git 影子引用快照 (refs/aether/snapshots/*) 与 Diff/Restore
│   │   ├── vault/
│   │   │   ├── parser.ts                  # Markdown Frontmatter + H2 切块 + 触发特征自动提取
│   │   │   ├── watcher.ts                 # Vault fs.watch 防抖增量同步与标题改名指纹续接
│   │   │   └── writeback.ts               # Staging 章节级定位合并、预览 Diff 生成与 SHA-256 乐观锁落盘
│   │   ├── assets/
│   │   │   ├── log-scanner.ts             # 通用日志包目录元数据与簇摘要索引器
│   │   │   ├── git-scanner.ts             # 通用本地 Git 仓库版本时间窗与提交检索器
│   │   │   └── session-scanner.ts         # 本地 Cursor / Claude / DSH 历史会话归档扫描器
│   │   ├── automation/
│   │   │   ├── cron.ts                    # 轻量 Cron 表达式解析与定时触发器
│   │   │   └── spawner.ts                 # 无头 CLI 执行器 (claude / opencode / dsh / custom) + non-destructive 拦截
│   │   ├── mcp/
│   │   │   ├── tools.ts                   # 核心 MCP 工具注册与处理逻辑
│   │   │   └── stdio-proxy.ts             # 薄 stdio 桥接器（检测 :7520 未在线时自动后台拉起 aetherd）
│   │   └── http/
│   │       ├── router.ts                  # 原生 node:http REST API 路由 + 静态 Web 托管
│   │       └── sse.ts                     # Server-Sent Events 实时广播总线
│   └── web/                               # React 19 + Vite + @xyflow/react 单页工作台
│       ├── index.html
│       ├── main.tsx
│       ├── App.tsx                        # 全局顶栏 + 四视图切换 + SSE 实时状态订阅
│       ├── api.ts                         # 类型安全的本地 REST 客户端
│       ├── views/
│       │   ├── WorkbenchView.tsx          # 视图 1：四栏多线程看板 + 任务详情/快照抽屉 + Staging 审批台
│       │   ├── ConstellationView.tsx      # 视图 2：三层关系画布 (@xyflow/react + dagre) + 三合一 Inspector
│       │   ├── VaultAssetsView.tsx        # 视图 3：知识同步状态 + FTS5 测试台 + 拒绝记忆 + 资产索引
│       │   └── AutomationsView.tsx        # 视图 4：Cron 规则卡片 + 一键触发 + 无头运行实时日志流
│       └── styles.css
├── seeds/                                 # 开箱即用的标杆配置模板（init 时可按需拷入 ~/.aether）
│   ├── workflows/
│   │   ├── wf_review.yaml                 # 文档评审示例
│   │   └── wf_summary.yaml                # 任务摘要示例
│   └── baselines/
│       └── demo.yaml                      # 示例基线
├── plugins/
│   └── dsh-plugin/                        # 独立发布的 @aether/dsh-plugin 薄插件包
│       ├── package.json
│       ├── cordis.patch.yml
│       └── src/index.ts
├── test/                                  # 基于 node:test 的核心引擎自动化测试集
├── package.json
├── tsconfig.server.json
├── tsconfig.web.json
└── vite.config.ts
```

### 2.2 本机运行时目录（`~/.aether/`）
个人配置、母图、基线与运行态数据默认存放在 `~/.aether/`。请将数据目录保留在源码仓库之外。备份时只选择经过检查的文件，避免提交整个目录。

```text
~/.aether/
├── config.yaml                  # 守护进程端口、挂载的 Vault 路径及目录白名单/排除规则、无头 CLI 模板
├── workflows/                   # 母图真相源目录 (*.yaml，双向同步)
│   ├── wf_review.yaml
│   └── wf_summary.yaml
├── baselines/                   # 基线真相源目录 (*.yaml 公开配置 + *.local.yaml 本机私有敏感覆盖)
│   ├── demo.yaml
│   └── demo.local.yaml          # 仅在本机使用，不随公开基线分享
├── rejections.yaml              # 拒绝记忆真相源（人类打回的死胡同红线，支持直接手改）
├── aetherd.lock                 # O_CREAT | O_EXCL 排他锁（防多宿主并发冷启动竞争）
├── aether.sqlite                # WAL 模式主数据库（索引镜像 + 任务事件流 + Staging 池）
└── logs/
    ├── aetherd.log              # 守护进程运行日志
    └── runs/<run_id>.log        # 历次无头定时任务的原始标准输出归档
```

---

## 3. 核心配置文件与 SQLite 数据模型规范

### 3.1 全局配置 `~/.aether/config.yaml`

```yaml
server:
  host: "127.0.0.1"
  port: 7520

vaults:
  - id: "main"
    name: "个人知识库 (Obsidian)"
    root_path: "~/.aether/vault"
    include_dirs: []
    exclude_patterns:
      - ".git/**"
      - ".obsidian/**"
      - "**/*.excalidraw.md"

session_archives: []   # 默认不读取 AI 会话

headless_runners:
  default: "claude"
  runners:
    claude:
      command: "claude"
      args: ["-p", "{{prompt}}", "--mcp-config", "{{mcp_config_path}}"]
    opencode:
      command: "opencode"
      args: ["run", "{{prompt}}"]
    dsh:
      command: "dsh"
      args: ["run", "--prompt", "{{prompt}}"]
```

如需索引会话，可在 `session_archives` 中加入 `{host: claude, dir: "~/example-sessions"}` 并重启服务。只选择可供工作台和 MCP 查询的目录，支持 `cursor`、`claude`、`dsh`。日志索引只扫描基线 `assets.log_archives` 指定的目录，读取各子目录的 `summary.json`（`app_version`、`sdk_version`、`description`）、`report.md` 和聚类文件标记。日志和会话索引使用 SQLite 临时表，重启时按当前配置重建。旧版数据库中已有的索引不会被读取或删除。

### 3.2 母图 `Workflow` YAML Schema

[文档评审示例](../seeds/workflows/wf_review.yaml) 使用条件分支、逐项检查和有次数上限的回退。准备一个示例目录，在其中创建 `manifest.json`（如 `{"files":["guide.md"]}`）、`sections.json`（如 `{"sections":["A","B"]}`）以及对应文档。启动时将示例目录传入 `folder`。

[任务摘要示例](../seeds/workflows/wf_summary.yaml) 演示两步流程和人工确认。字段定义见 [WorkflowSchema](../src/shared/schemas.ts)。

### 3.3 项目基线 `Baseline` YAML Schema

[示例基线](../seeds/baselines/demo.yaml) 默认不绑定任何本地仓库。个人路径、私有流程与密钥应保存在项目外的运行时数据目录中。

基线加载时会合并同名的 `demo.local.yaml` 或 `demo.local.yml`。把本机路径、私有仓库配置和 `secrets` 放在这个覆盖文件里。工作台保存合并后的表单时，公开文件会保留被覆盖字段的原值。密钥字段不进入合并结果，长度至少为 4 的密钥值会注册到 `SecretRedactor`。分享前仍应检查文件内容，尤其是自由文本和注释。

### 3.4 拒绝记忆 `~/.aether/rejections.yaml` Schema

```yaml
rejections:
  - id: rej_01j9x8k2
    scope: workflow_node       #枚举: global | baseline | workflow_node
    workflow_id: wf_review
    node_id: n_check
    baseline_id: demo
    title: "评审时先确认文档版本"
    reason: "旧版文档可能引用已经移除的功能。"
    source_proposal_id: prop_98a1c
    created_at: "2026-12-08T21:00:00+08:00"
    active: true
```

### 3.5 Markdown 知识切块（Chunking）与 ID 规范
1. **双层索引粒度**：
   - **文档级（`level = 0`）**：对应单个 `.md` 文件（记录相对路径 `rel_path`、YAML Frontmatter `tags`、文档一级标题与导言摘要）。
   - **章节级（`level = 2`）**：按二级标题 `## <Heading>` 切分为独立知识块（包含该 `##` 及其下属 `###` 直至下一个 `##` 之前的完整 Markdown 文本与起止行号）。
2. **稳定双 ID 机制**：
   - **语义主键 `chunk_id`**：`<vault_id>:<rel_path>#<slug(heading)>`（文档级不带 `#...`）。只改正文不改标题时，`chunk_id` 100% 不变。
   - **短别名 `short_id`**：`kb_<8位确定性哈希>`，方便 AI 在 `aether_kb_read(id)` 中极简传参（服务端同时接受语义主键或 `short_id`）。
   - **标题微调自动续接**：当文件变更导致某旧 `chunk_id` 消失且同文件新增另一 `chunk_id` 时，计算正文 Token Jaccard 相似度，若 `>= 0.75` 则视为标题重命名，自动平滑更新镜像关系。
3. **「1 行触发特征（`trigger_text`）」提取优先级**（单行截断 `<= 120` 字符）：
   1. 章节内显式声明的 `> trigger: ...` 或文档级 YAML Frontmatter `aether_trigger`；
   2. 章节内匹配 `**现象：**` / `**现象**:` / `现象：` 后的首句文本；
   3. 章节标题下去除代码块后的第一句非空正文。
4. **零外部依赖中文全文检索增强（`unicode61` + CJK Bigram 同构预分词）**：
   - Node 内置 SQLite（`3.54.1`）原生的 `unicode61` 会把无空格连续汉字视为一整颗超长 Token（搜双字词如 `"缓存"` 命中为 `0`），而 `trigram` 同样漏召回双字中文词。
   - **解决方案**：不引入任何 C++ 原生分词库，在入库与查询两端运行同一套纯 TypeScript `tokenizeCjkBigrams()` 函数：保留英文/代码标识符（如 `cache_demo`、`RefreshCache`）走 `unicode61` 精确词匹配的同时，将连续 CJK 汉字切分为空格分隔的二元词流（如 `"清空缓存"` → `"清空 空缓 缓存"`）写入 `*_ngrams` 辅助索引列；查询侧自动把中文词切为紧邻短语匹配与 `OR` 扩展检索（单汉字查询自动退化为 `LIKE` 补充召回），并用 `bm25()` 为 `heading` 与 `trigger_text` 赋予更高排序权重。

### 3.6 SQLite 核心表结构与事务原子性规范（`~/.aether/aether.sqlite`）

启用 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`。  
**写事务强一致性铁律**：凡涉及状态流转的操作（`aether_start`、`aether_step_done`、`aether_note`、人工 `approve/reject`），必须严格包裹在同一个 **`BEGIN IMMEDIATE ... COMMIT`** 事务中一次性完成 `task_check_results` 写入 + `task_events` 追加 + `tasks` 当前状态/访问计数更新，任一环节抛错立即 `ROLLBACK`，杜绝出现“事件已落盘但任务游标未推进”的撕裂状态。

```sql
-- 1. 母图与基线镜像表
CREATE TABLE workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  raw_yaml TEXT NOT NULL,
  parsed_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE baselines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  merged_json TEXT NOT NULL,      -- 脱敏后的合并结构
  updated_at TEXT NOT NULL
);

-- 2. 星图画布本地 UI 布局表（与母图 YAML 完全解耦，不污染 Git Diff）
CREATE TABLE ui_graph_layouts (
  workflow_id TEXT PRIMARY KEY,
  positions_json TEXT NOT NULL,   -- { [nodeId]: { x: number, y: number } }
  viewport_json TEXT,
  updated_at TEXT NOT NULL
);

-- 3. 知识库文档与章节镜像 + FTS5 全文检索索引
CREATE TABLE kb_documents (
  doc_id TEXT PRIMARY KEY,        -- "<vault_id>:<rel_path>"
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_json TEXT NOT NULL,        -- JSON string[]
  file_hash TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE kb_chunks (
  chunk_id TEXT PRIMARY KEY,      -- "<vault_id>:<rel_path>#<heading_slug>"
  short_id TEXT UNIQUE NOT NULL,  -- "kb_xxxxxxxx"
  doc_id TEXT NOT NULL REFERENCES kb_documents(doc_id) ON DELETE CASCADE,
  level INTEGER NOT NULL,         -- 0=文档导言/全文概览, 2=H2章节
  heading TEXT NOT NULL,
  trigger_text TEXT NOT NULL,     -- 1行触发特征摘要
  content TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content_fingerprint TEXT NOT NULL
);

CREATE VIRTUAL TABLE kb_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  short_id UNINDEXED,
  heading,
  heading_ngrams,
  trigger_text,
  trigger_ngrams,
  tags_text,
  content,
  content_ngrams,
  tokenize = 'unicode61'
);

-- 4. 拒绝记忆镜像表
CREATE TABLE rejections (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,            -- 'global' | 'baseline' | 'workflow_node'
  workflow_id TEXT,
  node_id TEXT,
  baseline_id TEXT,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 5. 多线程任务主表与只追加事件流
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,            -- "tsk_xxxxxxxx"
  title TEXT NOT NULL,
  mode TEXT NOT NULL,             -- 'workflow' | 'freeform'
  workflow_id TEXT,
  baseline_id TEXT,
  status TEXT NOT NULL,           -- 'ready' | 'running' | 'needs_you' | 'blocked' | 'completed' | 'cancelled'
  wait_reason TEXT,               -- 停在 needs_you 或 blocked 的具体说明
  policy TEXT NOT NULL DEFAULT 'interactive', -- 'interactive' | 'non_destructive'
  current_node_id TEXT,
  inputs_json TEXT NOT NULL DEFAULT '{}',
  outputs_json TEXT NOT NULL DEFAULT '{}',    -- 各已完成节点结构化产出聚合
  visit_counts_json TEXT NOT NULL DEFAULT '{}', -- 记录节点进入次数与回退边触发次数，支撑回路上限熔断
  depends_on_json TEXT NOT NULL DEFAULT '[]', -- 前置依赖 task_id 列表（计算 Ready 队列）
  source TEXT NOT NULL DEFAULT 'manual',      -- 'cursor' | 'dsh' | 'web' | 'cron:<auto_id>'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT,
  event_type TEXT NOT NULL,       -- 'task_created' | 'node_entered' | 'note_added' | 'check_ran' | 'gate_paused' | 'human_approved' | 'human_rejected' | 'step_completed' | 'snapshot_saved' | 'task_completed'
  payload_json TEXT NOT NULL,
  actor TEXT NOT NULL,            -- 'agent' | 'human_web' | 'human_cli' | 'system'
  created_at TEXT NOT NULL
);

-- 6. 客观校验审计明细与 Git 影子快照记录
CREATE TABLE task_check_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  status TEXT NOT NULL,           -- 严格三态: 'pass' | 'fail' | 'not_run'
  detail TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

CREATE TABLE git_snapshots (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  phase TEXT NOT NULL,            -- 'before' | 'after'
  repo_path TEXT NOT NULL,
  ref_name TEXT NOT NULL,         -- "refs/aether/snapshots/<task_id>/<node_id>/<phase>"
  commit_sha TEXT NOT NULL,
  dirty_files_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

-- 7. 待审经验池（Staging Proposals）
CREATE TABLE memory_proposals (
  id TEXT PRIMARY KEY,            -- "prop_xxxxxxxx"
  task_id TEXT,
  workflow_id TEXT,
  node_id TEXT,
  baseline_id TEXT,
  title TEXT NOT NULL,
  action_type TEXT NOT NULL,      -- 'append_section' | 'replace_section' | 'new_doc'
  vault_id TEXT NOT NULL,
  target_rel_path TEXT NOT NULL,
  target_heading TEXT,            -- 定位目标 H2 标题（可选，空则追加至文件末尾或新建H2）
  proposed_markdown TEXT NOT NULL,
  trigger_text TEXT,
  evidence_summary TEXT NOT NULL, -- 关联的任务/日志/提交证据说明
  base_file_hash TEXT,            -- 提案生成或预览时的目标文件 SHA-256
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'approved' | 'rejected'
  reviewed_at TEXT
);

-- 8. 本地通用资产索引表（日志包仓 & AI 会话归档）
CREATE TEMP TABLE asset_logs (
  id TEXT PRIMARY KEY,
  archive_id TEXT NOT NULL,
  dir_name TEXT NOT NULL,
  abs_path TEXT NOT NULL UNIQUE,
  mtime_ms INTEGER NOT NULL,
  has_summary INTEGER NOT NULL DEFAULT 0,
  has_clusters INTEGER NOT NULL DEFAULT 0,
  has_report INTEGER NOT NULL DEFAULT 0,
  app_version TEXT,
  sdk_version TEXT,
  summary_excerpt TEXT NOT NULL DEFAULT '',
  indexed_at TEXT NOT NULL
);

CREATE TEMP TABLE asset_sessions (
  id TEXT PRIMARY KEY,
  host_type TEXT NOT NULL,        -- 'cursor' | 'claude' | 'dsh'
  session_path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  excerpt TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);

-- 9. 定时与自动化规则及运行历史
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron_expr TEXT,                 -- 为空表示仅手动 One-Click 按钮触发
  enabled INTEGER NOT NULL DEFAULT 1,
  allow_overlap INTEGER NOT NULL DEFAULT 0, -- 单飞锁：默认禁止与上一轮未结束的同名运行重叠
  timeout_sec INTEGER NOT NULL DEFAULT 900, -- 单次无头执行超时秒数（超时 SIGTERM -> SIGKILL 回收进程组）
  workflow_id TEXT NOT NULL,
  baseline_id TEXT,
  runner_id TEXT NOT NULL DEFAULT 'claude',
  inputs_json TEXT NOT NULL DEFAULT '{}',
  prompt_override TEXT NOT NULL DEFAULT '',
  policy TEXT NOT NULL DEFAULT 'non_destructive',
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE automation_runs (
  id TEXT PRIMARY KEY,            -- "run_xxxxxxxx"
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id),
  status TEXT NOT NULL,           -- 'running' | 'paused_needs_you' | 'succeeded' | 'failed' | 'timed_out' | 'interrupted' | 'skipped_overlap'
  pid INTEGER,
  exit_code INTEGER,
  log_path TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
```

---

## 4. 核心引擎行为细节规格

### 4.1 节点简报即时合成器（Prompt Synthesizer）
当调用 `aether_start`、`aether_next`、`aether_step_done` 流转进入某节点，或在 Web「星图」右侧预览时，使用**同一纯函数**生成确定性 Markdown 节点简报：
1. **任务与位置抬头**：`[Task tsk_xxx | 进度 Node k/N | 权限: readonly/mutating | 策略: interactive/non_destructive]`。
2. **本步行动（Action）**：将 `{{inputs.*}}`、`{{baseline.*}}`、`{{out.<prev_node>.*}}` 变量精确渲染进 `node.action`；若 `node.fanout.enabled == true`，附加标准并发扇出指引（列出待扇出的 `items` 数组，指示 DSH 使用并行子代理、Cursor 使用并行 Subagent 并在 `aether_step_done(sub_items)` 统一收敛）。
3. **注入基线事实（Baseline Facts）**：仅截取 `node.baseline_keys` 指定的路径与约定键值（不把无关字段全量倾倒进上下文）。
4. **关联知识目录（Level-1 Index，两级按需加载）**：解析 `node.knowledge`（支持按 `ref` 文件路径或 `tag` 标签匹配），在简报中**只渲染列表：`[short_id] 章节标题 — 触发特征: <trigger_text>`**，明确提示命中特征时再调 `aether_kb_read(id)` 拉取章节正文。
5. **红线护栏与拒绝记忆（Guard & Rejections）**：置顶合并 `workflow.global_constraints`、`node.guard.constraints` 以及作用域匹配当前 `(global | baseline_id | workflow_id + node_id)` 的全部活跃 `rejections`（标红警示「历史已证伪死胡同，严禁重踩」）。
6. **过关标准（Objective Checks & Outcomes）**：列出本节点 `guard.checks` 清单及可选分支 `outcome` 枚举值。
7. **断点轨迹摘要（仅 `aether_next` 恢复时附带）**：从 `task_events` 重放已完成节点产出路径、本节点已记 `aether_note`（含 `abandoned: true` 已排除假设），确保上下文压缩后 100% 接续不重做。
8. **前置脱敏与 Token 估算**：最终生成的简报文本在返回给任何宿主或前端前，统一经过 `SecretRedactor` 清洗；同时按中英文混合经验公式实时计算 Token 数，在 Web 星图 Inspector 中直观显示。

### 4.2 客观产物校验器、`fanout` 聚合校验与 Git 影子快照
- **四类声明式产物校验原语**：
  1. `file_exists`：目标路径存在且字节大小 `> 0`。
  2. `json_fields`：目标文件是合法 JSON，且 `non_empty_paths` 指定的点号路径值非空（非 `null`、非空字符串、非空数组/对象）。
  3. `markdown_headings`：目标 Markdown 文件包含 `required_headings` 中的所有标题关键词。
  4. `command_exit_zero`：**受控确定性验证断言**（严禁用于自主 Agent 循环）——仅按节点 YAML 静态声明，在指定 `cwd`、关闭 stdin（`stdio: ['ignore', 'pipe', 'pipe']`）及硬超时（默认 `15s`）约束下运行验证命令，退出码为 `0` 判 `pass`，非 `0` 判 `fail`；若前置文件缺失导致某校验被跳过，则忠实记录为 `not_run`。
- **`fanout` 并发扇出完整性与失败聚合校验**：
  - 当节点开启 `fanout.enabled == true` 且声明了 `items_from`（如上游解析出的待评审章节列表 `["C1", "C2", "C3"]`）时，`aether_step_done` 强制对传入的 `sub_items` 执行完整性核对：
    1. **防漏报**：若 `require_all_items !== false`，检查每个预期子项是否均出现在 `sub_items` 中；若有遗漏，直接拒绝推进并返回缺失 `item_id` 清单要求补齐；
    2. **显式理由约束**：当某子项状态为 `"skipped"` 或 `"failed"` 时，强制要求提供非空 `reason`；
    3. **部分失败拦截**：若存在 `"failed"` 子项且 `allow_partial_fail == false`（默认），禁止静默流转到下一节点，返回失败明细供宿主重试或挂起至 `needs_you` 由人类裁决。
- **Git 影子快照（零拷贝安全网）**：
  - 当进入 `permission: mutating` 节点时（以及该节点 `step_done` 前），对基线绑定的 Git 仓库执行底层无侵入快照：利用临时 `GIT_INDEX_FILE` 将当前工作区（含未暂存修改与新增跟踪文件）执行 `git add -A` → `git write-tree` → `git commit-tree` → `git update-ref refs/aether/snapshots/<task_id>/<node_id>/<before|after> <sha>`。
  - **快照范围**：创建快照时使用临时索引，保留原有的 `.git/index` 和 `HEAD`。可通过 `git diff <before_sha> <after_sha>` 查看节点变更。快照可能包含本地文件内容，不应公开分享快照引用。

### 4.3 `human` 门禁、回路熔断与 `non-destructive` 物理拦截规则
触发自动挂起至 `Needs You` 的四种条件：
1. 当前节点完成全部客观校验（全 `pass`）后，节点声明了 `guard.checkpoint == "human"`；
2. 当前任务的 `policy == "non_destructive"`（所有 Cron 定时任务默认策略），且即将进入 `permission == "mutating"` 的节点；
3. **循环/回退边（`backtrack`）防死循环熔断**：当目标节点累计进入次数即将超过 `max_node_visits`（默认 `3`），或所选回退边累计触发次数超过 `max_backtracks_per_edge` / `edge.max_triggers`（默认 `2`）时，拒绝继续自动打转，自动将任务挂起至 `needs_you`（`wait_reason = "exceeded_loop_limit"`）并附上历次尝试摘要交还人类裁决；
4. `fanout` 子项存在 `failed` 且达到重试上限需人工介入裁决时。

**挂起与唤醒行为**：
- `aether_step_done` 在单个 `BEGIN IMMEDIATE` 事务内把任务状态置为 `needs_you`，向宿主返回结构化响应：`{ status: "needs_you", wait_reason, approval_url: "http://127.0.0.1:7520/#workbench?task=tsk_xxx", cli_hint: "aether approve tsk_xxx" }`，宿主本轮对话自然结束，**绝不阻塞连接，零 `tmux` 依赖**。
- 当用户在 Web 点击「放行（Approve）」（若因回路熔断挂起，放行时自动为该节点扩充一次访问配额）或终端执行 `aether approve tsk_xxx`：
  - 状态推进至目标节点；
  - 若该任务源于无头调度（`source` 以 `cron:` 或 `headless:` 开头），`aetherd` 自动拉起对应的 Headless Runner 传入 `aether_next(task_id)` 跑完后续流程；
  - 若源于交互宿主（Cursor / DSH），状态变为 `ready`，用户在对话框回一句「继续」，AI 调 `aether_next` 即无缝领走下一节点简报。

### 4.4 双向同步并发控制、Staging 回写与防“回声风暴”机制
针对 `workflows/*.yaml`、`baselines/*.yaml`、`rejections.yaml` 与 Vault `.md` 共同面临的「磁盘监听 ↔ SQLite 镜像 ↔ API/Web 写回」双向链路，统一通过 `SerialWriteQueue` 严防竞态与死循环：
1. **单写者串行队列（Write Queue）与原子替换**：所有内部写盘与镜像同步任务均进入串行队列排队执行；写文件统一采用「同目录写入 `.tmp.<pid>.<nonce>` + `fsync` + `rename` 原子覆盖」，杜绝读到写了一半的残缺 YAML/Markdown。
2. **三元组回声抑制窗口 + 编辑器原子保存防抖**：
   - 每次内部写盘完成后，在内存登记 `(abs_path, mtime_ms, sha256, expire_at = now + 1500ms)` 抑制记录；
   - `fs.watch` 收到文件事件后先做 `150ms` 路径级防抖合并；若遇 Obsidian / IDE“先写临时文件删原文件再 rename”引发的瞬时 `ENOENT`，延迟二次复核确认后才判定是否为真实删除；若文件当前的 `(mtime_ms, sha256)` 命中抑制窗口或与数据库 `file_hash` 完全一致，直接静默跳过，彻底消灭“写回触发监听、监听又触发同步广播”的回声风暴。
3. **Staging 章节级定位与 SHA-256 乐观锁**：
   - Web 请求 `/api/proposals/:id/preview` 时生成 Unified Diff 并返回当前目标文件 `base_file_hash`（支持 `append_section`、`replace_section`、`new_doc` 三种模式）；
   - 点击「批准入库」时在串行写队列内二次核对磁盘文件实时 SHA-256 与 `base_file_hash` 是否一致，若期间已被 Obsidian 手改则拦截提示刷新合并，绝不静默冲掉人工改动。

### 4.5 无头调度健壮性（单飞锁、进程组超时回收与冷启动对账）
1. **单飞互斥锁（Overlap Guard）**：每个 `Automation` 默认 `allow_overlap = false`；触发前检查是否存在 `status = 'running'` 的同规则运行实例，若仍在运行则跳过本次调度并写入一条 `skipped_overlap` 审计记录。
2. **独立进程组与分级超时强杀**：`Spawner` 通过 `spawn(cmd, args, { detached: true })` 将外部 CLI 放入独立进程组；超出 `timeout_sec`（默认 `900s`）或用户手动终止时，向整个负进程组 `process.kill(-pid, 'SIGTERM')` 发送终止信号，宽限 `5s` 后若仍有残留子孙进程则发送 `SIGKILL`，彻底杜绝孤儿进程堆积。
3. **守护进程启动对账（Startup Reconciliation）**：`aetherd` 每次启动初始化时扫描 `automation_runs` 表中所有 `status = 'running'` 的遗留记录，用 `process.kill(pid, 0)` 检测真实进程存活状态；凡进程已消失者一律诚实订正为 `interrupted`（同步将关联 `running` 任务置为可恢复状态并追加系统事件）。

### 4.6 全链路前置敏感信息脱敏（`SecretRedactor`）
脱敏防线不依赖前端展示层自觉，而是前移至内核数据入口：
- **词典 + 规则双引擎**：自动收集所有 `*.local.yaml` 中 `secrets` 字段的非空明文值（长度 `>= 4`），叠加通用高危凭据正则（`sk-*`、Bearer Token、AWS/OSS AccessKey、`config.json` 常见密码/密钥键值对）。
- **四处强制拦截点**：① `Prompt Synthesizer` 输出节点简报前；② `store.ts` 写入 `task_events` 与 `memory_proposals` 前；③ MCP 工具组装返回文本前；④ 无头任务流式写入 `logs/runs/<run_id>.log` 前，全部强制经过 `redactor.redact(text)`，防止密钥泄露进大模型上下文或本地日志归档。

---

## 5. 跨宿主接入与接口契约

### 5.1 CLI 命令全集（`aether`）
| 命令 | 作用说明 |
|---|---|
| `aether init [--vault <path>]` | 初始化 `~/.aether/` 目录、写入默认 `config.yaml` 与标杆 `wf_review.yaml` / `demo.yaml`，注册并启动 macOS `~/Library/LaunchAgents/com.aether.daemon.plist` 常驻服务 |
| `aether serve` | 前台启动 `aetherd` 守护进程（供 LaunchAgent 或本地开发调试调用） |
| `aether status` | 查看 `:7520` 守护进程在线状态、已索引 Markdown 章节数、`Needs You` 待办数与近期定时任务状态 |
| `aether mcp` | 薄 `stdio` MCP 代理：检测 `127.0.0.1:7520` 未运行时，通过 `~/.aether/aetherd.lock`（`O_CREAT \| O_EXCL` 原子排他锁，含陈旧 PID 超时清理）竞争唯一拉起权，未抢到锁的并发进程退避轮询 `GET /api/health` 直至就绪，随后透明桥接 JSON-RPC 流量至 `/mcp` |
| `aether connect cursor` | 幂等更新 `~/.cursor/mcp.json`，注入 `aether` 服务（支持 Streamable HTTP 或 `aether mcp` stdio 桥接） |
| `aether connect dsh [--profile default]` | 向 DSH 配置注入 Aether MCP 及可选挂载 `@aether/dsh-plugin` overlay |
| `aether approve <id> [--note "..."]` | 在终端物理放行处于 `needs_you` 的任务门禁（`tsk_*`）或批准 Staging 经验入库（`prop_*`） |
| `aether reject <id> --reason "..." [--scope node\|baseline\|global]` | 打回任务门禁或将 Staging 提案打回沉淀至 `~/.aether/rejections.yaml` |

### 5.2 MCP 核心工具面契约（8 大正交能力域）

为保证大模型零失误调用，入参一律保持单层扁平结构，不搞嵌套 DSL：

1. **`aether_ready`**
   - **用途**：开场全局感知——返回当前 `Needs You` / `Ready` / `Running` 任务简表，以及可用的 `workflows` 和 `baselines` 列表。
   - **入参**：`{ include_completed?: boolean }`

2. **`aether_start`**
   - **用途**：启动新任务（指定 `workflow_id + baseline_id` 或 `freeform` 自由探索模式），立即创建事件流并返回首节点合成简报。
   - **入参**：`{ title: string, workflow_id?: string, baseline_id?: string, inputs?: Record<string, string>, depends_on?: string[], host?: "cursor" | "dsh" | "headless" }`

3. **`aether_next`**
   - **用途**：断线重连、上下文压缩后恢复现场、或在人类于 Web/CLI 放行门禁后继续推进，无损返回当前节点合成简报与历史已完成轨迹 + 本节点进展笔记。
   - **入参**：`{ task_id?: string }`（省略时自动选取最近活跃的可推进任务）

4. **`aether_step_done`**
   - **用途**：上报当前节点完成、结构化产出键值及分支 `outcome`；服务端自动跑 `guard.checks` 与 `fanout` 完整性校验（必要时记录 Git 影子快照），全部 `pass`、未超回路上限且无 `human` 门禁时直接返回下一节点合成简报；校验失败则留在原节点并返回逐项 `pass / fail / not_run` 报告；遇门禁或回路熔断则返回审批链接优雅收尾。
   - **入参**：`{ task_id: string, summary: string, outputs?: Record<string, unknown>, outcome?: string, sub_items?: Array<{ item_id: string, status: "done" | "skipped" | "failed", finding: string, reason?: string }> }`

5. **`aether_note`**
   - **用途**：在节点执行中途记录关键证据、标记已排除的错误假设（防上下文压缩后重查），或将任务标记为等待外部条件（`blocked`）。
   - **入参**：`{ task_id: string, text: string, abandoned?: boolean, mark_blocked?: boolean, blocked_reason?: string }`

6. **`aether_kb_search` & `aether_kb_read`**（两级按需知识检索对）
   - **`aether_kb_search` 入参**：`{ query: string, tags?: string[], vault_id?: string, limit?: number }`  
     **返回**：仅返回命中章节的 `[short_id, chunk_id, heading, trigger_text, rel_path, score]` 摘要列表，极省 Token。
   - **`aether_kb_read` 入参**：`{ id: string }`（支持 `short_id` 如 `kb_a1b2c3d4` 或语义路径 ID）  
     **返回**：对应 H2 章节或文档的完整 Markdown 原文与行号范围。

7. **`aether_asset_query`**
   - **用途**：毫秒级查询本地结构化研发资产。
   - **入参**：
     - `asset_type`: `"log_archive" | "git_window" | "session_archive"`
     - `query?`: 关键词过滤
     - `repo_or_archive_id?`: 基线中声明的仓库或日志仓 ID
     - `since?` / `until?` / `good_ref?` / `bad_ref?` / `path_prefix?`: 供 `git_window` 精确查询版本构建时间窗内的嫌疑提交列表（含 commit sha、时间、作者、标题与变更文件摘要）

8. **`aether_propose_memory`**
   - **用途**：将任务中发现的新故障指纹、有效命令或架构认知提交进 Web「待审经验池（Staging）」，绝不直接改写正式 Markdown。
   - **入参**：`{ task_id?: string, title: string, action_type: "append_section" | "replace_section" | "new_doc", target_rel_path: string, target_heading?: string, proposed_markdown: string, trigger_text?: string, evidence_summary: string }`

### 5.3 `@aether/dsh-plugin` 薄插件规格
- **职责边界**：绝不在 DSH 内存维护第二套状态机，所有状态统一读写 `127.0.0.1:7520`。
- **三大增强钩子**：
  1. **MCP 自动桥接**：加载插件时自动向当前 DSH 会话挂载 Aether 工具集；
  2. **上下文压缩自动注入**：监听会话新轮次/压缩恢复生命周期，若当前会话关联了活跃 `task_id`，自动注入最新 `aether_next` 状态锚点；
  3. **原生并发扇出辅助**：当节点简报包含 `fanout.enabled == true` 元数据时，向 DSH `workflow` 并行子代理提供标准汇总模板，子代理并发跑完各 `item_id` 后一次性聚合调用 `aether_step_done(sub_items)`。

### 5.4 本地 REST API 与 SSE 事件流（供 Web 工作台使用）
- `GET /api/health`：超轻量探针（供 `aether mcp` 冷启动等待与存活检查使用）。
- `GET /api/events`：带单调递增序号 `id: <seq>` 的 SSE 实时流（推送 `task:updated`、`proposal:updated`、`vault:synced`、`graph:updated`、`automation:log` 事件）。服务端保留最近 `500` 条环形缓冲并支持标准 `Last-Event-ID` 重连补齐；当浏览器休眠唤醒导致序号超出缓冲窗口（发生跳号）时，立即下发 `sync:resync_required` 事件触发前端拉取一次完整快照对齐状态。
- `GET /api/overview`：顶栏全局统计、当前最新 `event_seq` 与守护进程健康快照。
- `GET /api/tasks`、`POST /api/tasks`、`GET /api/tasks/:id`（含完整事件流、校验明细、Git 快照列表）、`POST /api/tasks/:id/approve`、`POST /api/tasks/:id/reject`、`GET /api/tasks/:id/snapshots/:snapId/diff`、`POST /api/tasks/:id/snapshots/:snapId/restore`。
- `GET /api/workflows`、`PUT /api/workflows/:id`（保存 YAML 并写回磁盘）、`PUT /api/workflows/:id/layout`（仅保存画布微调坐标至 `ui_graph_layouts`）、`POST /api/workflows/:id/preview-node`（传入 `node_id + baseline_id + mock_inputs` 实时返回合成简报与 Token 估算）。
- `GET /api/baselines`、`PUT /api/baselines/:id`。
- `GET /api/proposals`、`POST /api/proposals/:id/preview`、`POST /api/proposals/:id/approve`（支持传入用户在网页微调后的 `proposed_markdown` / `target_heading` 及 `base_file_hash`）、`POST /api/proposals/:id/reject`。
- `GET /api/vault/status`、`POST /api/vault/reindex`、`GET /api/vault/search`、`GET /api/rejections`、`PUT /api/rejections`、`GET /api/assets/:type`、`POST /api/assets/scan`。
- `GET /api/automations`、`POST /api/automations`、`PUT /api/automations/:id`、`POST /api/automations/:id/run`（立即一键触发）、`GET /api/automations/runs/:runId/logs`。

---

## 6. Web 个人工作台（四视图）界面与交互设计

整体视觉基调采用**高信噪比研发工作台风格**（清晰紧凑的排版、键盘友好、关键门禁与 Diff 高对比度突出，无花哨装饰动画，打开页面 10 秒看清全局）：

### 6.1 全局顶栏（Top Bar）
- 左侧：Aether 标识 + 四大视图页签切换（`工作台 Workbench` / `星图 Constellation` / `知识与资产 Vault & Assets` / `自动化 Automations`），其中 `工作台` 页签实时显示红色/琥珀色待办角标（`Needs You 任务数 + 待审经验数`）。
- 右侧：Vault 实时同步绿灯（显示已索引文档/章节数与最近同步秒数） + 「新建任务」快捷按钮。

### 6.2 视图一：工作台（Workbench · 默认首页）
采用「上/左：四栏多线程看板 + 下/右：待审经验池（Staging）」一屏双核心布局：
1. **四栏多线程看板**：
   - **`待你拍板 (Needs You)`**（高亮首栏）：卡片直接展示卡在哪个节点、校验通过情况（如 `2/2 checks pass`），提供一键 **「放行继续」** 与 **「打回重做（附意见）」** 按钮。
   - **`就绪可推进 (Ready)`**：所有前置依赖已解除、可直接由 Cursor / DSH 推进的任务（附一键复制恢复指令如 `继续推进任务 tsk_xxx`）。
   - **`后台运行中 (Running)`**：展示当前所处节点、并发扇出子项进度及实时最新进展笔记。
   - **`等待外部条件 (Blocked / Waiting)`**：展示阻塞原因（如等同事提供对端日志或等编译包）及一键解除阻塞按钮。
   - **点击任意任务卡片滑出详情抽屉**：完整回放事件时间轴、查看各节点 `pass / fail / not_run` 校验审计表、对比或一键还原 `mutating` 节点的 Git 影子快照 Diff。
2. **待审经验池（Staging Review Panel）**：
   - 左侧列表展示待审提案标题、来源任务与目标 Markdown 路径；
   - 右侧提供 **「目标路径/章节选择器 + 可直接编辑微调的提案正文框 + 实时目标文件 Diff 预览」**；
   - 底部两个明确主按钮：**「批准写入 Markdown」**（瞬间落盘并刷新 FTS5）与 **「打回进拒绝记忆」**（输入一句话避坑原因并选择作用域：`当前母图节点 [默认]` / `当前基线` / `全局`）。

### 6.3 视图二：星图（Constellation · 三层可视化关系画布）
- **顶部工具条**：选择当前母图（`wf_review` 等）+ 切换模拟预览基线（如 `demo`）+「自动重排布局（Dagre）」+「新建节点」+「保存更改」。
- **中心三层画布（`@xyflow/react`）**：
  - 中轴按 DAG 流向排布母图节点卡片（直观显示 `checkpoint: human` 门禁锁图标、`fanout` 并发徽标、`readonly/mutating` 标签，条件边与 `backtrack` 虚线回退边清晰区分）；
  - 选中节点时，两侧以高亮连线浮现其挂载的 **左侧 Baseline 键值卡** 与 **右侧本地 Markdown 知识卡 / 红线护栏卡**；支持直接在画布上拉线增删节点流转边或关联新的知识章节，手动拖拽微调后的位置自动静默存入 `ui_graph_layouts`。
- **右侧三合一抽屉（Inspector）**：
  - **Tab 1 · 节点属性表单**：编辑 `action`、`permission`、`fanout`、勾选 `baseline_keys`、搜索添加 `knowledge` 关联、配置 `guard.checks` 与 `checkpoint`。
  - **Tab 2 · 实时合成简报预览**：实时渲染 AI 在当前所选基线下进入该节点将收到的**逐字真实 Markdown 简报**，顶部显示 **预估 Token 数** 与命中的拒绝记忆条数。
  - **Tab 3 · 纯净 YAML 源码**：展示并支持直接编辑对应的 `workflows/<id>.yaml` 原文（双向联动，无任何画布坐标脏字段）。

### 6.4 视图三：知识与资产库（Vault & Assets）
分为四个清晰子面板：
1. **Markdown 双向同步监控**：展示挂载目录白名单、各目录文档数/H2 章节数、最近文件变更事件流与「全量重扫」按钮。
2. **两级检索命中测试台（FTS5 Playground）**：输入任意故障现象词，实时模拟 `aether_kb_search` 看命中排序与提取出的 `1 行触发特征`，点击展开验证 `aether_kb_read` 返回的单章节切片内容与 Token 占比。
3. **拒绝记忆管理（Rejection Memory）**：集中查看、启用/禁用、编辑或新增 `~/.aether/rejections.yaml` 中的避坑红线。
4. **本地研发资产概览**：查看已索引的历史日志包列表（支持按版本号/是否有报告筛选）、绑定 Git 仓库状态与本地 AI 会话归档统计。

### 6.5 视图四：定时与自动化中心（Automations）
- **规则与快捷执行卡片区**：预置每日任务摘要示例，绑定 `wf_summary`，默认禁用。
- **执行监控与日志区**：展示历次无头运行的耗时、退出状态、关联生成的 `task_id`（若触发 `non-destructive` 护栏停在 `Needs You`，提供一键跳往工作台放行链接），以及子进程实时流式日志查看器。

---

## 7. 分模块实施路线与验证清单

确认本 PRD 后，我们将严格按以下 **7 个递进模块** 逐步实现，**每完成一个模块立即跑通对应的自动化测试或真实命令验证后再推进下一模块**：

- **Module 1：工程底座、前置脱敏、串行写队列与 SQLite（WAL + FTS5）存储层**
  - 完成 `package.json`、TypeScript 前后端配置、共享 Zod Schema、`SecretRedactor` 前置脱敏器、`SerialWriteQueue`（原子重命名 + 三元组回声抑制窗口）、`~/.aether/` 目录规范与全部 SQLite 表/`BEGIN IMMEDIATE` 事务封装。
  - *验证*：`node --test` 验证数据库建表、并发写队列防回声、敏感词与 `.local.yaml` 前置脱敏掩码、以及事件流与状态投影的事务原子回滚通过。
- **Module 2：Vault 双向同步引擎、中文 Bigram FTS5 检索与 Staging 章节回写**
  - 完成 Markdown 解析器（兼容 Obsidian Frontmatter、H2 切块、`现象：` 触发特征自动提取、标题微调内容指纹续接）、纯 TS 中文二元预分词（`unicode61 + CJK Bigram` 同构检索）、`fs.watch` 原子保存防抖同步、Staging 预览 Diff 与 SHA-256 乐观锁回写、`rejections.yaml` 双向读写。
  - *验证*：用合成的缓存问题样例验证中文双字和多字短语检索、章节插入及哈希冲突拦截。
- **Module 3：标杆母图种子（`seeds/`）、三层图合成引擎、状态机、客观校验与 Git 影子快照**
  - **编写示例配置** `seeds/workflows/wf_review.yaml`、`wf_summary.yaml` 与 `seeds/baselines/demo.yaml`；完成 `workflows/*.yaml` 双向加载、确定性节点简报合成器（含前置脱敏与 Token 估算）、带回路上限熔断（`max_node_visits` / `max_backtracks`）与 `fanout` 完整性校验的状态机、四类受控客观校验器（严格输出 `pass / fail / not_run`）以及 `refs/aether/snapshots/*` 零侵入快照与回退。
  - *验证*：直接加载标杆 `wf_review.yaml` 与临时 Git 仓库，跑通变量注入、条件分支、回退超限自动熔断进 `needs_you`、`fanout` 漏报拦截、校验失败拦截及影子快照 Diff/Restore 测试。
- **Module 4：本地通用资产检索器（Asset Scanners）**
  - 完成 `log-scanner`（历史日志仓元数据与摘要索引）、`git-scanner`（版本时间窗提交检索）与 `session-scanner`（本地 AI 会话归档扫描）。
  - *验证*：对临时测试目录做只读扫描与毫秒级结构化查询验证。
- **Module 5：守护进程 `aetherd`、MCP Server（含 `aetherd.lock` 冷启动锁）与 CLI 工具链**
  - 完成 HTTP/SSE 服务（含单调 `seq` 与重连跳号对齐）、MCP 工具集（Streamable HTTP + 带 `O_CREAT | O_EXCL` 排他锁的薄 `stdio` 自动唤醒代理）、`aether init / serve / status / connect / approve / reject` CLI。
  - *验证*：验证多并发 `aether mcp` 冷启动仅拉起唯一守护进程，并通过真实 MCP Client 跑通 `wf_summary` 全链路闭环。
- **Module 6：Web 四视图个人工作台（Workbench / Constellation / Vault & Assets / Automations）**
  - 完成 React 19 + Vite + `@xyflow/react` + `dagre` 前端开发与生产构建托管，打通带 `seq` 对齐的 SSE 实时更新、Staging 内联编辑 Diff 审批与星图拖拽连线/合成预览。
  - *验证*：`tsc` 零报错、`vite build` 产物由 `:7520` 托管，实测全部 API、断线重连快照对齐与页面交互闭环。
- **Module 7：`@aether/dsh-plugin` 薄插件与 Cron 无头调度引擎**
  - 完成内置 Cron 调度器、可插拔无头 CLI Spawner（含单飞锁 `allow_overlap: false`、独立进程组超时 `SIGTERM -> SIGKILL` 回收、守护进程启动孤儿对账、`non-destructive` 拦截与放行后自动唤醒续跑）以及 `plugins/dsh-plugin` 构建。
  - *验证*：插件编译测试通过，验证子进程超时整组回收、模拟异常残留 PID 启动自动订正 `interrupted` 及定时无头任务闭环通过。
