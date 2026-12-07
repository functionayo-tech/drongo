# Drongo Agent CLI & MCP Reference

Drongo provides a machine-first CLI (`drongo agent`) and a native stdio MCP server (`drongo mcp`) so any external AI agent (Antigravity, Claude Code, Codex, Cursor, OpenCode, or CI automation) can inspect your verified team, check live subscription quotas, and delegate or dispatch verified multi-agent work.

## 1. Agent CLI (`drongo agent`)

All subcommands accept `--json` for structured output and return standard exit codes (`0` on success, non-zero on failure).

```bash
# Inspect verified team roster, roles, specialties, and default Commander/Verifier
drongo agent roster --json

# Check live local subscription quotas (Codex 5h/weekly exact %, Claude/Gemini/Antigravity rolling activity)
drongo agent quotas --json

# Delegate a single isolated step directly to the best-matched (or named) agent
drongo agent delegate \
  --role worker \
  --specialty backend \
  --prompt "Implement JWT refresh token family revocation with unit tests" \
  --json

# Read prompt from stdin
cat task.md | drongo agent delegate --role verifier --prompt - --json

# Run a full Commander -> Worker -> Host Gate -> Verifier workflow with JSONL streaming
drongo agent dispatch "Add dark mode toggle with persistence" \
  --auto-approve \
  --stream-json

# Check run status or resolve a verified delivery
drongo agent status <runId> --json
drongo agent deliver <runId> --action merge --json
```

## 2. MCP Server (`drongo mcp`)

Configure Drongo as a stdio MCP server in any MCP-capable host (Antigravity, Claude Code, Codex, Cursor):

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

Exposed MCP tools:
- `drongo_roster` — List configured agents, roles, specialties, and verification grades.
- `drongo_quotas` — Read live subscription quota windows and rate-limit health.
- `drongo_verify` — Verify an agent profile for `commander`, `worker`, or `verifier`.
- `drongo_delegate` — Delegate a single scoped task to a specialized Drongo agent with layered `agent.md`.
- `drongo_dispatch` — Dispatch a full multi-agent run with objective Gate + Verifier acceptance.
