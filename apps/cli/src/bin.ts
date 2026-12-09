#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '@drongo/adapters';
import type { RoleKind, TokenProfile } from '@drongo/protocol';
import { startServer } from './server.js';
const help = ['drongo init', 'drongo doctor [--json]', 'drongo verify [--agent <id>] [--role <role>] [--live]', 'drongo explain instructions --agent <id> --role <role>', 'drongo run "<intent>" [--token-profile eco|balanced|ultra|max] [--auto-approve] [--dry-run]', 'drongo ui [--port 4318] [--no-open]', 'drongo app [--port 0]', 'drongo setup agy-statusline', 'drongo hook agy-statusline', 'drongo agent --help', 'drongo mcp', 'drongo --help'].join('\n');
export async function main(args = process.argv.slice(2)) {
  if (args[0] === 'agent') return (await import('./agent-cli.js')).agentCli(args.slice(1));
  if (args[0] === 'mcp' && args.length === 1) return (await import('./mcp.js')).serveMcp();
  if (args[0] === 'setup' && args[1] === 'agy-statusline') {
    const { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const binPath = fileURLToPath(import.meta.url);
    const configRoot = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'drongo', 'hooks');
    mkdirSync(configRoot, { recursive: true });
    const isWin = process.platform === 'win32';
    const hookScript = join(configRoot, isWin ? 'agy-statusline.cmd' : 'agy-statusline.sh');
    if (isWin) {
      writeFileSync(hookScript, `@echo off\r\n"${process.execPath}" "${binPath}" hook agy-statusline\r\n`, 'utf8');
    } else {
      writeFileSync(hookScript, `#!/bin/sh\nexec "${process.execPath}" "${binPath}" hook agy-statusline\n`, 'utf8');
      chmodSync(hookScript, 0o755);
    }
    const agyDir = join(homedir(), '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    const settingsPath = join(agyDir, 'settings.json');
    let settings: Record<string, unknown> = {};
    if (existsSync(settingsPath)) {
      try { settings = JSON.parse(readFileSync(settingsPath, 'utf8')); } catch { settings = {}; }
    }
    settings.statusLine = { type: 'command', command: hookScript };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, settingsPath, hookScript }, null, 2));
    return;
  }
  if (args[0] === 'hook' && args[1] === 'agy-statusline') {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk.toString('utf8');
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'drongo', 'telemetry');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'antigravity-statusline.json'),
      JSON.stringify({ ...parsed, observedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8'
    );
    const model = typeof parsed?.model === 'string'
      ? parsed.model
      : parsed?.model?.display_name || parsed?.model?.name || parsed?.model?.id
        ? String(parsed.model.display_name || parsed.model.name || parsed.model.id)
        : 'Antigravity';
    const ctxPct = parsed?.context_window?.used_percentage ?? parsed?.context_window?.percentage;
    const gem5h = parsed?.quota?.['gemini-5h']?.remaining_fraction ?? parsed?.quotas?.gemini?.rolling_5h?.remaining_fraction ?? parsed?.quota?.remaining_fraction;
    const remPct = parsed?.quota?.remaining_percent ?? parsed?.remaining_percent ?? (typeof gem5h === 'number' ? Math.round(gem5h * 100) : undefined);
    const parts = [model];
    if (typeof ctxPct === 'number') parts.push(`ctx ${Math.round(ctxPct)}%`);
    if (typeof remPct === 'number') parts.push(`quota ${Math.round(Number(remPct))}%`);
    console.log(parts.join(' · '));
    return;
  }
  const {
    values,
    positionals: [cmd, arg, ...rest]
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: {
        type: 'boolean'
      },
      json: {
        type: 'boolean'
      },
      agent: {
        type: 'string'
      },
      role: {
        type: 'string'
      },
      live: {
        type: 'boolean'
      },
      port: {
        type: 'string'
      },
      'no-open': {
        type: 'boolean'
      },
      'auto-approve': {
        type: 'boolean'
      },
      'dry-run': {
        type: 'boolean'
      },
      'token-profile': {
        type: 'string'
      }
    }
  });
  if (!cmd || values.help) {
    console.log(help);
    return;
  }
  if (cmd === 'app') {
    const port = Number(values.port ?? 0);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
    return (await import('./app.js')).launchApp(port);
  }
  if (cmd === 'doctor') {
    const report = await runDoctor(process.cwd());
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const toolLines = report.tools.map(t => {
        const name = t.label.padEnd(24);
        if (t.detected) return `${name} ${t.version || 'detected'}`;
        return `${name} unavailable${t.installHint ? `  (install: ${t.installHint})` : ''}`;
      });
      console.log(['Node ' + report.nodeVersion, report.gitVersion ?? 'Git unavailable', 'SQLite ' + (report.sqliteReady ? 'ready' : 'unavailable'), ...toolLines, ...report.warnings].join('\n'));
    }
    return;
  }
  if (!['init', 'verify', 'explain', 'run', 'ui'].includes(cmd)) throw new Error(help);
  const { DrongoOrchestrator, roles } = await import('@drongo/core');
  const o = await DrongoOrchestrator.open();
  try {
    if (cmd === 'init') {
      o.saveConfig(o.config);
      console.log('.drongo/config.json');
    }
    if (cmd === 'verify' || cmd === 'explain') {
      const role = values.role as RoleKind | undefined;
      if (role && !roles.includes(role)) throw new Error('Unknown role');
      if (cmd === 'explain') {
        if (arg !== 'instructions' || !values.agent || !role) throw new Error(help);
        console.log(JSON.stringify(o.previewInstructions(values.agent, role).manifest, null, 2));
      } else {
        const profiles = o.config.profiles.filter(p => values.agent ? p.id === values.agent : p.enabled);
        if (!profiles.length) throw new Error('No matching agent profile');
        for (const p of profiles) {
          for (const r of role ? [role] : p.roles) {
            const {
              report
            } = await o.verifyAgent(p.id, r, values.live);
            console.log(JSON.stringify(report, null, 2));
            if (report.grade === 'fail') process.exitCode = 1;
          }
        }
      }
    }
    if (cmd === 'run') {
      if (!arg) throw new Error(help);
      const run = o.createRun({
        intent: [arg, ...rest].join(' '),
        tokenProfile: values['token-profile'] as TokenProfile | undefined,
        autoApprove: values['auto-approve'],
        dryRun: values['dry-run']
      });
      const result = await o.waitForRun(run.run.id);
      console.log(JSON.stringify(result, null, 2));
      if (result.run.state === 'failed') process.exitCode = 1;
    }
    if (cmd === 'ui') {
      const port = Number(values.port ?? 4318);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
      const host = await startServer(o, port);
      console.log(host.url);
      if (!values['no-open']) {
        const win = process.platform === 'win32';
        const child = spawn(win ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', win ? ['url.dll,FileProtocolHandler', host.url] : [host.url], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore'
        });
        child.on('error', () => console.error('Open ' + host.url + ' in your browser'));
        child.unref();
      }
      await new Promise<void>(done => {
        const stop = () => {
          void host.close();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        host.server.once('close', () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          done();
        });
      });
    }
  } finally {
    await o.close();
  }
}
export function isDirectCliInvocation(metaUrl: string, argv1: string | undefined) {
  if (!argv1) return false;
  function canonical(path: string) {
    try { return realpathSync.native(path); }
    catch { return resolve(path); }
  }
  const modulePath = canonical(fileURLToPath(metaUrl));
  const entryPath = canonical(argv1);
  return process.platform === 'win32' ? modulePath.toLowerCase() === entryPath.toLowerCase() : modulePath === entryPath;
}
if (isDirectCliInvocation(import.meta.url, process.argv[1])) main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
