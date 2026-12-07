import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ProjectSummary } from '@drongo/protocol';
import { atomicWrite, globalConfigDir } from './config.js';

export interface RegisteredProject {
  id: string;
  name: string;
  rootPath: string;
  addedAt: string;
}

export function projectIdForPath(rootPath: string): string {
  const canonical = normalizeProjectRoot(rootPath);
  return 'proj-' + createHash('sha256').update(canonical.toLowerCase()).digest('hex').slice(0, 12);
}

export function normalizeProjectRoot(rootPath: string, baseDir = process.cwd()): string {
  const abs = resolve(baseDir, rootPath.trim());
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error('Project directory does not exist: ' + abs);
  }
  return realpathSync(abs);
}

export class ProjectRegistry {
  private readonly file: string;

  constructor(globalDir = globalConfigDir()) {
    this.file = join(globalDir, 'projects.json');
  }

  private readAll(): RegisteredProject[] {
    if (!existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (p): p is RegisteredProject =>
          Boolean(p && typeof p.id === 'string' && typeof p.rootPath === 'string' && typeof p.name === 'string')
      );
    } catch {
      return [];
    }
  }

  private writeAll(list: RegisteredProject[]) {
    atomicWrite(this.file, JSON.stringify(list, null, 2) + '\n');
  }

  list(): RegisteredProject[] {
    return this.readAll();
  }

  get(id: string): RegisteredProject | undefined {
    return this.readAll().find((p) => p.id === id);
  }

  rename(id: string, name: string): RegisteredProject {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Project name cannot be empty');
    const list = this.readAll();
    const target = list.find((p) => p.id === id);
    if (!target) throw new Error('Unknown project id');
    target.name = trimmed;
    this.writeAll(list);
    return target;
  }

  remove(id: string): RegisteredProject {
    const list = this.readAll();
    const index = list.findIndex((p) => p.id === id);
    if (index === -1) throw new Error('Unknown project id');
    if (list.length <= 1) throw new Error('Cannot remove the last active project');
    const [removed] = list.splice(index, 1);
    this.writeAll(list);
    return removed;
  }

  register(rootPath: string, name?: string, baseDir = process.cwd()): RegisteredProject {
    const canonical = normalizeProjectRoot(rootPath, baseDir);
    const id = projectIdForPath(canonical);
    const list = this.readAll();
    const existing = list.find((p) => p.id === id);
    if (existing) {
      if (name && name.trim() && name.trim() !== existing.name) {
        existing.name = name.trim();
        this.writeAll(list);
      }
      return existing;
    }
    const entry: RegisteredProject = {
      id,
      name: (name && name.trim()) || basename(canonical) || canonical,
      rootPath: canonical,
      addedAt: new Date().toISOString(),
    };
    list.push(entry);
    this.writeAll(list);
    return entry;
  }

  toSummaries(
    activeId: string,
    stats?: (projectId: string, rootPath: string) => Pick<ProjectSummary, 'taskCount' | 'activeRunCount'>
  ): ProjectSummary[] {
    return this.readAll().map((p) => {
      const s = stats?.(p.id, p.rootPath) ?? { taskCount: null, activeRunCount: null };
      return {
        id: p.id,
        name: p.name,
        rootPath: p.rootPath,
        active: p.id === activeId,
        taskCount: s.taskCount,
        activeRunCount: s.activeRunCount,
      };
    });
  }
}
