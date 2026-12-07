import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(fileURLToPath(import.meta.url));
const tmpBase = join(root, 'node_modules', '.cache-test');
mkdirSync(tmpBase, { recursive: true });
const work = mkdtempSync(join(tmpBase, 'run-'));
const outfile = join(work, 'App.test.mjs');

try {
  await build({
    entryPoints: [join(root, 'src/App.test.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    jsx: 'automatic',
    outfile,
  });
  const res = spawnSync(process.execPath, ['--test', outfile], {
    cwd: root,
    stdio: 'inherit',
  });
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
