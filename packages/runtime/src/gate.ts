import type { GateCommandResult } from '@drongo/protocol';
import { runManagedProcess } from './process.js';
export interface GateCommand {
  id: string;
  command: string;
  args?: string[];
  timeoutMs?: number;
}
export class GateRunner {
  async run(cwd: string, commands: GateCommand[], signal?: AbortSignal): Promise<(GateCommandResult & {
    source: 'host_observed';
  })[]> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/key|token|secret|passw(or)?d|credential|authorization|^GIT_|^NODE_OPTIONS$/i.test(key)));
    const results = [];
    for (const gate of commands) {
      signal?.throwIfAborted();
      const start = Date.now();
      let exitCode = -1,
        outputSnippet = '';
      try {
        const result = await runManagedProcess({
          ...gate,
          cwd,
          env,
          signal,
          timeoutMs: gate.timeoutMs ?? 120000
        });
        exitCode = result.timedOut || result.cancelled ? -1 : result.exitCode;
        outputSnippet = (result.stdout + result.stderr + (result.timedOut ? '\nTimed out' : '')).slice(-4096);
      } catch (error) {
        outputSnippet = String(error);
      }
      signal?.throwIfAborted();
      results.push({
        source: 'host_observed' as const,
        gateId: gate.id,
        command: [gate.command, ...(gate.args ?? [])].join(' '),
        exitCode,
        passed: exitCode === 0,
        durationMs: Date.now() - start,
        outputSnippet
      });
    }
    return results;
  }
}
