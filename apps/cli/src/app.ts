import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DrongoOrchestrator } from '@drongo/core';
import { startServer } from './server.js';

function executable(paths: string[]) {
  return paths.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
}
function onPath(names: string[]) {
  return (process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(dir => names.map(name => join(dir.replace(/^"|"$/g, ''), name)));
}
function browser() {
  const names = ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  if (process.platform === 'win32') {
    const dirs = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA];
    return executable([...dirs.flatMap(dir => dir ? [join(dir, 'Microsoft/Edge/Application/msedge.exe'), join(dir, 'Google/Chrome/Application/chrome.exe')] : []), ...onPath(['msedge.exe', 'chrome.exe'])]);
  }
  const bundles = process.platform === 'darwin' ? ['/Applications', join(homedir(), 'Applications')].flatMap(dir =>
    ['Microsoft Edge', 'Google Chrome', 'Chromium'].map(name => join(dir, name + '.app/Contents/MacOS', name))) : [];
  return executable([...bundles, ...onPath(names)]);
}
function electron(main: string) {
  if (!existsSync(main)) return;
  try {
    const installed: unknown = createRequire(main)('electron');
    if (typeof installed === 'string' && executable([installed])) return installed;
  } catch { /* Electron may be installed on PATH instead. */ }
  return executable(onPath([process.platform === 'win32' ? 'electron.exe' : 'electron']));
}

// A dedicated Chromium profile keeps the app window in the child process we own.
async function waitForWindow(child?: ChildProcess) {
  let stop!: () => void;
  try {
    await new Promise<void>((resolve, reject) => {
      stop = () => { if (child) child.kill(); else resolve(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      child?.once('error', reject);
      child?.once('exit', (code, signal) => {
        if (code && !child.killed && !signal) reject(new Error('Window process exited with code ' + code));
        else resolve();
      });
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
export async function launchApp(port: number) {
  const main = fileURLToPath(new URL('../../desktop/main.mjs', import.meta.url));
  const native = electron(main);
  if (native) {
    await waitForWindow(spawn(native, [main, '--port', String(port)], {
      stdio: 'inherit',
      windowsHide: false,
      env: { ...process.env, DRONGO_PROJECT_DIR: process.cwd() }
    }));
    return;
  }
  const o = await DrongoOrchestrator.open();
  let host: Awaited<ReturnType<typeof startServer>> | undefined;
  let profile: string | undefined;
  try {
    host = await startServer(o, port);
    console.log(host.url);
    const command = browser();
    if (!command) return await waitForWindow();
    profile = mkdtempSync(join(tmpdir(), 'drongo-app-'));
    await waitForWindow(spawn(command, ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-background-mode', '--app=' + host.url], { stdio: 'ignore', windowsHide: true }));
  } finally {
    try { await host?.close(); } finally { await o.close(); }
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
