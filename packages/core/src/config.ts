import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DoctorReport, DrongoConfig, ReasoningEffort, RoleKind } from '@drongo/protocol';
import { adapters } from '@drongo/adapters';
import { checkedPath, safeId } from '@drongo/runtime';
export const roles: RoleKind[] = ['commander', 'worker', 'verifier'];
export const specialties = ['backend', 'frontend', 'docs', 'tests', 'trivial', 'security', 'architecture'] as const;
export const reasoningEfforts: ReasoningEffort[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
export const globalConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'drongo');
export function atomicWrite(path: string, value: string) {
  mkdirSync(dirname(path), {
    recursive: true
  });
  const tmp = join(dirname(path), randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, value, {
      flag: 'wx',
      mode: 0o600
    });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, {
      force: true
    });
  }
}
export function recommendConfig(root: string, doctor: DoctorReport): DrongoConfig {
  const profiles: DrongoConfig['profiles'] = doctor.tools.filter(t => t.detected).map(t => ({
    id: t.adapter,
    name: t.label,
    adapter: t.adapter,
    roles: [...roles],
    enabled: true,
    specialties: [],
    model: t.adapter === 'openai-http' ? process.env.OPENAI_MODEL || 'default' : 'default',
    ...(t.adapter === 'openai-http' ? {
      endpoint: t.executablePath
    } : {
      command: t.executablePath
    }),
    costTier: t.adapter === 'openai-http' ? 'low' : 'subscription'
  }));
  return {
    version: 1,
    projectName: basename(root),
    profiles,
    defaultCommanderId: profiles[0]?.id,
    defaultVerifierId: (profiles[1] ?? profiles[0])?.id,
    features: {
      quotaCockpit: true,
      autoApprovePlan: false,
      crossModelReview: profiles.length > 1,
      magpieBridge: !!process.env.MAGPIE_BASE_URL
    }
  };
}
export function validateConfig(c: DrongoConfig) {
  const flags = ['quotaCockpit', 'autoApprovePlan', 'crossModelReview', 'magpieBridge'] as const;
  if (!c || c.version !== 1 || typeof c.projectName !== 'string' || !Array.isArray(c.profiles) ||
      !flags.every(k => typeof c.features?.[k] === 'boolean')) {
    throw new Error('Invalid project configuration');
  }
  const ids = new Set<string>();
  for (const p of c.profiles) {
    if (!p || typeof p.id !== 'string' || ids.has(safeId(p.id)) || !Object.hasOwn(adapters, p.adapter) ||
        typeof p.name !== 'string' || typeof p.model !== 'string' || typeof p.enabled !== 'boolean' ||
        !Array.isArray(p.roles) || !p.roles.every(r => roles.includes(r)) ||
        !Array.isArray(p.specialties) || !p.specialties.every(s => specialties.includes(s)) ||
        !['subscription', 'free-local', 'low', 'medium', 'high'].includes(p.costTier) ||
        (p.reasoningEffort !== undefined && !reasoningEfforts.includes(p.reasoningEffort)) ||
        [p.endpoint, p.command, p.credentialRef].some(v => v !== undefined && typeof v !== 'string')) {
      throw new Error('Invalid agent profile');
    }
    ids.add(p.id);
  }
  for (const id of [c.defaultCommanderId, c.defaultVerifierId]) {
    if (id && !ids.has(id)) throw new Error('Unknown default profile');
  }
  return c;
}
export function readConfig(root: string): DrongoConfig | undefined {
  const path = checkedPath(root, '.drongo/config.json');
  return existsSync(path) ? validateConfig(JSON.parse(readFileSync(path, 'utf8'))) : undefined;
}
export function loadConfig(root: string, doctor: DoctorReport) {
  return readConfig(root) ?? recommendConfig(root, doctor);
}
export function saveConfig(root: string, config: DrongoConfig) {
  atomicWrite(checkedPath(root, '.drongo/config.json'), JSON.stringify(validateConfig(config), null, 2) + '\n');
  return config;
}
