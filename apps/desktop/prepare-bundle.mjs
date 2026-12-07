import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const outRoot = join(__dirname, 'app-bundle');

rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

const packages = [
  { name: '@drongo/protocol', src: join(repoRoot, 'packages/protocol') },
  { name: '@drongo/runtime', src: join(repoRoot, 'packages/runtime') },
  { name: '@drongo/adapters', src: join(repoRoot, 'packages/adapters') },
  { name: '@drongo/core', src: join(repoRoot, 'packages/core') },
  { name: 'drongo', src: join(repoRoot, 'apps/cli') },
];

for (const pkg of packages) {
  const distDir = join(pkg.src, 'dist');
  if (!existsSync(distDir)) {
    throw new Error(`Missing build output for ${pkg.name}: ${distDir}. Run "npm run build" at repo root first.`);
  }
  const dest = join(outRoot, 'node_modules', ...pkg.name.split('/'));
  mkdirSync(dest, { recursive: true });
  cpSync(distDir, join(dest, 'dist'), { recursive: true });
  writeFileSync(
    join(dest, 'package.json'),
    JSON.stringify(
      {
        name: pkg.name,
        version: JSON.parse(readFileSync(join(pkg.src, 'package.json'), 'utf8')).version,
        type: 'module',
        main: './dist/index.js',
        exports: { '.': './dist/index.js' },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
}

const studioDist = join(repoRoot, 'apps/studio/dist');
if (!existsSync(studioDist)) {
  throw new Error(`Missing Studio build output: ${studioDist}. Run "npm run build" at repo root first.`);
}
cpSync(studioDist, join(outRoot, 'studio'), { recursive: true });

console.log('Prepared self-contained desktop bundle at', outRoot);
