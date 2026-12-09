import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { FileDiffStat } from '@drongo/protocol';
export interface Workspace {
  id: string;
  path: string;
  baseSha: string;
  copy: boolean;
  unborn?: boolean;
}
export const nativeFiles = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
export function safeId(id: string) {
  if (!/^[\w-][\w.-]{0,99}$/.test(id) || id.includes('..') || /[.]$|^(con|nul|aux|prn|com\d|lpt\d)(\.|$)/i.test(id)) throw new Error('Invalid identifier');
  return id;
}
export function checkedPath(root: string, ...segments: string[]) {
  const full = resolve(root, ...segments);
  const rel = relative(resolve(root), full);
  if (rel.startsWith('..') || resolve(root, rel) !== full || /^[A-Za-z]:/.test(rel)) throw new Error('Outside workspace');
  let current = resolve(root);
  if (lstatSync(current, {
    throwIfNoEntry: false
  })?.isSymbolicLink()) throw new Error('Symbolic link in managed root');
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (lstatSync(current, {
      throwIfNoEntry: false
    })?.isSymbolicLink()) throw new Error('Symbolic link in managed path');
  }
  return full;
}
export function git(cwd: string, args: string[], input?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '-c', 'user.name=Drongo', '-c', 'user.email=drongo@localhost', ...args], {
    cwd,
    input,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024
  });
  if (r.error || r.status !== 0) throw r.error ?? new Error(r.stderr.trim() || 'Git failed');
  return r.stdout;
}
function canonicalPath(p: string): string {
  const resolved = realpathSync.native(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
export class WorktreeManager {
  readonly root: string;
  constructor(root: string) {
    this.root = realpathSync.native(root);
  }
  private path(id: string) {
    return checkedPath(this.root, '.drongo/runtime/worktrees', safeId(id));
  }
  create(id: string): Workspace {
    const path = this.path(id);
    mkdirSync(dirname(path), {
      recursive: true
    });
    if (existsSync(path)) throw new Error('Workspace already exists');
    let baseSha: string | undefined,
      repository = false;
    try {
      repository = canonicalPath(git(this.root, ['rev-parse', '--show-toplevel']).trim()) === canonicalPath(this.root);
      if (repository) baseSha = git(this.root, ['rev-parse', '--verify', 'HEAD']).trim();
    } catch {/* An unborn repository has no baseline commit. */}
    if (baseSha) {
      git(this.root, ['worktree', 'add', '--detach', path, baseSha]);
      return {
        id,
        path,
        baseSha,
        copy: false
      };
    }
    mkdirSync(path);
    try {
      const include = (source: string) => !['.git', '.drongo', 'node_modules'].includes(basename(source)) && !/^\.env($|\.)/i.test(basename(source)) && !lstatSync(source).isSymbolicLink();
      for (const item of readdirSync(this.root)) {
        const source = join(this.root, item);
        if (include(source)) cpSync(source, join(path, item), {
          recursive: true,
          filter: include
        });
      }
      git(path, ['init', '-q']);
      git(path, ['add', '-A']);
      git(path, ['commit', '--allow-empty', '-qm', 'Isolated project baseline']);
      return {
        id,
        path,
        baseSha: git(path, ['rev-parse', 'HEAD']).trim(),
        copy: true,
        unborn: repository
      };
    } catch (error) {
      rmSync(this.path(id), {
        recursive: true,
        force: true
      });
      throw error;
    }
  }
  rewind(work: Workspace, revision?: string): Workspace {
    const path = this.path(work.id);
    const recreated = existsSync(path) ? undefined : this.create(work.id);
    try {
      if (recreated) {
        if (work.copy && !revision) return recreated;
        if (recreated.copy) git(path, ['fetch', '--no-tags', this.root, revision ?? work.baseSha]);
        work = { ...recreated, baseSha: work.baseSha };
      }
      if (canonicalPath(git(path, ['rev-parse', '--show-toplevel']).trim()) !== canonicalPath(path)) throw new Error('Invalid run workspace');
      git(path, ['checkout', '--detach', '--force', revision ?? work.baseSha]);
      git(path, ['clean', '-fdx']);
      return work;
    } catch (error) {
      if (recreated) this.cleanup(recreated);
      throw error;
    }
  }
  changes(work: Workspace, revision?: string): FileDiffStat[] {
    const cwd = this.path(work.id);
    if (!revision) git(cwd, ['add', '-A']);
    const args = ['diff', '--no-renames', '-z', work.baseSha, ...(revision ? [revision] : ['--cached'])];
    const fields = git(cwd, [...args, '--name-status']).split('\0');
    const stats = git(cwd, [...args, '--numstat']).split('\0');
    const files: FileDiffStat[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [added, deleted] = stats[i / 2].split('\t');
      files.push({
        path: fields[i + 1],
        status: fields[i] === 'A' ? 'added' : fields[i] === 'D' ? 'deleted' : 'modified',
        additions: Number(added) || 0,
        deletions: Number(deleted) || 0
      });
    }
    return files;
  }
  commit(work: Workspace) {
    const files = this.changes(work);
    if (files.some(f => nativeFiles.some(n => basename(f.path).toLowerCase() === n.toLowerCase()) || f.path.split('/').some(part => /^\.drongo$|^\.env($|\.)/i.test(part)))) throw new Error('Protected file changed');
    git(this.path(work.id), ['commit', '--allow-empty', '-qm', 'Drongo candidate']);
    return git(this.path(work.id), ['rev-parse', 'HEAD']).trim();
  }
  diff(work: Workspace, sha: string) {
    return git(this.path(work.id), ['diff', '--no-ext-diff', work.baseSha, sha]);
  }
  async inspect<T>(work: Workspace, sha: string, action: (cwd: string) => Promise<T>) {
    const path = this.path('inspection-' + randomUUID());
    const repo = this.path(work.id);
    git(repo, ['worktree', 'add', '--detach', path, sha]);
    try {
      return await action(path);
    } finally {
      git(repo, ['worktree', 'remove', '--force', path]);
    }
  }
  publish(work: Workspace, sha: string, previous?: string, runId = work.id) {
    const branch = 'drongo/' + safeId(runId);
    const repo = work.unborn ? this.root : this.path(work.id);
    if (work.unborn) git(repo, ['fetch', '--no-write-fetch-head', '--no-tags', this.path(work.id), sha]);
    this.assertDetached(repo, 'refs/heads/' + branch);
    if (git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/heads/' + branch]).trim() === sha) return branch;
    git(repo, ['update-ref', 'refs/heads/' + branch, sha, previous ?? '0'.repeat(sha.length)]);
    return branch;
  }
  private assertDetached(repo: string, ref: string) {
    if (git(repo, ['worktree', 'list', '--porcelain']).split(/\r?\n/).includes('branch ' + ref)) throw new Error('Branch is checked out: ' + ref);
  }
  merge(work: Workspace, sha: string) {
    // Merge into a private integration ref. Never move a branch checked out by a user.
    const repo = work.unborn ? this.root : this.path(work.id);
    const ref = 'refs/heads/drongo/integration';
    const old = git(repo, ['for-each-ref', '--format=%(objectname)', ref]).trim();
    this.assertDetached(repo, ref);
    const head = old || (work.copy ? work.baseSha : git(this.root, ['rev-parse', 'HEAD']).trim());
    if (old && git(repo, ['merge-base', old, sha]).trim() === sha) return;
    const tree = git(repo, ['merge-tree', '--write-tree', head, sha]).trim();
    const commit = git(repo, ['commit-tree', tree, '-p', head, '-p', sha, '-m', 'Integrate ' + work.id]).trim();
    git(repo, ['update-ref', ref, commit, old || '0'.repeat(sha.length)]);
  }
  cleanup(work: Workspace) {
    const path = this.path(work.id);
    if (work.copy) {
      rmSync(path, {
        recursive: true,
        force: true
      });
    } else {
      git(this.root, ['worktree', 'remove', '--force', path]);
    }
  }
}
