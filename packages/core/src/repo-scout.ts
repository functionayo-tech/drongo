import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { checkedPath, git } from '@drongo/runtime';
import { projectFilePath, readTextPrefix } from './context-budget.js';

const skipped = new Set(['.git', 'node_modules', '.drongo', 'dist', 'build', 'release', 'coverage']);
const stopWords = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'add', 'fix', 'update', 'please']);
const symbol = /^\s*(?:export (?:async )?(?:function|class|interface|type|const)|def|class|func|pub fn)\s+[^\r\n]+/gm;

export function buildRepoBrief(root: string, intent: string, forbiddenPaths: string[], maxChars = 3600) {
  root = realpathSync.native(root);
  const files = new Set<string>();
  const skeleton: string[] = [];
  const denied = forbiddenPaths.map(p => p.toLowerCase());
  function walk(dir: string, depth: number) {
    let entries;
    try { entries = readdirSync(checkedPath(root, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const name = dir ? dir + '/' + entry.name : entry.name;
      const lower = name.toLowerCase();
      if (entry.isSymbolicLink() || skipped.has(entry.name.toLowerCase()) || /^\.env/i.test(entry.name) ||
          /[\\:\x00-\x1f]|[. ]$/.test(entry.name) || denied.some(p => matchesGlob(lower, p) || matchesGlob(lower + '/', p))) continue;
      if (entry.isDirectory()) {
        if (depth < 2) skeleton.push(name + '/');
        walk(name, depth + 1);
      } else if (entry.isFile()) {
        files.add(name);
        if (!depth) skeleton.push(name);
      }
    }
  }
  walk('', 0);
  const read = (file: string, limit: number) => {
    try {
      const path = projectFilePath(root, file, forbiddenPaths);
      if (path) return readTextPrefix(path.full, limit);
    } catch { /* Missing, linked or non-text file. */ }
  };
  const stack: string[] = [];
  if (files.has('package.json')) {
    stack.push('Node.js');
    try {
      const pkg = JSON.parse(read('package.json', 131072) ?? '{}');
      const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
      if (Array.isArray(workspaces)) stack.push('workspaces: ' + workspaces.filter(w => typeof w === 'string').join(', ').slice(0, 240));
      if (pkg.scripts) stack.push('scripts: ' + Object.keys(pkg.scripts).join(', ').slice(0, 240));
    } catch { /* An incomplete manifest still identifies the stack. */ }
  }
  if (files.has('pyproject.toml')) {
    stack.push('Python (pyproject.toml)');
    const toml = read('pyproject.toml', 32768) ?? '';
    const section = toml.split(/^\s*\[(?:project|tool\.poetry)\.scripts\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
    const scripts = section?.match(/^[\w.-]+(?=\s*=)/gm);
    if (scripts?.length) stack.push('scripts: ' + scripts.join(', ').slice(0, 240));
  }
  if (files.has('Cargo.toml')) {
    const pkg = (read('Cargo.toml', 32768) ?? '').split(/^\s*\[package\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
    const name = pkg?.match(/^\s*name\s*=\s*["']([^"'\n]+)["']/m)?.[1];
    stack.push('Rust (Cargo.toml)' + (name ? ' ' + name.slice(0, 120) : ''));
  }
  if (files.has('go.mod')) {
    const module = read('go.mod', 4096)?.match(/^module\s+(\S+)/m)?.[1];
    stack.push('Go (go.mod)' + (module ? ' ' + module.slice(0, 120) : ''));
  }
  const keywords = new Set(intent.toLowerCase().match(/[a-z0-9]{3,}|\p{Script=Han}+/gu) ?? []);
  if (/\p{Script=Han}/u.test(intent)) {
    for (const word of new Intl.Segmenter('zh', { granularity: 'word' }).segment(intent)) {
      if (word.isWordLike && /\p{Script=Han}/u.test(word.segment)) keywords.add(word.segment);
    }
  }
  for (const word of stopWords) keywords.delete(word);
  const terms = [...keywords];
  const ranked = Array.from(files, name => {
    const path = name.toLowerCase();
    return { name, score: terms.reduce((n, word) => n + Number(path.includes(word)), 0) };
  }).filter(f => f.score).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const matchedFiles: string[] = [];
  const signatures: string[] = [];
  for (const { name } of ranked) {
    const text = read(name, 16384);
    if (text === undefined) continue;
    matchedFiles.push(name);
    const declarations = (text.match(symbol) ?? []).map(line => line.trim().split(/\s+=\s+|\s+\{/)[0]).join(', ').slice(0, 120);
    signatures.push(name + (declarations ? ' — ' + declarations : ''));
    if (matchedFiles.length === 5) break;
  }
  let hot: string[] = [];
  const gitEntry = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (files.size && (gitEntry?.isDirectory() || gitEntry?.isFile())) {
    try {
      const log = git(root, ['log', '-n', '8', '--name-only', '--pretty=format:', '-z', '--', '.']);
      hot = [...new Set(log.split('\0').filter(name => files.has(name)))].slice(0, 6);
    } catch { /* Unborn repository or git unavailable. */ }
  }
  const useful = files.size > 1 || stack.length || matchedFiles.length;
  const text = useful ? [
    'Repository (' + files.size + ' files): ' + skeleton.join(' ').slice(0, 900),
    stack.length && 'Stack: ' + stack.join('; '),
    signatures.length && 'Intent matches:\n' + signatures.join('\n'),
    hot.length && 'Recent files: ' + hot.join(', ')
  ].filter(Boolean).join('\n').slice(0, Math.max(0, maxChars)) : '';
  return { text, matchedFiles, savedTokenEstimate: text ? 1200 : 0 };
}
