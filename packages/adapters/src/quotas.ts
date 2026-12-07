import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentProfile, QuotaWindow, UsageRecord } from '@drongo/protocol';
import { runManagedProcess } from '@drongo/runtime';
import { number, object, str } from './cli.js';

export interface QuotaProbeOptions {
  codexSessionsDir?: string;
  claudeProjectsDir?: string;
  antigravityStatuslineFile?: string;
  antigravityHistoryFile?: string;
  antigravityConversationsDir?: string;
  geminiTmpDir?: string;
  skipOpenUsage?: boolean;
}
type LocalWindow = QuotaWindow & { totalTokens?: number };
const hour = 3600_000;

function defaultTelemetryDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'drongo', 'telemetry');
}

async function sessionFiles(root: string, since = 0) {
  const files: { path: string; mtimeMs: number }[] = [];
  async function visit(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const stat = await lstat(path).catch(() => undefined);
      if (stat?.isFile() && stat.mtimeMs >= since) files.push({ path, mtimeMs: stat.mtimeMs });
    }
  }
  await visit(root);
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function* events(path: string, needle?: string) {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (needle && !line.includes(needle)) continue;
      let event;
      try { event = object(JSON.parse(line)); } catch { continue; }
      yield event;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function codexWindows(root: string, now: number) {
  for (const file of await sessionFiles(root)) {
    let latest: QuotaWindow[] = [];
    for await (const event of events(file.path, '"rate_limits"')) {
      const payload = object(event.payload);
      if (payload.type !== 'token_count') continue;
      const limits = object(payload.rate_limits);
      const windows: QuotaWindow[] = [];
      for (const key of ['primary', 'secondary'] as const) {
        const window = object(limits[key]);
        if (typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent) || typeof window.resets_at !== 'number') continue;
        const reset = new Date(window.resets_at * 1000);
        if (!Number.isFinite(+reset)) continue;
        const stale = +reset <= now;
        windows.push({
          id: key, poolId: 'sub-codex', label: key === 'primary' ? '5h Window' : 'Weekly Window',
          windowKind: key === 'primary' ? '5h' : 'weekly', unit: 'percent',
          provider: 'OpenAI Codex (' + (str(limits.plan_type) || 'Subscription') + ')',
          ...(stale ? { stale } : { remainingPct: Math.max(0, Math.min(100, Math.round(100 - window.used_percent))) }),
          resetsAt: reset.toISOString(), observedAt: str(event.timestamp) || new Date(file.mtimeMs).toISOString(),
          source: 'codex-sessions-jsonl', confidence: 'exact'
        });
      }
      if (windows.length) latest = windows;
    }
    if (latest.length) return latest;
  }
  return [];
}

function within5h(timestamp: unknown, now: number) {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    const ms = timestamp > 1e12 ? timestamp : timestamp * 1000;
    return ms >= now - 5 * hour && ms <= now;
  }
  const time = Date.parse(str(timestamp) ?? '');
  return time >= now - 5 * hour && time <= now;
}

async function claudeUsage(root: string, now: number) {
  const calls = new Map<string, number>();
  let anonymous = 0;
  let anonymousTokens = 0;
  const files = await sessionFiles(root, now - 7 * 24 * hour);
  for (const file of files.slice(0, 25)) {
    for await (const event of events(file.path, '"assistant"')) {
      const msg = object(event.message);
      if (event.type !== 'assistant' || !event.message || msg.model === '<synthetic>' || event.isApiErrorMessage === true || !within5h(event.timestamp, now)) continue;
      const usage = object(msg.usage);
      const tokens = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
        .reduce((sum, key) => sum + (number(usage[key]) ?? 0), 0);
      const id = str(event.requestId) || str(msg.id) || str(event.uuid);
      if (id) calls.set(id, Math.max(tokens, calls.get(id) ?? 0));
      else { anonymous++; anonymousTokens += tokens; }
    }
  }
  return { used: calls.size + anonymous, totalTokens: [...calls.values()].reduce((a, b) => a + b, anonymousTokens) };
}

function parsePercent(obj: Record<string, unknown>): number | undefined {
  const remPct = number(obj.remaining_percent ?? obj.remainingPct);
  if (remPct !== undefined) return Math.max(0, Math.min(100, Math.round(remPct)));
  const remFrac = number(obj.remaining_fraction ?? obj.remainingFraction);
  if (remFrac !== undefined) return Math.max(0, Math.min(100, Math.round(remFrac <= 1 ? remFrac * 100 : remFrac)));
  const usedPct = number(obj.used_percent ?? obj.usedPct ?? obj.utilization);
  if (usedPct !== undefined) return Math.max(0, Math.min(100, Math.round(100 - usedPct)));
  return undefined;
}

function parseResetIso(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return undefined;
    const d = new Date(raw > 1e12 ? raw : raw * 1000);
    return Number.isFinite(+d) && +d > 86400_000 ? d.toISOString() : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const t = Date.parse(raw);
    return Number.isFinite(t) && t > 86400_000 ? new Date(t).toISOString() : undefined;
  }
  return undefined;
}

/** Reads official `agy /statusline` JSON hook snapshots saved by `drongo hook agy-statusline` */
function antigravityStatuslineWindows(file: string, now: number): QuotaWindow[] {
  if (!existsSync(file)) return [];
  try {
    const root = object(JSON.parse(readFileSync(file, 'utf8')));
    const observedAt = str(root.observedAt) || new Date(now).toISOString();
    const observedMs = Date.parse(observedAt) || now;
    const modelObj = object(root.model);
    const modelName = str(root.model) || str(modelObj.display_name) || str(modelObj.name) || str(modelObj.id);
    const tier = str(root.plan) || str(modelObj.tier) || str(object(root.quota).plan_type) || 'Antigravity';
    const providerTitle = tier === 'Antigravity' ? 'Antigravity' : `Antigravity (${tier})`;
    const windows: QuotaWindow[] = [];

    const prettyBucketLabel = (key: string) => {
      const k = key.toLowerCase();
      if (k === 'gemini-5h') return 'Gemini · 5h Window';
      if (k === 'gemini-weekly') return 'Gemini · Weekly Window';
      if (k === '3p-5h') return '3P Models · 5h Window';
      if (k === '3p-weekly') return '3P Models · Weekly Window';
      return key.replace(/-5h$/i, ' · 5h Window').replace(/-weekly$/i, ' · Weekly Window');
    };

    const pushBucket = (idSuffix: string, labelHint: string, item: Record<string, unknown>, poolOverride?: string) => {
      const remainingPct = parsePercent(item);
      if (remainingPct === undefined) return;
      const resetInSec = number(item.reset_in_seconds ?? item.resetInSeconds);
      let resetsAt = parseResetIso(item.resets_at ?? item.resetsAt ?? item.reset_time ?? item.resetTime);
      if (!resetsAt && resetInSec !== undefined && resetInSec > 0) {
        resetsAt = new Date(observedMs + resetInSec * 1000).toISOString();
      }
      const stale = resetsAt ? Date.parse(resetsAt) <= now : false;
      const rawKind = (str(item.window_kind ?? item.windowKind) || labelHint).toLowerCase();
      const windowKind: QuotaWindow['windowKind'] =
        rawKind.includes('week') || rawKind.includes('7d')
          ? 'weekly'
          : rawKind.includes('5h')
            ? '5h'
            : rawKind.includes('day') || rawKind.includes('24h')
              ? 'daily'
              : rawKind.includes('credit')
                ? 'credits'
                : 'rolling';
      const label = str(item.label) || prettyBucketLabel(labelHint) || (windowKind === '5h' ? '5h Window' : windowKind === 'weekly' ? 'Weekly Window' : 'Rolling Quota');
      windows.push({
        id: 'statusline-' + idSuffix,
        poolId: poolOverride || 'sub-antigravity',
        provider: providerTitle,
        label,
        windowKind,
        unit: 'percent',
        ...(stale ? { stale } : { remainingPct }),
        ...(resetsAt ? { resetsAt } : {}),
        observedAt,
        source: 'agy-statusline-hook',
        confidence: 'exact'
      });
    };

    const walkQuotaObject = (mapObj: Record<string, unknown>) => {
      if (parsePercent(mapObj) !== undefined) {
        pushBucket('primary', str(mapObj.label) || modelName || 'Rolling Quota', mapObj);
        return;
      }
      for (const [k, v] of Object.entries(mapObj)) {
        const sub = object(v);
        if (!Object.keys(sub).length) continue;
        if (parsePercent(sub) !== undefined) {
          pushBucket(k, k, sub);
        } else {
          for (const [winKey, winVal] of Object.entries(sub)) {
            const winObj = object(winVal);
            const prettyWin = winKey.includes('5h') ? '5h Window' : winKey.includes('7d') || winKey.includes('week') ? 'Weekly Window' : winKey;
            pushBucket(`${k}-${winKey}`, `${k} · ${prettyWin}`, winObj);
          }
        }
      }
    };

    if (Array.isArray(root.quotas)) {
      root.quotas.forEach((entry, idx) => {
        const item = object(entry);
        pushBucket(String(idx), str(item.label) || str(item.model) || modelName || 'Rolling Quota', item);
      });
    } else if (root.quotas && typeof root.quotas === 'object') {
      walkQuotaObject(object(root.quotas));
    } else if (root.quota && typeof root.quota === 'object') {
      // Real agy 1.5.25 format: { quota: { "3p-5h": {...}, "3p-weekly": {...}, "gemini-5h": {...}, "gemini-weekly": {...} } }
      walkQuotaObject(object(root.quota));
    } else {
      pushBucket('root', modelName || 'Rolling Quota', root);
    }

    return windows;
  } catch {
    return [];
  }
}

async function recentMtimeCount(dir: string, since: number, ext?: string): Promise<number> {
  let count = 0;
  async function visit(current: string, depth: number) {
    if (depth > 3) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const p = join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(p, depth + 1);
      } else if (entry.isFile() && (!ext || entry.name.endsWith(ext))) {
        const st = await lstat(p).catch(() => undefined);
        if (st?.isFile() && st.mtimeMs >= since) count++;
      }
    }
  }
  await visit(dir, 0);
  return count;
}

async function antigravityHistoryCount(file: string, now: number): Promise<number> {
  if (!existsSync(file)) return 0;
  let count = 0;
  for await (const event of events(file)) {
    if (within5h(event.timestamp ?? event.time ?? event.createdAt ?? event.ts, now)) count++;
  }
  return count;
}

/** Optional passive bridge to user-installed OpenUsage CLI (`openusage --json`) */
async function openUsageWindows(now: number): Promise<QuotaWindow[]> {
  try {
    const res = await runManagedProcess({
      command: 'openusage',
      args: ['--json'],
      timeoutMs: 1500
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) return [];
    const parsed = JSON.parse(res.stdout);
    const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : [];
    const out: QuotaWindow[] = [];
    for (const raw of entries) {
      const p = object(raw);
      const name = (str(p.provider) || str(p.name) || str(p.id) || '').toLowerCase();
      const adapterKey = name.includes('antigravity')
        ? 'antigravity'
        : name.includes('codex') || name.includes('openai')
          ? 'codex'
          : name.includes('claude')
            ? 'claude'
            : name.includes('gemini')
              ? 'gemini'
              : '';
      if (!adapterKey) continue;
      const remainingPct = parsePercent(p);
      if (remainingPct === undefined) continue;
      const resetsAt = parseResetIso(p.resetsAt ?? p.resets_at ?? p.resetTime);
      out.push({
        id: 'openusage-' + adapterKey + '-' + (str(p.window) || 'primary'),
        poolId: 'sub-' + adapterKey,
        provider: str(p.displayName) || str(p.provider) || str(p.name) || adapterKey,
        label: str(p.label) || str(p.window) || 'Rolling Window',
        windowKind: str(p.window)?.includes('week') ? 'weekly' : '5h',
        unit: 'percent',
        remainingPct,
        ...(resetsAt ? { resetsAt } : {}),
        observedAt: new Date(now).toISOString(),
        source: 'openusage-cli',
        confidence: 'exact'
      });
    }
    return out;
  } catch {
    return [];
  }
}

function magpiePercent(window: Record<string, unknown>) {
  if (window.text === true || window.balance != null) return undefined;
  const remaining = number(window.remaining);
  if (remaining !== undefined) return remaining;
  const used = number(window.used);
  return used !== undefined ? 100 - used : parsePercent(window);
}

function normalizeExternalQuotaRows(rows: unknown[], sourceName: string, now: number): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const raw = object(rows[idx]);
    if (!Object.keys(raw).length) continue;
    // Already in native Drongo QuotaWindow schema
    if (
      ['id', 'poolId', 'label', 'provider', 'source', 'observedAt'].every(k => typeof raw[k] === 'string') &&
      ['5h', 'weekly', 'daily', 'credits', 'rolling'].includes(String(raw.windowKind)) &&
      ['percent', 'requests', 'tokens', 'usd'].includes(String(raw.unit)) &&
      ['estimated', 'exact', 'unknown'].includes(String(raw.confidence)) &&
      ['used', 'limit', 'remainingPct'].every(k => raw[k] === undefined || Number.isFinite(raw[k]))
    ) {
      out.push(raw as unknown as QuotaWindow);
      continue;
    }
    // Generic Magpie / external quota object normalization
    const provider = str(raw.provider) || str(raw.displayName) || str(raw.account) || str(raw.name) || '';
    if (!provider) continue;
    const lower = provider.toLowerCase();
    const adapterKey = lower.includes('antigravity')
      ? 'antigravity'
      : lower.includes('codex') || lower.includes('openai') || lower.includes('chatgpt')
        ? 'codex'
        : lower.includes('claude') || lower.includes('anthropic')
          ? 'claude'
          : lower.includes('gemini') || lower.includes('google')
            ? 'gemini'
            : lower.replace(/[^a-z0-9-]+/g, '-');
    const windows = Array.isArray(raw.windows) ? raw.windows : undefined;
    const account = windows && [...new Set([str(raw.alias), str(raw.name), str(raw.plan)].filter(Boolean))].join(' / ');
    for (const [index, value] of (windows ?? [raw]).entries()) {
      const w = object(value);
      const remainingPct = windows ? magpiePercent(w) : parsePercent(w);
      if (remainingPct === undefined || remainingPct < 0 || remainingPct > 100) continue;
      const resetsAt = parseResetIso(w.resetsAt ?? w.resets_at ?? w.resetTime ?? w.reset_at);
      const stale = windows && (w.notReadSince != null || !!str(raw.error)?.trim() || !!str(raw.readError)?.trim()
        || (resetsAt !== undefined && Date.parse(resetsAt) <= now));
      const name = (windows && str(w.name)) || str(w.label) || str(w.window) || str(w.windowName) || 'Quota Window';
      const lowerName = name.toLowerCase();
      const id = `${sourceName}-${adapterKey}-${idx}`;
      out.push({
        id: windows ? `${id}-${index}` : id,
        poolId: `sub-${adapterKey}`,
        provider: account ? `${provider} (${account})` : provider,
        label: windows ? [account, name, str(w.lane), str(w.pool)].filter(Boolean).join(' · ') : name,
        windowKind: lowerName.includes('week') ? 'weekly' : lowerName.includes('5h') ? '5h' : /day|daily/.test(lowerName) ? 'daily' : 'rolling',
        unit: 'percent',
        ...(stale ? { stale: true } : { remainingPct }),
        ...(resetsAt ? { resetsAt } : {}),
        observedAt: (windows && (str(raw.asOf) || str(raw.readAt))) || str(raw.observedAt) || new Date(now).toISOString(),
        source: sourceName,
        confidence: stale ? 'unknown' : 'exact'
      });
    }
  }
  return out;
}

async function magpieWindows(now: number): Promise<QuotaWindow[]> {
  const configured = process.env.DRONGO_MAGPIE_URL || process.env.MAGPIE_BASE_URL || process.env.MAGPIE_URL;
  const bases = configured ? [configured] : ['http://127.0.0.1:3425'];
  const timeoutMs = configured ? 1500 : 500;
  const urls: string[] = [];
  for (const base of bases) {
    const clean = base.replace(/\/+$/, '');
    urls.push(clean + '/v1/magpie/quotas', clean + '/api/quotas');
  }
  for (const candidate of urls) {
    try {
      const url = new URL(candidate);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (!res.ok) continue;
      const data = await res.json();
      const rows = Array.isArray(data) ? data : object(data).quotas ?? object(data).data;
      if (Array.isArray(rows)) {
        const parsed = normalizeExternalQuotaRows(rows, 'magpie-gateway', now);
        if (parsed.length) return parsed;
      }
    } catch { /* try next endpoint */ }
  }
  return [];
}

type PoolProfile = Pick<AgentProfile, 'id' | 'adapter' | 'enabled' | 'poolId' | 'costTier'>;
export type QuotaUsage = Pick<UsageRecord, 'profileId' | 'adapter' | 'observedAt' | 'inputTokens' | 'outputTokens'>;
const localAdapters = ['codex', 'claude', 'gemini', 'antigravity'] as const;
export async function collectLiveQuotas(profiles: PoolProfile[] = localAdapters.map(adapter => ({
  id: adapter, adapter, enabled: true, costTier: 'subscription'
})), records: QuotaUsage[] = [], options: QuotaProbeOptions = {}): Promise<LocalWindow[]> {
  const now = Date.now();
  const pools = new Map<string, PoolProfile>();
  const pool = (p: PoolProfile) => p.poolId || 'sub-' + p.adapter;
  for (const p of profiles) {
    if (p.enabled && (p.adapter !== 'openai-http' || p.poolId || p.costTier === 'subscription')) pools.set(pool(p), p);
  }
  const kinds = new Set([...pools.values()].map(p => p.adapter));
  const statuslineFile = options.antigravityStatuslineFile ?? join(defaultTelemetryDir(), 'antigravity-statusline.json');
  const agyHistoryFile = options.antigravityHistoryFile ?? join(homedir(), '.gemini', 'antigravity-cli', 'history.jsonl');
  const agyConvDir = options.antigravityConversationsDir ?? join(homedir(), '.gemini', 'antigravity', 'conversations');
  const gemTmpDir = options.geminiTmpDir ?? join(homedir(), '.gemini', 'tmp');
  const since5h = now - 5 * hour;
  const [codex, claude, agyHistory, agyConvs, gemSessions, remote, openUsage] = await Promise.all([
    kinds.has('codex') ? codexWindows(options.codexSessionsDir ?? join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'), now).catch(() => []) : [],
    kinds.has('claude') ? claudeUsage(options.claudeProjectsDir ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'), now).catch(() => undefined) : undefined,
    kinds.has('antigravity') ? antigravityHistoryCount(agyHistoryFile, now).catch(() => 0) : 0,
    kinds.has('antigravity') ? recentMtimeCount(agyConvDir, since5h).catch(() => 0) : 0,
    kinds.has('gemini') ? recentMtimeCount(gemTmpDir, since5h, '.json').catch(() => 0) : 0,
    magpieWindows(now),
    options.skipOpenUsage ? [] : openUsageWindows(now)
  ]);
  const agyHook = kinds.has('antigravity') ? antigravityStatuslineWindows(statuslineFile, now) : [];
  const result: LocalWindow[] = [];
  const labels = {
    codex: 'OpenAI Codex (Subscription)',
    claude: 'Claude Code',
    gemini: 'Gemini CLI',
    antigravity: 'Antigravity',
    opencode: 'OpenCode CLI',
    pi: 'Pi CLI',
    'openai-http': 'HTTP / Gateway Pool'
  };
  const profilePools = new Map(profiles.map(p => [p.id, pool(p)]));
  for (const [poolId, p] of pools) {
    const base = { id: poolId, poolId, provider: labels[p.adapter], observedAt: new Date(now).toISOString() };
    if (p.adapter === 'codex' && codex.length) {
      result.push(...codex.map(w => ({ ...w, id: poolId + '-' + w.id, poolId })));
    } else if (p.adapter === 'antigravity' && agyHook.length) {
      result.push(...agyHook.map(w => ({ ...w, id: poolId + '-' + w.id, poolId })));
    } else if (p.adapter === 'claude' && claude) {
      result.push({ ...base, ...claude, windowKind: '5h', label: '5h Window', unit: 'requests', source: 'claude-local-sessions', confidence: 'estimated' });
    } else if (p.adapter === 'gemini' || p.adapter === 'antigravity' || p.adapter === 'opencode' || p.adapter === 'pi') {
      const recent = records.filter(r => r.adapter === p.adapter && (profilePools.get(r.profileId) ?? 'sub-' + r.adapter) === poolId && within5h(r.observedAt, now));
      const totalTokens = recent.reduce((sum, r) => sum + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0);
      const localCount = p.adapter === 'antigravity' ? agyHistory + agyConvs : p.adapter === 'gemini' ? gemSessions : 0;
      const used = recent.length + localCount;
      const source = p.adapter === 'antigravity'
        ? (localCount > 0 ? 'antigravity-local-activity' : 'drongo-local-ledger')
        : p.adapter === 'gemini'
          ? (localCount > 0 ? 'gemini-local-sessions' : 'drongo-local-ledger')
          : 'drongo-local-ledger';
      result.push({
        ...base,
        used,
        totalTokens,
        windowKind: '5h',
        label: 'Rolling 5h Window',
        unit: 'requests',
        source,
        confidence: 'estimated'
      });
    } else {
      result.push({ ...base, windowKind: 'rolling', label: 'Quota unavailable', unit: 'percent', source: 'passive-local', confidence: 'unknown' });
    }
  }
  const merged = [...result, ...openUsage, ...remote];
  return [...new Map(merged.map(w => [w.id, w])).values()];
}
