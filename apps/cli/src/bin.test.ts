import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectCliInvocation } from './bin.js';

test('CLI runs directly and through a link, and stays silent on import', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-bin-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const url = new URL('./bin.js', import.meta.url);
  const bin = fileURLToPath(url);
  let linked = join(cwd, 'drongo');
  try {
    symlinkSync(bin, linked, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // An unprivileged directory junction exercises the same real-path resolution.
    symlinkSync(dirname(bin), join(cwd, 'dist'), 'junction');
    linked = join(cwd, 'dist', 'bin.js');
  }
  assert.ok(isDirectCliInvocation(url.href, linked));
  assert.ok(!isDirectCliInvocation(url.href, undefined));
  const missing = join(cwd, 'missing.js');
  assert.ok(isDirectCliInvocation(pathToFileURL(missing).href, process.platform === 'win32' ? missing.toUpperCase() : missing));
  function run(...args: string[]) {
    const child = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, XDG_CONFIG_HOME: cwd } });
    assert.ifError(child.error);
    return child;
  }
  const direct = run(bin, '--help');
  const viaLink = run(linked, '--help');
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(viaLink.status, 0, viaLink.stderr);
  assert.equal(viaLink.stdout, direct.stdout);
  for (const command of ['init', 'doctor', 'verify', 'run', 'ui', 'agent', 'mcp']) {
    assert.ok(viaLink.stdout.includes('drongo ' + command));
  }
  const invalid = run(linked, 'unknown-command');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /drongo --help/);
  const importer = join(cwd, 'import.mjs');
  writeFileSync(importer, 'import ' + JSON.stringify(url.href));
  const imported = run(importer);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
});

test('run accepts an Ultra token profile override', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-ultra-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL('./bin.js', import.meta.url));
  const child = spawnSync(process.execPath, [bin, 'run', 'Fix a typo', '--dry-run', '--token-profile', 'ultra'], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 30000,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd, DRONGO_MAGPIE_URL: 'disabled:' }
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const snapshot = JSON.parse(child.stdout);
  assert.equal(snapshot.run.tokenProfile, 'ultra');
  assert.equal(snapshot.run.state, 'awaiting_approval');
});
