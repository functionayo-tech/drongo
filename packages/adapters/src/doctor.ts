import { runManagedProcess } from '@drongo/runtime';
import type { AdapterKind, DoctorReport } from '@drongo/protocol';
import { codex } from './codex.js';
import { claude } from './claude.js';
import { antigravity } from './antigravity.js';
import { gemini } from './gemini.js';
import { opencode } from './opencode.js';
import { pi } from './pi.js';
import { openaiHttp } from './openai-http.js';
import type { AgentAdapter } from './types.js';
export const adapters: Record<AdapterKind, AgentAdapter> = {
  codex,
  claude,
  antigravity,
  gemini,
  opencode,
  pi,
  'openai-http': openaiHttp
};
export function getInstallHint(adapter: AdapterKind, platform: NodeJS.Platform = process.platform): string {
  switch (adapter) {
    case 'codex':
      return 'npm i -g @openai/codex';
    case 'claude':
      return 'npm i -g @anthropic-ai/claude-code';
    case 'antigravity':
      return platform === 'win32'
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    case 'gemini':
      return 'npm i -g @google/gemini-cli';
    case 'opencode':
      return 'npm i -g opencode-ai';
    case 'pi':
      return 'npm i -g @mariozechner/pi-coding-agent';
    case 'openai-http':
      return 'set OPENAI_API_KEY (or start Ollama / Magpie gateway)';
  }
}
export async function runDoctor(cwd: string): Promise<DoctorReport> {
  const warnings: string[] = [];
  let gitVersion: string | undefined,
    sqliteReady = false;
  const [tools, git] = await Promise.all([Promise.all(Object.values(adapters).map(async a => {
    const installHint = getInstallHint(a.kind);
    try {
      const result = await a.discover(cwd);
      return {
        ...result,
        installHint
      };
    } catch (error) {
      return {
        adapter: a.kind,
        label: a.kind,
        detected: false,
        authHint: 'unknown' as const,
        notes: String(error),
        installHint
      };
    }
  })), runManagedProcess({
    command: 'git',
    args: ['--version'],
    cwd,
    timeoutMs: 5000
  }).catch(() => undefined)]);
  if (git?.exitCode === 0) {
    gitVersion = git.stdout.trim();
  } else {
    warnings.push('Git unavailable');
  }
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.prepare('SELECT 1').get();
    db.close();
    sqliteReady = true;
  } catch (error) {
    warnings.push(String(error));
  }
  if (!tools.some(t => t.detected)) warnings.push('No agent detected');
  return {
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    nodeVersion: process.version,
    gitVersion,
    sqliteReady,
    tools,
    warnings
  };
}
