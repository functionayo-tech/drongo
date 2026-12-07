import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runManagedProcess } from '@drongo/runtime';
import type { AdapterKind, DiscoveredModels, ModelOption } from '@drongo/protocol';
import { fallbackBinary, object, str } from './cli.js';

export interface DiscoverModelsOptions {
  codexHome?: string;
  claudeConfigDir?: string;
  endpoints?: string[];
  magpieBaseUrl?: string;
  skipCli?: boolean;
  skipNetwork?: boolean;
}

function dedupeModels(items: ModelOption[]): ModelOption[] {
  const seen = new Map<string, ModelOption>();
  seen.set('default', { id: 'default', label: 'default', source: 'builtin' });
  for (const item of items) {
    const id = item.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.set(id, { id, ...(item.label ? { label: item.label } : {}), ...(item.source ? { source: item.source } : {}) });
  }
  return [...seen.values()];
}

export function parseAgyModels(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^usage\b/i.test(line)) continue;
    const parts = line.split(/\t+/);
    const id = parts[0]?.trim();
    if (!id || /\s/.test(id) || id.startsWith('-')) continue;
    const label = parts[1]?.trim();
    out.push({ id, ...(label ? { label } : {}), source: 'agy-cli' });
  }
  return out;
}

export function parseOpenCodeModels(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes(' ') || !line.includes('/')) continue;
    if (/^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(line)) {
      out.push({ id: line, source: 'opencode-cli' });
    }
  }
  return out;
}

export function parsePiModels(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^provider\b/i.test(line) || /^[-=]+$/.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length >= 2 && /^[a-z0-9._-]+$/i.test(cols[0]) && /^[a-z0-9._:/-]+$/i.test(cols[1])) {
      const id = cols[1].includes('/') ? cols[1] : `${cols[0]}/${cols[1]}`;
      out.push({ id, source: 'pi-cli' });
    }
  }
  return out;
}

export function parseGeminiModels(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = rawLine.match(/^([a-z0-9][a-z0-9._-]*)\s+\(([^)]+)\)\s*$/i);
    if (m?.[1]) {
      const id = m[1].trim();
      const label = m[2].trim();
      out.push({ id, ...(label && label !== id ? { label } : {}), source: 'gemini-cli' });
    }
  }
  if (out.length > 0) return out;
  const matches = stdout.match(/\bgemini-[a-z0-9._-]+\b/gi) ?? [];
  for (const id of matches) {
    out.push({ id, source: 'gemini-cli' });
  }
  return out;
}

export function parseCodexModelsCache(rawJson: string): ModelOption[] {
  try {
    const parsed = object(JSON.parse(rawJson));
    const list = Array.isArray(parsed.models) ? parsed.models : [];
    const out: ModelOption[] = [];
    for (const entry of list) {
      const m = object(entry);
      const slug = str(m.slug) || str(m.id);
      if (!slug) continue;
      const display = str(m.display_name) || str(m.name);
      out.push({ id: slug, ...(display ? { label: display } : {}), source: 'codex-cache' });
    }
    return out;
  } catch {
    return [];
  }
}

export function parseOpenAiModelsPayload(payload: unknown, source = 'http-models'): ModelOption[] {
  const root = object(payload);
  const rows = Array.isArray(payload) ? payload : Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : [];
  const out: ModelOption[] = [];
  for (const row of rows) {
    if (typeof row === 'string' && row.trim()) {
      out.push({ id: row.trim(), source });
      continue;
    }
    const m = object(row);
    const id = str(m.id) || str(m.name) || str(m.model);
    if (!id) continue;
    const label = str(m.display_name) || str(m.label);
    out.push({ id, ...(label ? { label } : {}), source });
  }
  return out;
}

function readCodexLocalModels(codexHome: string): ModelOption[] {
  const out: ModelOption[] = [];
  const configToml = join(codexHome, 'config.toml');
  if (existsSync(configToml)) {
    try {
      const content = readFileSync(configToml, 'utf8');
      const m = content.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (m?.[1]) out.push({ id: m[1].trim(), source: 'codex-config' });
    } catch { /* ignore */ }
  }
  const cacheFile = join(codexHome, 'models_cache.json');
  if (existsSync(cacheFile)) {
    try {
      out.push(...parseCodexModelsCache(readFileSync(cacheFile, 'utf8')));
    } catch { /* ignore */ }
  }
  return out;
}

function readClaudeLocalModels(claudeConfigDir: string): ModelOption[] {
  const out: ModelOption[] = [];
  const settingsFile = join(claudeConfigDir, 'settings.json');
  if (existsSync(settingsFile)) {
    try {
      // Read ONLY non-sensitive model name fields; never read tokens or auth keys.
      const parsed = object(JSON.parse(readFileSync(settingsFile, 'utf8')));
      const env = object(parsed.env);
      for (const candidate of [
        str(parsed.model),
        str(env.ANTHROPIC_MODEL),
        str(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
        str(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
        str(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
      ]) {
        if (candidate?.trim()) out.push({ id: candidate.trim(), source: 'claude-settings' });
      }
    } catch { /* ignore */ }
  }
  out.push(
    { id: 'opus', label: 'Claude Opus (alias)', source: 'claude-alias' },
    { id: 'sonnet', label: 'Claude Sonnet (alias)', source: 'claude-alias' },
    { id: 'haiku', label: 'Claude Haiku (alias)', source: 'claude-alias' },
  );
  return out;
}

async function fetchHttpModels(baseUrl: string, source: string, timeoutMs = 1200): Promise<ModelOption[]> {
  try {
    const clean = baseUrl.replace(/\/+$/, '');
    const withV1 = /\/v\d+$/i.test(clean) ? clean : `${clean}/v1`;
    const url = new URL(`${withV1}/models`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [];
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!res.ok) return [];
    return parseOpenAiModelsPayload(await res.json(), source);
  } catch {
    return [];
  }
}

async function runCliModelProbe(binary: string, args: string[], timeoutMs = 12000): Promise<string> {
  try {
    const command = fallbackBinary(binary) ?? binary;
    const res = await runManagedProcess({ command, args, timeoutMs });
    return res.exitCode === 0 ? res.stdout : '';
  } catch {
    return '';
  }
}

export async function discoverModels(options: DiscoverModelsOptions = {}): Promise<DiscoveredModels> {
  const codexHome = options.codexHome ?? (process.env.CODEX_HOME || join(homedir(), '.codex'));
  const claudeConfigDir = options.claudeConfigDir ?? (process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  const magpieBase = options.magpieBaseUrl ?? (process.env.DRONGO_MAGPIE_URL || process.env.MAGPIE_BASE_URL || process.env.MAGPIE_URL || 'http://127.0.0.1:3425');

  const httpBases = [...new Set([
    ...(options.endpoints ?? []),
    process.env.OPENAI_BASE_URL,
    magpieBase,
    process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
  ].filter((u): u is string => !!u && /^https?:\/\//i.test(u)))];

  const [agyOut, ocOut, piOut, gemOut, magpieModels, ...otherHttpLists] = await Promise.all([
    options.skipCli ? Promise.resolve('') : runCliModelProbe('agy', ['models'], 12000),
    options.skipCli ? Promise.resolve('') : runCliModelProbe('opencode', ['models'], 12000),
    options.skipCli ? Promise.resolve('') : runCliModelProbe('pi', ['--list-models'], 12000),
    options.skipCli ? Promise.resolve('') : runCliModelProbe('gemini', ['--list-models'], 12000),
    options.skipNetwork ? Promise.resolve([]) : fetchHttpModels(magpieBase, 'magpie-gateway', 1200),
    ...(options.skipNetwork
      ? []
      : httpBases
          .filter(u => u !== magpieBase)
          .map(u => fetchHttpModels(u, u.includes('11434') ? 'ollama' : 'http-endpoint', 1200))),
  ]);

  const codexLocal = readCodexLocalModels(codexHome);
  const claudeLocal = readClaudeLocalModels(claudeConfigDir);
  const allHttp = [...magpieModels, ...otherHttpLists.flat()];
  const magpieClaude = magpieModels.filter(m => /claude/i.test(m.id));
  const gemParsed = parseGeminiModels(gemOut);

  const result: Record<AdapterKind, ModelOption[]> = {
    codex: dedupeModels([...codexLocal, ...magpieModels.filter(m => /gpt|o3|o4|codex/i.test(m.id))]),
    claude: dedupeModels([...claudeLocal, ...magpieClaude, ...magpieModels]),
    antigravity: dedupeModels(parseAgyModels(agyOut)),
    gemini: dedupeModels(
      gemParsed.length > 0
        ? gemParsed
        : [
            { id: 'auto', label: 'Auto', source: 'builtin' },
            { id: 'gemini-2.5-pro', source: 'builtin' },
          ]
    ),
    opencode: dedupeModels([...parseOpenCodeModels(ocOut), ...magpieModels]),
    pi: dedupeModels([...parsePiModels(piOut), ...magpieModels]),
    'openai-http': dedupeModels(allHttp),
  };
  return result;
}
