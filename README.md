<div align="center">

<img src="apps/desktop/icon.svg" alt="Drongo" width="72" height="72" />

# Drongo

**Vendor-neutral multi-agent coding studio — One smart Lead, specialized Workers, independent Verification.**

*Complex orchestration inside. Effortless desktop workspace outside.*

[![Release](https://img.shields.io/github/v/release/functionayo-tech/drongo?style=flat-square&color=111113)](https://github.com/functionayo-tech/drongo/releases/latest)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-555?style=flat-square)](https://github.com/functionayo-tech/drongo/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Downloads](https://github.com/functionayo-tech/drongo/releases/latest) · [Architecture](docs/ARCHITECTURE.md) · [Agent CLI & MCP](docs/AGENT_CLI.md)

<br />

<img src="docs/preview-macos.jpg" alt="Drongo Desktop Workspace on macOS" width="100%" />

</div>

---

## Why Drongo?

Every coding model has different strengths: one is effortless to talk to and plan with, another dominates backend architecture and debugging, another shines at frontend aesthetics, and small or local models handle docs and routine edits at a fraction of the cost.

Running 4–5 coding terminals side by side quickly exhausts **human attention**.

Inspired by **DeepSeek's Super-agent** (Router–Worker decoupling, attention budget protection, Git worktree isolation) and **Magpie** (subscription pooling & quota awareness), **Drongo** turns heterogeneous multi-agent collaboration into a calm, local-first desktop studio and agent-native CLI:

- **Zero Hardcoding, Verifiable Roles** — Assign *any* CLI or HTTP model as **Lead (Commander)**, **Worker** (`backend` / `frontend` / `docs` / `tests` / `trivial`), or **Verifier**. Run `drongo verify` to check connectivity, permissions, structured output, and blind review integrity before dispatching real work.
- **Host-Observed Verification Gates** — Verifiers never take a worker's word for "tests passed." Drongo runs objective commands (`typecheck`, `test`, custom gates) in a secret-stripped environment, triggers bounded rework on `REJECT`, and merges only verified commits.
- **7 Built-in Adapters Out of the Box** — **Codex CLI**, **Claude Code CLI**, **Antigravity CLI (`agy`)**, **Gemini CLI**, **OpenCode CLI**, **Pi CLI (`pi`)**, and **OpenAI-compatible HTTP APIs** (OpenAI, DeepSeek, OpenRouter, Ollama, and **Magpie** gateway).
- **Layered `agent.md` Studio** — Customize global (`~/.config/drongo/`) and per-project (`.drongo/`) instructions by role or agent with a live **Compiled Prompt Inspector** — without ever modifying existing `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` files.
- **Native Desktop App + Agent CLI + MCP** — Use Drongo yourself as a clean Electron desktop app (Windows / macOS / Linux, Light & Dark, EN / 中文, isolated multi-project workspaces & task archiving), **or** expose your entire verified team to external agents via `drongo agent` and `drongo mcp`.

---

## Architecture

```mermaid
flowchart LR
    User["You / External Agent<br/>(Desktop App · CLI · MCP)"] --> Lead["Lead (Commander)<br/>Clarify · Plan · Summarize"]
    Lead --> Core["Orchestrator Core<br/>SQLite WAL · Layered agent.md · Router"]
    Core --> W1["Worker · Backend<br/>Isolated Git Worktree"]
    Core --> W2["Worker · Frontend<br/>Isolated Git Worktree"]
    Core --> W3["Worker · Small Model<br/>Docs / Routine Chores"]
    W1 & W2 & W3 --> Gate["Host Gate Runner<br/>Secret-Stripped Tests & Checks"]
    Gate --> Verifier["Independent Verifier<br/>PASS / REJECT + Evidence"]
    Verifier -->|"REJECT (bounded rework)"| Core
    Verifier -->|"PASS"| Delivery["Verified Branch & Diff<br/>One-Click Merge"]
```

---

## Key Features

| Area | What You Get |
|---|---|
| **Calm Desktop Workspace** | Single-workspace layout with isolated **Projects → Tasks** tree (rename, remove without touching disk, task archive/restore), live **Context Window Meters** per agent, hybrid **HTML+SVG Flow Canvas**, and on-demand slide-over drawers (`Esc` to close). |
| **Live Quotas & Cost Ledger** | Separates direct API spend from subscription windows with honest confidence tags (`Live` / `Local` / `Passive`). Reads Codex `5h`/`weekly` exact `%`, Antigravity `agy /statusline` exact `%` (`gemini` + `3p` windows), local Claude/Gemini activity, plus **Magpie** (`/v1/magpie/quotas`) and **OpenUsage** bridges. Customizable dock placement (`Hidden` by default). |
| **Role Verification (`doctor` & `verify`)** | Zero-cost `drongo doctor` discovers local CLIs (including Windows npm shims & `%LOCALAPPDATA%\agy\bin\agy.exe`) and shows copy-ready install hints; `drongo verify` grades each role binding (`pass` / `degraded` / `fail`). |
| **Layered `agent.md` Engine** | Compiles `Global Default → Global Agent → Project Shared → Project Role → Project Agent → Mandate` with strict permission intersections and read-only preservation of native `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`. |
| **Zero-Bloat Node 24 Core** | Built on Node 24 native `node:sqlite` (WAL mode + crash recovery), `node:http` SSE streaming with `Last-Event-ID`, and zero third-party backend runtime dependencies. |

---

## Quick Start

Requires **Node.js >= 24.0.0** and **Git**.

```bash
git clone https://github.com/functionayo-tech/drongo.git
cd drongo
npm install
npm run build
```

### 1. Check detected local agents
```bash
node apps/cli/dist/bin.js doctor
```

*(Optional)* Link `drongo` globally so you can run `drongo` from any repository:
```bash
npm link --workspace=drongo
```

### 2. Launch the Desktop App
```bash
# Launch native Electron desktop app (Windows / macOS / Linux)
npm run app

# Or open in your browser at http://127.0.0.1:4318
drongo ui
```

> Click **Sample Run** in the bottom-left corner to immediately explore a full multi-agent workflow (`REJECT → Rework → PASS`) without spending a single token.

### 3. Enable Live Exact Quotas (Optional)

- **OpenAI Codex**: Works automatically out of the box (reads local `rate_limits` telemetry).
- **Antigravity (`agy`)**: Run one command to connect the official `/statusline` hook:
  ```bash
  drongo setup agy-statusline
  ```
  Launch `agy` once and click **Refresh** in Drongo's Usage & Quotas drawer to see exact 5h & weekly bars.
- **Magpie Gateway**: Start [yetone/magpie](https://github.com/yetone/magpie) and set `DRONGO_MAGPIE_URL=http://127.0.0.1:3425`.

---

## Desktop App Packaging

Build a standalone desktop application directly on your OS:

```bash
# Windows (outputs apps/desktop/release/win-unpacked/Drongo.exe)
npm run build:desktop

# macOS (outputs .dmg / .zip in apps/desktop/release/)
npm run package:mac --workspace=@drongo/desktop
```

---

## Agent-First CLI & MCP Server

Drongo is built so other AI agents (Antigravity, Claude Code, Codex, Cursor, OpenCode, or scripts) can orchestrate your verified team programmatically.

### Machine-Readable CLI (`drongo agent`)

```bash
drongo agent roster --json
drongo agent quotas --json
drongo agent delegate --role worker --specialty backend --prompt "Add rate limiting" --json
drongo agent dispatch "Implement OAuth callback tests" --auto-approve --stream-json
```

### MCP Server (`drongo mcp`)

Add Drongo to any MCP-compatible host:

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

Exposes 5 tools: `drongo_roster`, `drongo_quotas`, `drongo_verify`, `drongo_delegate`, and `drongo_dispatch`. See [docs/AGENT_CLI.md](docs/AGENT_CLI.md) for full details.

---

## Roadmap

- [x] **Phase 1 (Shipped)**: Node 24 SQLite WAL core, 5 built-in adapters (`codex`, `claude`, `agy`, `gemini`, `openai-http`), layered `agent.md` compiler, Git worktree isolation, host-observed Gate + Verifier rework loop, multi-project isolation, task archiving, live Codex/Antigravity/Magpie quota probes, Electron desktop app (Windows/macOS), `drongo agent` CLI, and `drongo mcp`.
- [ ] **Phase 2**: ACP (Agent Client Protocol) adapter, concurrent multi-worker DAG execution with serial integration conflict rework, cross-platform CI release binaries.
- [ ] **Phase 3**: Pluggable external quota/adapter RPC ecosystem, GitHub Webhook & IM asynchronous triggers, optional container sandboxing, multi-model adversarial review.

---

## Acknowledgements & Inspiration

- [DeepSeek Harness / Super-agent Design Exploration](https://github.com/deepseek-ai/dsh-superagent-prototype) — Router–Worker decoupling & attention budget philosophy
- [yetone/magpie](https://github.com/yetone/magpie) — Subscription pooling & quota-aware local gateway
- [Agent Client Protocol (ACP)](https://agentclientprotocol.com) — Open protocol direction for editor–agent interoperability

## License

[MIT](LICENSE)
