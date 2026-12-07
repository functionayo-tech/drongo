# Drongo Architecture Blueprint

## 1. Core Philosophy

Drongo is a **vendor-neutral, local-first multi-agent coding orchestrator and visual studio**:

- **Complex inside, effortless outside**: Internal complexity (DAG state machine, SQLite WAL persistence, managed Git worktrees, layered `agent.md` compilation, Windows process-tree cleanup, independent objective gates) is hidden behind three user-facing concepts: **Team**, **Task**, and **Delivery**.
- **Zero hardcoding**: Any CLI or HTTP API model can serve as **Commander (Boss)**, **Worker** (tagged by specialty & cost tier), or **Verifier (QA Gate)**. Every role assignment is backed by executable `drongo verify` checks (`pass` / `degraded` / `fail`).
- **Attention budget protection**: Workers never spam the user directly. Only high-signal events (plan approval, blocking decisions with concrete options, final verified delivery) surface in the Boss chat; live logs and diffs live in the visual DAG inspector.
- **Host-observed truth**: Verifiers never trust an agent's self-reported "tests passed" text. Objective commands execute in an isolated Gate Runner (`host_observed`), and every Verdict binds immutably to `(base_sha, candidate_sha, mandate_hash, gate_bundle_hash)`.

## 2. Tech Stack

- **Runtime**: Node.js >= 24 (Full-Stack TypeScript, npm workspaces, native built-in `node:sqlite` with WAL mode — zero C++ toolchain required).
- **Frontend**: React 19 + Vite + TypeScript served directly by `drongo ui` (with SSE `Last-Event-ID` streaming).
- **Distribution**: `npx drongo` / `npm i -g drongo` plus Node SEA standalone binaries in GitHub Releases.

## 3. Built-in MVP Adapters

1. **Codex CLI (`codex`)**: `codex exec --json` + explicit `codex exec resume <thread_id>`.
2. **Claude Code CLI (`claude`)**: `claude -p --output-format stream-json --verbose` with `--append-system-prompt <rules>` and optional `--resume <session_id>`. Rules over 16,000 characters precede the task on stdin.
3. **Antigravity CLI (`agy`)**: `agy --add-dir <abs-worktree> --output-format stream-json -p <prompt>`.
4. **Gemini CLI (`gemini`)**: `gemini --output-format stream-json --prompt <prompt>` + `--resume <session_id>`.
5. **OpenAI-Compatible HTTP API (`openai-http`)**: OpenAI, DeepSeek, OpenRouter, Ollama, and **Magpie** local gateway.

## 4. Layered `agent.md` Precedence

`Global Default (~/.config/drongo/agent.md)` → `Global Agent (~/.config/drongo/agents/<id>/agent.md)` → `Project Shared (.drongo/agent.md)` → `Project Role (.drongo/roles/<role>/agent.md)` → `Project Agent (.drongo/agents/<id>/agent.md)` → `Runtime Mandate`.

Style keys override downstream; security permissions (paths, write, command execution, budget) take the **strict intersection**. Existing `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` files are never modified or overwritten.
