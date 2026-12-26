# 快速开始

## 先用独立的临时环境

从源码目录依次运行。若第一步失败，先切换到自带 SQLite FTS5 的 Node 构建，无需修改知识库。安装前检查并不读取个人文件。

```sh
node scripts/check-runtime.mjs
bun install --frozen-lockfile --ignore-scripts
npm run build
node dist/server/cli.js doctor
npm run demo
```

1. 打开终端产生的本机链接。链接两分钟内只能使用一次，不要发到聊天或工单。
2. 点击「试用文档评审」。观察清单缺项时的拦截，修复后切换会话。演示会重新打开自己独立的数据库。
3. 核对最初的笔记，完成 B 章模拟复核。接受报告只结束任务。清除演示或额外确认写入示例库。
4. 用 Ctrl+C 结束演示进程。正常退出会移除整个临时环境。单次网页演示会在半小时后清理。强制杀进程可能留下系统临时目录中的演示文件。

## 调用本机服务

如果使用源码，将下文的 `aether` 替换成 `node dist/server/cli.js`。在新终端中使用相同的 `--home` 和端口。推荐从前台启动。

```sh
aether serve
aether pair
aether status
aether stop
```

`serve` 持续占用当前终端。后面三个命令分别用于重新配对、查看状态、停止服务，按需在另一个终端运行。浏览器会话有效八小时。点击「断开」会撤销该浏览器会话。配对失效时，在原审批页粘贴新的配对链接即可保留原任务地址。

`aether init` 会启动后台服务。仅当明确提供 `--launchd` 时才尝试安装 macOS 登录自启。在已有 LaunchAgent 的电脑上，单独停止进程可能触发自动重启。若确定要移除自启，先在系统登录项中关闭，核对并卸载本人安装的 `com.aether.daemon` 后再移除对应 plist。普通试用无需此步骤。

### 自定义目录

```sh
aether serve --home ~/.aether-personal --vault ~/Notes --port 7523
aether pair --home ~/.aether-personal --port 7523
```

`--vault` 只在首次生成配置时生效。已有环境请编辑数据目录里的 `config.yaml` 并重启。`--port` 只覆盖本次进程，如需长期使用，在配置中设置 `server.port`。仅支持本机回环地址。每个环境使用不同的端口，避免交叉连接。

## 安装包、开发和清理

- 执行 `npm run verify` 进行完整验证。`npm pack --ignore-scripts` 可以在本机构建可安装的压缩包。安装本地压缩包后即可使用 `aether` 命令。没有要求将其上传到任何注册表。
- 开发态 Web 默认使用 5175 端口，代理到 7520。用 `aether pair` 获取链接，把完整链接粘贴进开发工作台的配对表单。修改后端若仅使用 Vite，请保留相同的代理目标。
- 升级前停止服务，备份整个数据目录。旧任务如果缺少不可变的流程版本，会提示先预览再切换。切换会从入口重做，旧的输出与检查保留在历史中。无法确认时可以保留旧库，另建环境。
- 卸载前先移除宿主连接，停止服务，核对要保留的 Markdown 及备份。删除程序不会自动删除知识库。仅清理自己创建的数据目录，勿删除映射到其他位置的笔记。
- `aether doctor` 只输出运行时、平台、搜索能力和构建状态。缺依赖先核对 Node 与 Bun，再检查配置目录、端口和配对状态。
