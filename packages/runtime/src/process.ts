import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
export interface Invocation {
  command: string;
  args: string[];
  shell: false;
  envOverlay?: Record<string, string>;
}
export interface ProcessOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (line: string) => void;
  onStderr?: (line: string) => void;
}
function resolveNodeForShim(shimDir: string, pathEnv: string): { command: string; envOverlay?: Record<string, string> } {
  const candidates = [
    join(shimDir, 'node.exe'),
    ...pathEnv.split(delimiter).filter(Boolean).map(dir => join(dir.replace(/^"|"$/g, ''), 'node.exe')),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return { command: candidate };
      }
    } catch { /* ignore */ }
  }
  return {
    command: process.execPath,
    ...(process.versions.electron ? { envOverlay: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
  };
}
export function resolveCommandInvocation(command: string, args: string[] = [], env = process.env, cwd = process.cwd()): Invocation {
  const invocation = {
    command,
    args,
    shell: false as const
  };
  if (process.platform !== 'win32') return invocation;
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const bases = isAbsolute(command) || /[\\/]/.test(command) ? [resolve(cwd, command)] : path.split(delimiter).filter(Boolean).map(dir => join(dir.replace(/^"|"$/g, ''), command));
  let denied: Error | undefined;
  for (const suffix of extname(command) ? [''] : ['.exe', '.ps1', '.cmd']) {
    for (const base of bases) {
      const file = base + suffix;
      try {
        if (!statSync(file, {
          throwIfNoEntry: false
        })?.isFile()) continue;
      } catch (error) {
        if (!['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        denied ??= error as Error;
        continue;
      }
      if (/\.exe$/i.test(file)) return {
        ...invocation,
        command: file
      };
      if (!/\.(cmd|ps1)$/i.test(file)) continue;
      let script: string;
      try {
        script = readFileSync(file, 'utf8');
      } catch (error) {
        denied ??= error as Error;
        continue;
      }
      // Match native .exe binaries wrapped by npm shims (e.g. Claude Code CLI on Windows).
      const exeEntries = [...script.matchAll(/(?:\$basedir|\$PSScriptRoot|%~dp0|%dp0%)[\\/]?([^"'\r\n$%]*?\.exe)["']/gi)];
      for (const match of exeEntries) {
        const entry = resolve(dirname(file), match[1]);
        if (/[\\/]node\.exe$/i.test(entry) || !existsSync(entry)) continue;
        return {
          command: entry,
          args: [...args],
          shell: false
        };
      }
      // npm itself uses two JS files. Only npm-cli.js / npx-cli.js is the entry.
      const entries = [...script.matchAll(/(?:\$basedir|\$PSScriptRoot|%~dp0|%dp0%)[\\/]?([^"'\r\n$%]*?\.(?:[cm]?js))["']/gi)];
      for (const match of entries) {
        const entry = resolve(dirname(file), match[1]);
        if (entry.endsWith('npm-prefix.js') || !existsSync(entry)) continue;
        const nodeTarget = resolveNodeForShim(dirname(file), path);
        return {
          command: nodeTarget.command,
          args: [entry, ...args],
          shell: false,
          ...(nodeTarget.envOverlay ? { envOverlay: nodeTarget.envOverlay } : {})
        };
      }
    }
  }
  if (denied) throw denied;
  return invocation;
}
export async function runManagedProcess(options: ProcessOptions) {
  const {
    signal,
    cwd,
    env
  } = options;
  signal?.throwIfAborted();
  const invocation = resolveCommandInvocation(options.command, options.args, env, cwd);
  const started = Date.now();
  const win = process.platform === 'win32';
  const electronOverlay = process.versions.electron && invocation.command === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;
  const overlay = electronOverlay || invocation.envOverlay ? { ...electronOverlay, ...invocation.envOverlay } : undefined;
  const spawnEnv = overlay ? { ...(env ?? process.env), ...overlay } : env;
  const child = spawn(invocation.command, invocation.args, {
    cwd,
    env: spawnEnv,
    shell: false,
    windowsHide: true,
    detached: !win,
    stdio: 'pipe'
  });
  let stdout = '',
    stderr = '',
    timedOut = false,
    stopping = false;
  let callbackError: unknown;
  const kill = () => {
    if (!child.pid || stopping) return;
    stopping = true;
    if (win) {
      const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => child.kill());
      killer.on('exit', code => {
        if (code) child.kill();
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  };
  const consume = (line: string, isError: boolean) => {
    if (isError) {
      stderr = (stderr + line + '\n').slice(-262144);
    } else {
      stdout = (stdout + line + '\n').slice(-262144);
    }
    try {
      (isError ? options.onStderr : options.onStdout)?.(line);
    } catch (error) {
      callbackError = error;
      kill();
    }
  };
  createInterface({
    input: child.stdout,
    crlfDelay: Infinity
  }).on('line', line => consume(line, false));
  createInterface({
    input: child.stderr,
    crlfDelay: Infinity
  }).on('line', line => consume(line, true));
  signal?.addEventListener('abort', kill, {
    once: true
  });
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    kill();
  }, options.timeoutMs);
  try {
    const exit = new Promise<number>((done, fail) => {
      child.once('error', fail);
      child.once('close', code => done(code ?? -1));
    });
    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') {
        callbackError = error;
        kill();
      }
    });
    child.stdin.end(options.stdin);
    const exitCode = await exit;
    if (callbackError) throw callbackError;
    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
      cancelled: signal?.aborted ?? false,
      durationMs: Date.now() - started
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
  }
}
