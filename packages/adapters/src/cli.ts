import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCommandInvocation, runManagedProcess } from '@drongo/runtime';
import type { AdapterKind } from '@drongo/protocol';
import type { AdapterEvent, AgentAdapter, AttemptInput, CommandSpec, Meter } from './types.js';
import { verifyWithAdapter } from './verify.js';
export function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function str(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}
export function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
export function meter(raw: unknown, model?: unknown): Meter | undefined {
  const u = object(raw);
  const inputTokens = number(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? u.input ?? u.prompt);
  const outputTokens = number(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? u.output ?? u.candidates);
  if (inputTokens === undefined && outputTokens === undefined) return;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: number(u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens ?? object(u.prompt_tokens_details).cached_tokens ?? u.cached),
    cacheWriteTokens: number(u.cache_creation_input_tokens),
    costUsd: number(u.cost),
    actualModel: str(model) ?? '',
    confidence: 'exact'
  };
}
export function modelArgs(i: AttemptInput) {
  return i.profile.model && i.profile.model !== 'default' ? ['--model', i.profile.model] : [];
}
export function prompt(i: AttemptInput) {
  return [i.instructions, i.prompt].filter(Boolean).join('\n\n');
}
function fallbackBinary(binary: string): string | undefined {
  if (process.platform === 'win32') {
    if (binary !== 'agy') return undefined;
    const candidates = [
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
      join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      join(homedir(), '.local', 'bin', 'agy.exe')
    ];
    return candidates.find(p => p && existsSync(p));
  }
  const candidates = [
    join(homedir(), '.local', 'bin', binary),
    join('/opt/homebrew/bin', binary),
    join('/usr/local/bin', binary),
    join(homedir(), '.npm-global', 'bin', binary),
    join(homedir(), '.volta', 'bin', binary),
  ];
  return candidates.find(p => existsSync(p));
}
export function cliAdapter(kind: AdapterKind, binary: string, build: (i: AttemptInput) => Omit<CommandSpec, 'command'>, parse: (data: Record<string, unknown>) => AdapterEvent[]): AgentAdapter {
  const resolveCmd = (configured?: string) => {
    const base = configured || binary;
    if (configured) return base;
    const inv = resolveCommandInvocation(base);
    if (inv.command !== base || inv.args.length > 0) return base;
    return fallbackBinary(base) ?? base;
  };
  const adapter: AgentAdapter = {
    kind,
    async discover(cwd, profile) {
      const command = resolveCmd(profile?.command);
      try {
        const invocation = resolveCommandInvocation(command);
        const result = await runManagedProcess({
          command,
          args: ['--version'],
          cwd,
          timeoutMs: 5000
        });
        return {
          adapter: kind,
          label: binary,
          detected: result.exitCode === 0,
          executablePath: command,
          resolvedEntry: invocation.args[0] ?? invocation.command,
          authHint: 'unknown',
          version: (result.stdout || result.stderr).trim().split('\n')[0]?.slice(0, 200)
        };
      } catch (e) {
        return {
          adapter: kind,
          label: binary,
          detected: false,
          authHint: 'unknown',
          notes: String(e)
        };
      }
    },
    buildCommand(i) {
      return {
        command: i.profile.command || binary,
        ...build(i)
      };
    },
    parseEventLine(line) {
      try {
        return parse(object(JSON.parse(line)));
      } catch {
        return [];
      }
    },
    async runAttempt(input) {
      let dir: string | undefined,
        text = '',
        sessionRef = input.sessionRef,
        usage: Meter | undefined,
        failed = false,
        completed = false;
      try {
        if (kind === 'claude' && input.instructions) {
          dir = mkdtempSync(join(tmpdir(), 'drongo-instructions-'));
          const instructionFile = join(dir, 'system.md');
          writeFileSync(instructionFile, input.instructions, {
            mode: 0o600
          });
          input = {
            ...input,
            instructionFile
          };
        }
        const spec = adapter.buildCommand(input);
        const runCommand = resolveCmd(input.profile.command);
        const childEnv = kind === 'claude'
          ? Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDECODE'))
          : undefined;
        const result = await runManagedProcess({
          ...spec,
          command: runCommand,
          cwd: input.cwd,
          env: childEnv,
          signal: input.signal,
          timeoutMs: input.timeoutMs ?? 300000,
          onStdout(line) {
            for (const e of adapter.parseEventLine(line)) {
              completed ||= !!e.terminal;
              if (e.kind === 'message.delta') text += e.text ?? '';
              if (e.kind === 'message.final' && e.text) text = e.text;
              if (e.kind === 'error') {
                failed = true;
                text = e.text || 'Agent reported an error';
              }
              sessionRef = e.sessionRef ?? sessionRef;
              usage = e.usage ?? usage;
              input.onEvent?.(e);
            }
          }
        });
        const cumulativeUsage = kind === 'antigravity' ? usage : undefined;
        if (cumulativeUsage && input.previousUsage && usage) {
          usage = {
            ...usage
          };
          for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const) {
            if (usage[key] !== undefined) usage[key] = Math.max(0, usage[key]! - (input.previousUsage[key] ?? 0));
          }
        }
        const completedOk = completed || (kind === 'opencode' && result.exitCode === 0 && text.trim().length > 0);
        const ok = result.exitCode === 0 && completedOk && !result.timedOut && !result.cancelled && !failed;
        const diagnostic = result.timedOut ? 'Agent timed out' : result.cancelled ? 'Agent cancelled' : result.stderr.trim() || (!completedOk ? 'Agent exited without a terminal event' : '');
        return {
          ok,
          text: ok ? text : [text, diagnostic].filter(Boolean).join('\n'),
          sessionRef,
          usage,
          cumulativeUsage
        };
      } finally {
        if (dir) rmSync(dir, {
          recursive: true,
          force: true
        });
      }
    },
    verify(profile, role, options) {
      return verifyWithAdapter(adapter, profile, role, options);
    }
  };
  return adapter;
}
