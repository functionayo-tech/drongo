import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import type { AgentProfile, CompiledInstructionsManifest, InstructionFileResponse, InstructionLayer, InstructionScope, InstructionTreeNode, Mandate, PermissionSummary, RoleKind, SaveInstructionRequest } from '@drongo/protocol';
import { checkedPath, nativeFiles, safeId } from '@drongo/runtime';
import { claudePromptArgLimit } from '@drongo/adapters';
import { atomicWrite, globalConfigDir, roles } from './config.js';
export const hash = (content: string) => createHash('sha256').update(content).digest('hex');
export const forbidden = [...nativeFiles, ...nativeFiles.map(n => '**/' + n), '.drongo/**', '**/.env*', '.git/**'];
function covers(pattern: string, other: string) {
  return pattern === '**' || pattern === other ||
    (pattern.endsWith('/**') && other.startsWith(pattern.slice(0, -2))) ||
    (!/[*?[\]{}]/.test(other) && matchesGlob(other, pattern));
}
function intersectDirectory(directory:string, filePattern:string) {
  if (/^[\w./-]+\/\*\*$/.test(directory) && /^\*\*\/[^/]+$/.test(filePattern)) {
    return directory + filePattern.slice(2);
  }
}
function restrict(p: PermissionSummary, next: Partial<PermissionSummary>, conflicts: string[], label: string) {
  if (!next || typeof next !== 'object') throw new Error('Invalid permissions in ' + label);
  for (const k of ['canWrite', 'canRunCommands', 'localOnly'] as const) {
    if (next[k] === undefined) continue;
    if (typeof next[k] !== 'boolean') throw new Error('Invalid ' + k + ' in ' + label);
    const value = k === 'localOnly' ? p[k] || next[k] : p[k] && next[k];
    if (value !== next[k]) conflicts.push(label + ' cannot relax ' + k);
    p[k] = value;
  }
  for (const k of ['allowedPaths', 'forbiddenPaths'] as const) {
    if (next[k] !== undefined && !(Array.isArray(next[k]) && next[k].every(v => typeof v === 'string'))) throw new Error('Invalid ' + k + ' in ' + label);
  }
  if (next.allowedPaths) {
    const paths = new Set<string>();
    for (const a of p.allowedPaths) {
      for (const b of next.allowedPaths) {
        if (covers(a, b)) {
          paths.add(b);
        } else if (covers(b, a)) {
          paths.add(a);
        } else {
          const intersection = intersectDirectory(a, b) ?? intersectDirectory(b, a);
          if (intersection) paths.add(intersection);
        }
      }
    }
    if (next.allowedPaths.some(b => !p.allowedPaths.some(a => covers(a, b)))) conflicts.push(label + ' restricted by earlier allowedPaths');
    p.allowedPaths = [...paths];
  }
  p.forbiddenPaths = [...new Set([...p.forbiddenPaths, ...(next.forbiddenPaths ?? [])])];
}
export class InstructionEngine {
  constructor(readonly root: string, readonly global = globalConfigDir()) {}
  read(scope: InstructionScope, key?: string): InstructionFileResponse {
    const agent = scope === 'global-agent' || scope === 'project-agent';
    if (agent) safeId(key ?? '');
    if (scope === 'project-role' && !roles.includes(key as RoleKind)) throw new Error('Invalid role');
    if (scope === 'native-project' && !nativeFiles.includes(key ?? '')) throw new Error('Invalid native file');
    const paths: Partial<Record<InstructionScope, string[]>> = {
      'global-default': ['agent.md'],
      'global-agent': ['agents', key!, 'agent.md'],
      'project-shared': ['.drongo', 'agent.md'],
      'project-memory': ['.drongo', 'memory.md'],
      'project-role': ['.drongo', 'roles', key!, 'agent.md'],
      'project-agent': ['.drongo', 'agents', key!, 'agent.md'],
      'native-project': [key!]
    };
    if (!Object.hasOwn(paths, scope)) throw new Error('Invalid instruction scope');
    const path = checkedPath(scope.startsWith('global-') ? this.global : this.root, ...paths[scope]!);
    const stat = statSync(path, {
      throwIfNoEntry: false
    });
    const id = key ? scope + ':' + key : scope;
    return {
      node: {
        id,
        scope,
        key,
        label: id,
        path,
        exists: !!stat,
        readOnly: scope === 'native-project',
        byteLength: stat?.size ?? 0
      },
      content: stat ? readFileSync(path, 'utf8') : ''
    };
  }
  write(req: SaveInstructionRequest) {
    if (req.scope === 'native-project' || req.scope === 'runtime-mandate') throw new Error('Read-only instructions');
    const {
      node
    } = this.read(req.scope, req.key);
    if (typeof req.content !== 'string') throw new Error('Invalid content');
    atomicWrite(node.path, req.content);
    return this.read(req.scope, req.key);
  }
  list(profiles: AgentProfile[]): InstructionTreeNode[] {
    return [this.read('global-default'), ...profiles.map(p => this.read('global-agent', p.id)), this.read('project-shared'), this.read('project-memory'), ...roles.map(r => this.read('project-role', r)), ...profiles.map(p => this.read('project-agent', p.id)), ...nativeFiles.map(n => this.read('native-project', n)).filter(f => f.node.exists)].map(f => f.node);
  }
  compile(profile: AgentProfile, role: RoleKind, mandate?: Mandate): CompiledInstructionsManifest {
    if (!roles.includes(role)) throw new Error('Invalid role');
    const mode = ({
      claude: 'system-prompt',
      codex: 'stdin',
      'openai-http': 'system-prompt',
      antigravity: 'system-prompt',
      gemini: 'system-prompt',
      opencode: 'system-prompt',
      pi: 'system-prompt'
    } as const)[profile.adapter];
    const layers: InstructionLayer[] = [this.read('global-default'), this.read('global-agent', profile.id), this.read('project-shared'), this.read('project-role', role), this.read('project-agent', profile.id)].map(({
      node,
      content
    }) => ({
      ...node,
      content,
      injectionMode: mode,
      sha256: hash(content)
    }));
    const content = JSON.stringify({
      role,
      mandate: mandate ?? null
    });
    layers.push({
      id: 'runtime-mandate',
      scope: 'runtime-mandate',
      label: 'Runtime Mandate',
      path: '',
      readOnly: true,
      exists: true,
      content,
      sha256: hash(content),
      injectionMode: mode
    });
    const p: PermissionSummary = {
      canWrite: role === 'worker',
      canRunCommands: role === 'worker',
      localOnly: false,
      allowedPaths: ['**'],
      forbiddenPaths: [...forbidden]
    };
    const conflicts: string[] = [];
    // A fenced drongo-permissions JSON object is machine-readable. Other Markdown remains prose.
    for (const layer of layers) {
      for (const match of layer.content.matchAll(/^\x60{3}drongo-permissions\s*\r?\n([\s\S]*?)^\x60{3}\s*$/gm)) {
        restrict(p, JSON.parse(match[1]), conflicts, layer.label);
      }
    }
    if (mandate) restrict(p, {
      allowedPaths: mandate.allowedPaths,
      forbiddenPaths: mandate.forbiddenPaths
    }, conflicts, 'Runtime Mandate');
    const effectivePrompt = [...layers.filter(l => l.content.trim()).map(l => '## ' + l.label + '\n' + l.content), 'Effective permissions: ' + JSON.stringify(p)].join('\n\n');
    if (profile.adapter === 'claude' && effectivePrompt.length > claudePromptArgLimit) {
      for (const layer of layers) layer.injectionMode = 'stdin';
    }
    return {
      profileId: profile.id,
      role,
      compiledAt: new Date().toISOString(),
      layers,
      combinedHash: hash(effectivePrompt),
      effectivePrompt,
      conflicts,
      permissionSummary: p
    };
  }
}
