import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('desktop bundle uses each workspace package version', t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-bundle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const desktop = join(root, 'apps/desktop');
  mkdirSync(desktop, { recursive: true });
  mkdirSync(join(root, 'apps/studio/dist'), { recursive: true });
  copyFileSync(new URL('./prepare-bundle.mjs', import.meta.url), join(desktop, 'prepare-bundle.mjs'));
  const packages = ['protocol', 'runtime', 'adapters', 'core', 'cli'].map((pkg, i) => ({
    dir: join(root, pkg === 'cli' ? 'apps' : 'packages', pkg),
    name: pkg === 'cli' ? 'drongo' : '@drongo/' + pkg,
    version: '1.2.' + i
  }));
  for (const { dir, name, version } of packages) {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
  }
  execFileSync(process.execPath, ['prepare-bundle.mjs'], { cwd: desktop, windowsHide: true });
  for (const { name, version } of packages) {
    const manifest = join(desktop, 'app-bundle/node_modules', name, 'package.json');
    assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, version, name);
  }
});
