# dsh-bridge（Antigravity ↔ DeepSeek Harness 专用桥接插件）

> **非官方与定位声明**：本项目为**独立第三方社区插件，与Google Antigravity官方及DeepSeek官方均无任何隶属关系，也不同于官方内置或官方发布的通用客户端**。本插件定位单一明确：**专门用于在Antigravity（Gemini）与本机DeepSeek Harness（DSH Desktop）之间建立本地桥接联动**，仅通过本机回环地址（`127.0.0.1`）调用DSH官方开放的`@agents-anywhere/dsh-agent-bridge`（MeshCall + ACP v1）协议，不收集、上传或暴露任何凭证与数据。

零外部依赖、高可移植的Antigravity本地插件，专门用于对接本机**DeepSeek Harness（DSH Desktop）**，让Antigravity（Gemini）直接调度本机DSH执行任务、实时同步会话、处理审批/提问与中途插话。

## 特性

- **零npm依赖、免编译**：纯Node.js ESM（依赖Node 22+原生全局`WebSocket`），拷贝即用，无需`npm install`。
- **零硬编码、跨机器可移植**：不保存任何盘符、用户名、端口、实例ID或token；运行时自动扫描`~/.agents-anywhere/dsh-agent-bridge/endpoints/*.json`并选择最新存活的DSH实例。
- **token严格隔离**：凭证仅在本地MCP进程内存中用于WebSocket握手鉴权，绝不返回给模型上下文、不落日志。
- **零轮询事件驱动唤醒（极省Gemini tokens）**：长任务发单后不再反复调用`dsh_poll_session`空转，而是用后台`scripts/wait-session.mjs`监听本机原子状态文件，等待期间0 Gemini token消耗，DSH一完成或一遇到审批立刻唤醒Gemini 1次并带回紧凑结果；等待期间支持Gemini与DSH真正双端并行。

## 带回家/换机部署步骤（1分钟搞定）

### 前置条件
1. 目标电脑已安装并运行**DSH Desktop**（默认内置启用`@agents-anywhere/dsh-agent-bridge`）；
2. 目标电脑已安装**Node.js 22+**（终端执行`node -v`确认）。

### 方式A：一键安装脚本（推荐）
解压`dsh-bridge-v1.1.2.zip`后，进入解压出的`dsh-bridge`目录：
- **Windows（PowerShell）**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  ```
- **macOS / Linux**：
  ```bash
  bash ./install.sh
  ```
脚本会自动检查Node版本、安装到`~/.gemini/config/plugins/dsh-bridge/`，并自动执行一次只读连通自检（不消耗模型额度）。

### 方式B：手动拷贝
直接把整个`dsh-bridge`文件夹复制到目标电脑的Antigravity插件目录：
- Windows：`C:\Users\<你的用户名>\.gemini\config\plugins\dsh-bridge\`
- macOS / Linux：`~/.gemini/config/plugins/dsh-bridge/`

安装完成后，在Antigravity左侧打开**Plugins**确认**DSH Agent Bridge**已启用即可直接使用。

## 内置触发词与协作闭环（`rules/AGENTS.md`自动生效）

插件启用后，以下规则会自动生效：
- **强制派给DSH**：消息带`@dsh`、`让DSH…`、`交给DSH…`、`派给DSH…`、`叫DSH…`、`用DSH做…`
  - 标准闭环：**Gemini宏观拆解与派单（优先复用同主题已有会话、优先复用现有工具/可执行文件不重造轮子） → DSH自行实现与自测验证 → 修改后Gemini+DSH双端复核 → 复核通过后由Gemini指挥后续步骤**。
- **协同/交叉验证**：消息带`联动DSH`、`和DSH并行`、`双端复核`、`找DSH交叉验证`、`DSH第二意见`、`接管DSH会话`、`给DSH插话`。

## 可选环境变量

| 变量名 | 说明 |
|---|---|
| `DSH_BRIDGE_ENDPOINTS_DIR` | 自定义`endpoints`目录路径（默认`~/.agents-anywhere/dsh-agent-bridge/endpoints`） |

## 工具清单

| 工具 | 作用 | 是否消耗额度 |
|---|---|---|
| `dsh_health_check` | 检查Node版本、发现存活DSH实例并验证`info`+`initialize` | 否 |
| `dsh_list_sessions` | 列出DSH会话（支持按`cwd`过滤） | 否 |
| `dsh_create_session` | 在指定目录预创建DSH会话 | 否 |
| `dsh_resume_session` | 接管/跟随已有DSH会话（可选是否回放历史） | 否 |
| `dsh_send_task` | 向DSH派发任务（支持`waitMs`等待或提前返回交互请求） | 是 |
| `dsh_poll_session` | 轮询任务进展、工具调用、增量事件与待处理审批/提问 | 否 |
| `dsh_steer` | 向正在执行的DSH轮次中途插话 | 是 |
| `dsh_respond_permission` | 回复DSH的权限审批请求 | 否 |
| `dsh_respond_question` | 回复DSH的表单提问请求 | 否 |
| `dsh_set_config` | 切换模型、推理强度、权限或Plan模式 | 否 |
| `dsh_cancel` | 取消当前会话正在执行的任务 | 否 |

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源，按“现状”提供，不附带任何明示或暗示担保。
