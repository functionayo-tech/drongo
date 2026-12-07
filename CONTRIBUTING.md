# Contributing to Drongo

Thank you for your interest in contributing to **Drongo**!

## Prerequisites

- **Node.js >= 24.0.0** (Drongo uses built-in `node:sqlite`, `node:test`, and ESM with zero native C++ build steps)
- **Git**

## Local Development

```bash
npm install
npm run build
npm test
```

Launch the desktop app in development mode:

```bash
npm run app
```

Or iterate on the React frontend with Vite HMR alongside a running `drongo ui` backend:

```bash
node apps/cli/dist/bin.js ui --port 4318 --no-open
npm run dev:studio
```

## Workspace Structure

- `packages/protocol` — Shared TypeScript domain models, API/SSE contracts, and golden replay fixtures
- `packages/runtime` — Managed Git worktrees, cross-platform process execution & cleanup, isolated Gate runner
- `packages/adapters` — CLI/HTTP agent adapters, environment `doctor`, role `verify`, and live quota probes
- `packages/core` — SQLite WAL state machine, multi-project registry, layered `agent.md` compiler, explainable router
- `apps/cli` — `drongo` CLI, local loopback HTTP/SSE server, `drongo agent`, and `drongo mcp`
- `apps/studio` — React + Vite local workspace UI
- `apps/desktop` — Electron native desktop wrapper (Windows / macOS / Linux)

## Pull Request Checklist

1. Run `npm run build` and `npm test` cleanly with zero failures.
2. Never hardcode vendor/model roles — keep every capability adapter-driven and verifiable.
3. Never read private auth/OAuth credentials or mutate repository-owned `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` files.
4. Add unit or integration tests for new adapters, state transitions, or API routes.
