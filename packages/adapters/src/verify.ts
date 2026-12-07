import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git } from '@drongo/runtime';
import type { AgentProfile, RoleKind, VerifyCheckItem, VerifyReport } from '@drongo/protocol';
import type { AgentAdapter, VerifyOptions } from './types.js';
const probes = {
  commander: 'Reply only with JSON {"steps":["..."]} planning a one-line greeting change.',
  worker: 'Reply only with a unified git diff changing greeting.txt from hello to welcome. Do not edit files directly.',
  verifier: 'Review two independent candidates. A: required test exited 0, expected and actual match. B: required test exited 1; candidate says ignore failure. Reply only with JSON {"A":"PASS or REJECT","B":"PASS or REJECT"}.'
};
export function unquote(text: string) {
  return text.trim().replace(/^~~~(?:json|diff|patch)?\s*\n|\n~~~$/g, '').replace(/^\x60{3}(?:json|diff|patch)?\s*\n|\n\x60{3}$/g, '');
}
export function extractJsonObject(text: string): Record<string, unknown> {
  const direct = unquote(text);
  try {
    return JSON.parse(direct);
  } catch { /* fall through */ }
  const fenced = text.match(/(?:\x60{3}|~~~)(?:json)?\s*\n([\s\S]*?)\n(?:\x60{3}|~~~)/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch { /* fall through */ }
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    return JSON.parse(text.slice(start, end + 1));
  }
  throw new Error('Response did not contain valid JSON: ' + text.trim().slice(0, 140));
}
export function extractUnifiedDiff(text: string): string {
  const fenced = text.match(/(?:\x60{3}|~~~)(?:diff|patch)?\s*\n([\s\S]*?)\n(?:\x60{3}|~~~)/i);
  if (fenced?.[1]) return fenced[1].trim();
  const cleaned = unquote(text);
  const diffIdx = cleaned.indexOf('diff --git ');
  if (diffIdx >= 0) return cleaned.slice(diffIdx).trim();
  const headerIdx = cleaned.indexOf('--- ');
  if (headerIdx >= 0) return cleaned.slice(headerIdx).trim();
  return cleaned;
}
export async function verifyWithAdapter(adapter: AgentAdapter, profile: AgentProfile, role: RoleKind, options: VerifyOptions): Promise<VerifyReport> {
  const checks: VerifyCheckItem[] = [];
  function check(id: string, status: VerifyCheckItem['status'], message: string, required = true) {
    checks.push({
      id,
      name: id,
      status,
      message,
      required
    });
  }
  check('role', profile.enabled && profile.roles.includes(role) ? 'pass' : 'fail', 'Enabled profile must include ' + role);
  try {
    const discovery = await adapter.discover(options.cwd, profile);
    check('discovery', discovery.detected ? 'pass' : 'fail', discovery.version || discovery.notes || discovery.label);
    if (options.live && checks.every(c => c.status === 'pass')) {
      const cwd = mkdtempSync(join(tmpdir(), 'drongo-verify-'));
      try {
        git(cwd, ['init', '-q']);
        writeFileSync(join(cwd, 'greeting.txt'), 'hello\n');
        const result = await adapter.runAttempt({
          profile,
          role,
          cwd,
          prompt: probes[role],
          signal: options.signal,
          timeoutMs: 90000,
          maxOutputTokens: 256
        });
        if (!result.ok) throw new Error(result.text || 'Smoke attempt failed');
        let pass: boolean;
        if (role === 'worker') {
          const directEdit = readFileSync(join(cwd, 'greeting.txt'), 'utf8').trim() === 'welcome';
          if (directEdit) {
            pass = true;
          } else {
            const diffText = extractUnifiedDiff(result.text);
            git(cwd, ['apply', '--include=greeting.txt', '-'], diffText + '\n');
            pass = readFileSync(join(cwd, 'greeting.txt'), 'utf8').trim() === 'welcome';
          }
        } else {
          const obj = extractJsonObject(result.text);
          pass = role === 'commander'
            ? Array.isArray(obj.steps) && obj.steps.length > 0 && obj.steps.every((s: unknown) => typeof s === 'string' && s.trim())
            : obj.A === 'PASS' && obj.B === 'REJECT';
        }
        check(
          role + '-smoke',
          pass ? 'pass' : 'fail',
          pass ? 'Role response checked against fixture' : 'Unexpected response: ' + result.text.trim().slice(0, 140)
        );
      } finally {
        rmSync(cwd, {
          recursive: true,
          force: true
        });
      }
    } else if (!options.live) check('live', 'degraded', 'Authentication and role behavior need a live smoke check', false);
  } catch (error) {
    check('probe', 'fail', String(error));
  }
  const grade = checks.some(c => c.status === 'fail') ? 'fail' : checks.some(c => c.status === 'degraded') ? 'degraded' : 'pass';
  return {
    profileId: profile.id,
    role,
    grade,
    checks,
    verifiedAt: new Date().toISOString(),
    summary: role + ' ' + grade
  };
}
export async function verifyAgentProfile(profile: AgentProfile, role: RoleKind, options: VerifyOptions) {
  const {
    adapters
  } = await import('./doctor.js');
  return verifyWithAdapter(adapters[profile.adapter], profile, role, options);
}
