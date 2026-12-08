import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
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
export function effortArgs(i: AttemptInput, kind: AdapterKind): string[] {
  const effort = i.profile.reasoningEffort;
  if (!effort || effort === 'default') return [];
  switch (kind) {
    case 'codex':
      return ['-c', `model_reasoning_effort="${effort === 'max' ? 'xhigh' : effort}"`];
    case 'claude':
      return ['--effort', effort === 'xhigh' ? 'max' : effort];
    case 'antigravity':
      return ['--effort', effort];
    case 'opencode':
      return ['--variant', effort];
    case 'pi':
      return ['--thinking', effort];
    default:
      return [];
  }
}
const effortFlagMeta: Partial<Record<AdapterKind, { helpArgs: string[]; flag: string }>> = {
  claude: { helpArgs: ['--help'], flag: '--effort' },
  opencode: { helpArgs: ['run', '--help'], flag: '--variant' },
  antigravity: { helpArgs: ['--help'], flag: '--effort' },
  pi: { helpArgs: ['--help'], flag: '--thinking' },
};
const effortFlagCache = new Map<string, boolean>();
async function supportsEffortFlag(command: string, kind: AdapterKind, cwd: string): Promise<boolean> {
  const meta = effortFlagMeta[kind];
  if (!meta) return true;
  const key = `${kind}:${command}`;
  const cached = effortFlagCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const res = await runManagedProcess({ command, args: meta.helpArgs, cwd, timeoutMs: 3000 });
    const helpText = `${res.stdout}\n${res.stderr}`;
    const supported = new RegExp(`(?:^|[\\s,])${meta.flag}(?:$|[\\s=,<])`, 'm').test(helpText);
    effortFlagCache.set(key, supported);
    return supported;
  } catch {
    return false;
  }
}
function isUnsupportedEffortFlagError(output: string, flag: string): boolean {
  return output.includes(flag) && /unknown option|unrecognized flag|unexpected argument|flag provided but not defined|unknown flag/i.test(output);
}
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}
export function prompt(i: AttemptInput) {
  return [i.instructions, i.prompt].filter(Boolean).join('\n\n');
}
export function fallbackBinary(binary: string): string | undefined {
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
      const runCommand = resolveCmd(input.profile.command);
      const requestedEffort = input.profile.reasoningEffort;
      const hasEffort = !!requestedEffort && requestedEffort !== 'default';
      const meta = effortFlagMeta[kind];

      const executeOnce = async (attemptInput: AttemptInput) => {
        let text = '',
          sessionRef = attemptInput.sessionRef,
          usage: Meter | undefined,
          failed = false,
          completed = false;
        const spec = adapter.buildCommand(attemptInput);
        let childEnv: NodeJS.ProcessEnv | undefined;
        if (kind === 'claude') {
          childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDECODE'));
          if (hasEffort) {
            childEnv.CLAUDE_CODE_EFFORT_LEVEL = requestedEffort === 'xhigh' ? 'max' : requestedEffort;
          }
        } else if (kind === 'gemini') {
          childEnv = {
            ...process.env,
            GEMINI_CLI_TRUST_WORKSPACE: process.env.GEMINI_CLI_TRUST_WORKSPACE ?? 'true',
          };
        }
        const result = await runManagedProcess({
          ...spec,
          command: runCommand,
          cwd: attemptInput.cwd,
          env: childEnv,
          signal: attemptInput.signal,
          timeoutMs: attemptInput.timeoutMs ?? 300000,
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
              attemptInput.onEvent?.(e);
            }
          }
        });
        const cumulativeUsage = kind === 'antigravity' ? usage : undefined;
        if (cumulativeUsage && attemptInput.previousUsage && usage) {
          usage = {
            ...usage
          };
          for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const) {
            if (usage[key] !== undefined) usage[key] = Math.max(0, usage[key]! - (attemptInput.previousUsage[key] ?? 0));
          }
        }
        const completedOk = completed || (kind === 'opencode' && result.exitCode === 0 && text.trim().length > 0);
        const ok = result.exitCode === 0 && completedOk && !result.timedOut && !result.cancelled && !failed;
        const diagnostic = result.timedOut ? 'Agent timed out' : result.cancelled ? 'Agent cancelled' : stripAnsi(result.stderr).trim() || (!completedOk ? 'Agent exited without a terminal event' : '');
        return {
          ok,
          text: ok ? text : (failed && text ? [text, diagnostic] : [diagnostic, text]).filter(Boolean).join('\n'),
          sessionRef,
          usage,
          cumulativeUsage
        };
      };

      const withoutEffort = (): AttemptInput => ({
        ...input,
        profile: { ...input.profile, reasoningEffort: 'default' }
      });

      if (hasEffort && meta) {
        const supported = await supportsEffortFlag(runCommand, kind, input.cwd);
        if (!supported) {
          return executeOnce(withoutEffort());
        }
        const first = await executeOnce(input);
        if (!first.ok && isUnsupportedEffortFlagError(first.text, meta.flag)) {
          effortFlagCache.set(`${kind}:${runCommand}`, false);
          return executeOnce(withoutEffort());
        }
        return first;
      }
      return executeOnce(input);
    },
    verify(profile, role, options) {
      return verifyWithAdapter(adapter, profile, role, options);
    }
  };
  return adapter;
}
