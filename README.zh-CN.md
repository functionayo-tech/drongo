<div align="center">

<img src="apps/desktop/icon.svg" alt="Drongo" width="72" height="72" />

# Drongo（卷尾鸟）

**零厂商锁定的多 Agent 协作编排工作室 — 主控统筹、专长分工、独立验收。**

*内部极强，对外极简。把复杂的多模型调度、分支隔离与质量把关，收敛成一个安静好用的本地桌面应用。*

[![Release](https://img.shields.io/github/v/release/functionayo-tech/drongo?style=flat-square&color=111113)](https://github.com/functionayo-tech/drongo/releases/latest)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-555?style=flat-square)](https://github.com/functionayo-tech/drongo/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[English](README.md) · **简体中文** · [下载安装包](https://github.com/functionayo-tech/drongo/releases/latest) · [架构设计](docs/ARCHITECTURE.md) · [Agent CLI 与 MCP 文档](docs/AGENT_CLI.md)

<br />

<img src="docs/preview-macos.jpg" alt="Drongo macOS 桌面工作台预览" width="100%" />

</div>

---

## 为什么做 Drongo？

每个 AI 编码模型的长板完全不同：有的模型沟通理解成本最低、适合做需求拆解；有的模型后端逻辑和调试极强；有的前端审美出众；而小模型或本地模型处理文档和常规改动性价比极高。

但如果同时盯 4~5 个终端窗口来回切上下文，**人类的注意力很快就会被耗干**。

受 **DeepSeek Super-agent**（Router–Worker 解耦、人类注意力预算保护、Git Worktree 隔离）与 **Magpie**（多订阅池与限额路由）启发，**Drongo** 将“主控派单 → 异构员工执行 → 独立验收把关”的模式沉淀为一个本地优先的开源桌面工作台与 Agent 专属 CLI：

- **零硬编码、角色可校验**：绝不把任何厂商写死为“老板”或“员工”。任意 CLI 或 HTTP 模型都可配置为主控（Lead）、执行（Worker，支持 `backend`/`frontend`/`docs`/`tests`/`trivial` 专长路由）或验收（Verifier），派单前可通过 `drongo verify` 真实校验能力与权限边界。
- **独立客观验收闭环**：不轻信模型口头声称的“测试通过”。Drongo 在剥离敏感密钥的独立环境运行 `typecheck` / `test` 等客观检查，验收官对照目标条款与实测证据出具 `PASS` / `REJECT` 并触发有限轮次自动返工，验过才交付。
- **开箱内置 7 大驱动**：**Codex CLI**、**Claude Code CLI**、**Antigravity CLI (`agy`)**、**Gemini CLI**、**OpenCode CLI**、**Pi CLI (`pi`)** 与 **OpenAI 兼容 HTTP API**（覆盖 OpenAI、DeepSeek、OpenRouter、Ollama 与 **Magpie** 网关）。
- **分层 `agent.md` 指令工作室**：支持按全局（`~/.config/drongo/`）与项目级（`.drongo/`）分别为角色或单 Agent 编写规则，并提供**最终生效指令透视预览**；严禁改动仓库原有的 `AGENTS.md`、`CLAUDE.md` 与 `GEMINI.md`。
- **原生桌面 App + Agent CLI + MCP**：既可作为原生 Electron 桌面应用日常使用（Windows / macOS / Linux，深浅双主题、中英双语、多项目隔离、任务归档），也能通过 `drongo agent` 与 `drongo mcp` 直接给其他 AI Agent 调用。

---

## 系统架构

```mermaid
flowchart LR
    User["开发者 / 外部 Agent<br/>(桌面 App · CLI · MCP)"] --> Lead["主控 (Lead / Commander)<br/>澄清意图 · 拆解计划 · 汇报结果"]
    Lead --> Core["编排核心 (Orchestrator Core)<br/>SQLite WAL · 分层 agent.md · 智能路由"]
    Core --> W1["执行 · 后端主力<br/>独立 Git Worktree"]
    Core --> W2["执行 · 前端审美<br/>独立 Git Worktree"]
    Core --> W3["执行 · 低成本小模型<br/>文档 / 轻量改动"]
    W1 & W2 & W3 --> Gate["独立 Gate 执行器<br/>剥离密钥运行客观测试"]
    Gate --> Verifier["独立验收官 (Verifier)<br/>PASS / REJECT + 实测证据"]
    Verifier -->|"REJECT（自动返工）"| Core
    Verifier -->|"PASS"| Delivery["已验收结果分支与 Diff<br/>一键合入"]
```

---

## 核心特性

- **极简桌面工作台**：单主工作台 + 按需侧滑抽屉（`Esc` 秒关不丢对话）；左侧支持多项目隔离（浏览选目录、重命名、安全移除不删本地文件）与任务归档/恢复；内置实时 **Agent 上下文窗口占用条**、**HTML+SVG 混合协作流程图（支持全屏展开）** 与 Diff 审阅。
- **真实用量与订阅额度**：严格区分 API 实付费用与订阅窗口限额；原生支持读取 Codex `5h`/`周` 精确百分比、通过官方 `/statusline` 钩子同步 Antigravity 精确百分比（含 `gemini` 与 `3p` 窗口）、本地会话活跃统计，并支持桥接 **Magpie**（`/v1/magpie/quotas`）与 **OpenUsage**；默认隐藏不打扰，可在「布局」中自由选择停靠位置。
- **零外部后端依赖**：基于 Node 24 原生 `node:sqlite`（WAL 模式与崩溃恢复）、SSE 断点补读，无 C++ 本地编译痛点，跨 Windows / macOS / Linux 开箱即用。

---

## 30 秒快速上手

环境要求：**Node.js >= 24.0.0** 与 **Git**。

```bash
git clone https://github.com/functionayo-tech/drongo.git
cd drongo
npm install
npm run build
```

### 1. 探测本机已装 Agent 环境
```bash
node apps/cli/dist/bin.js doctor
```
*(可选)* 全局链接 `drongo` 命令，以便在任意项目目录直接运行：
```bash
npm link --workspace=drongo
```

### 2. 启动桌面应用
```bash
# 启动原生 Electron 桌面应用（Windows / macOS / Linux）
npm run app

# 或在浏览器打开 http://127.0.0.1:4318
drongo ui
```
> 点击左下角 **示例演练（Sample Run）** 即可零费用体验完整的「拒绝 → 自动返工 → 验收通过」多 Agent 协作流。

### 3. 开启订阅实时精确限额（可选）
- **OpenAI Codex**：零配置自动读取本机 `rate_limits` 精确百分比与重置倒计时。
- **Antigravity (`agy`)**：一键挂载官方 `/statusline` 钩子：
  ```bash
  drongo setup agy-statusline
  ```
  启动一次 `agy` 后，在 Drongo 限额面板点「刷新」即可看到精确 5h 与周限额进度条。
- **Magpie 网关**：启动 [yetone/magpie](https://github.com/yetone/magpie) 后自动探测默认网关 `http://127.0.0.1:3425`（也可自定义 `DRONGO_MAGPIE_URL` / `MAGPIE_BASE_URL`）。

---

## 桌面应用打包

```bash
# Windows（产物位于 apps/desktop/release/win-unpacked/Drongo.exe）
npm run build:desktop

# macOS（产物位于 apps/desktop/release/ 下的 .dmg / .zip）
npm run package:mac --workspace=@drongo/desktop
```

---

## 给 AI Agent 使用的 CLI 与 MCP 入口

支持其他 AI Agent（Antigravity、Claude Code、Codex、Cursor、OpenCode 等）直接调用 Drongo 团队：

```bash
drongo agent roster --json
drongo agent quotas --json
drongo agent delegate --role worker --specialty backend --prompt "实现限流中间件" --json
drongo agent dispatch "补齐登录刷新单测并更新文档" --auto-approve --stream-json
```

在任意支持 MCP 的客户端中配置 stdio MCP Server：

```json
{
  "mcpServers": {
    "drongo": {
      "command": "drongo",
      "args": ["mcp"]
    }
  }
}
```

完整说明见 [docs/AGENT_CLI.md](docs/AGENT_CLI.md)。

---

## 开源协议

[MIT](LICENSE)
