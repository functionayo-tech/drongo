import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { countRuns, isActiveRun } from '@drongo/protocol';
import type { AgentEvent, AgentProfile, Attempt, BootstrapResponse, ClarificationQuestion, ClarifyRunRequest, ContinueRunRequest, CreateRunRequest, DeliverRunRequest, DiscoveredModels, DoctorReport, DrongoConfig, GateCommandResult, InstructionScope, QuotaWindow, RoleKind, Run, RunDetailSnapshot, SaveInstructionRequest, Step, Ticket, UsageSummary, Verdict } from '@drongo/protocol';
import { adapters, collectLiveQuotas, discoverModels as probeModels, runDoctor, unquote, verifyAgentProfile } from '@drongo/adapters';
import type { AttemptInput, AttemptResult, QuotaProbeOptions } from '@drongo/adapters';
import { checkedPath, GateRunner, git, WorktreeManager } from '@drongo/runtime';
import type { GateCommand, Workspace } from '@drongo/runtime';
import { globalConfigDir, loadConfig, readConfig, roles, saveConfig } from './config.js';
import { buildPinnedContext, classifyTaskComplexity, compactConversation, compressGateResults, distillDiff, estimateTokens, projectFilePath } from './context-budget.js';
import { forbidden, hash, InstructionEngine } from './instructions.js';
import { projectIdForPath } from './projects.js';
import { differentModel, profilePool, route } from './router.js';
import { buildRepoBrief } from './repo-scout.js';
import { readProjectMemory, recordProjectMemory } from './memory.js';
import { emptyTokenSavings, isCurrentStep, Store } from './store.js';
import type { RunContext } from './store.js';
export interface StepInput extends AttemptInput {
  role: RoleKind;
  run: Run;
  gateResults: GateCommandResult[];
}
export type StepExecutor = (input: StepInput) => Promise<AttemptResult>;
export interface OrchestratorOptions {
  quotaProbe?: QuotaProbeOptions;
  doctor?: DoctorReport;
  globalDir?: string;
  executor?: StepExecutor;
  gates?: GateCommand[];
}
const now = () => new Date().toISOString();
const workerInstruction = 'Implement in this workspace, or return a unified git diff for host application.';
const reviewInstruction = 'Review this candidate against the goal as amended by any user rework requirement, and check the host gates. Return only JSON {"decision":"PASS or REJECT","summary":"reason"}.';
export function isQuotaExhaustedError(text: string): boolean {
  return /\b429\b|rate.?limit|usage.?limit|quota|resource has been exhausted|too many requests|insufficient_quota|limit reached|try again at|overloaded/i.test(text);
}
function workerEffort(round: number, complexity: ReturnType<typeof classifyTaskComplexity>) {
  if (round >= 2) return 'xhigh';
  if (round === 1 || complexity === 'complex') return 'high';
  return complexity === 'trivial' ? 'low' : 'medium';
}
function runSettings(req: Pick<CreateRunRequest, 'mode' | 'tokenProfile' | 'contextFiles'>, config: DrongoConfig, previous?: Run) {
  const { mode = previous?.mode ?? 'auto', tokenProfile = previous?.tokenProfile ?? config.features.tokenProfile ?? 'balanced',
    contextFiles = previous?.contextFiles ?? [] } = req;
  if (!['auto', 'chat', 'build'].includes(mode) || !['eco', 'balanced', 'ultra', 'max'].includes(tokenProfile) ||
      !Array.isArray(contextFiles) || contextFiles.length > 12 || !contextFiles.every(f => typeof f === 'string' && f.trim())) {
    throw new Error('Invalid mode, token profile or context files');
  }
  return { mode, tokenProfile, contextFiles: [...new Set(contextFiles)] };
}
function directAnswer(text: string): string | undefined {
  const fenced = text.trim().match(/^(`{3,}|~{3,})drongo-direct[^\S\n]*\n([\s\S]+)\n\1$/i);
  if (fenced) return fenced[2].trim() || undefined;
  try {
    const body = JSON.parse(unquote(text));
    if (body?.status === 'direct_answer' && typeof body.answer === 'string') return body.answer.trim() || undefined;
  } catch { /* Plain Markdown plans follow the normal approval path. */ }
}
const inFlight: Run['state'][] = ['queued', 'planning', 'executing', 'verifying', 'integrating'];
interface ParsedClarification {
  prose?: string;
  summary?: string;
  questions: ClarificationQuestion[];
}
function normalizeClarificationPayload(body: unknown): { summary?: string; questions: ClarificationQuestion[] } | undefined {
  const obj = body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
  if (obj?.status !== 'needs_clarification' || !Array.isArray(obj.questions)) return;
  const clean = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
  const questions: ClarificationQuestion[] = [];
  for (const [i, rawQ] of obj.questions.entries()) {
    const q = rawQ && typeof rawQ === 'object' ? rawQ as Record<string, unknown> : undefined;
    const question = clean(q?.question);
    if (!question || (q?.options !== undefined && !Array.isArray(q.options))) continue;
    const id = clean(q?.id) ?? 'q' + (i + 1);
    if (questions.some(previous => previous.id === id)) continue;
    const options: ClarificationQuestion['options'] = [];
    for (const [j, rawOpt] of ((q?.options as unknown[]) ?? []).entries()) {
      const option = rawOpt && typeof rawOpt === 'object' ? rawOpt as Record<string, unknown> : undefined;
      const label = clean(option?.label);
      const optionId = clean(option?.id) ?? 'o' + (j + 1);
      if (label && !options.some(previous => previous.id === optionId)) {
        options.push({ id: optionId, label, description: clean(option?.description), recommended: option?.recommended === true });
      }
    }
    const allowCustom = q?.allowCustom !== false;
    if (options.length || allowCustom) questions.push({ id, question, header: clean(q?.header), options, allowCustom });
  }
  if (questions.length) return { summary: clean(obj.summary), questions };
}
function parseClarification(text: string): ParsedClarification | undefined {
  // 1. Scan all fenced code blocks (preferring the last valid needs_clarification block)
  // so Commander can present a Markdown overview/table followed by a clarification block.
  const fenceRe = /(?:`{3}|~~~)(?:drongo-clarification|json)?\s*\n([\s\S]*?)\n(?:`{3}|~~~)/gi;
  const matches = [...text.matchAll(fenceRe)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];
    try {
      const parsed = normalizeClarificationPayload(JSON.parse(m[1]));
      if (parsed) {
        const start = m.index ?? 0;
        const prose = [text.slice(0, start).trim(), text.slice(start + m[0].length).trim()].filter(Boolean).join('\n\n') || undefined;
        return { ...parsed, prose };
      }
    } catch { /* try next block */ }
  }
  // 2. Try bare JSON (whole response or trailing JSON object)
  try {
    const parsed = normalizeClarificationPayload(JSON.parse(unquote(text)));
    if (parsed) return parsed;
  } catch { /* fall through */ }
  if (text.includes('"needs_clarification"')) {
    const start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = normalizeClarificationPayload(JSON.parse(text.slice(start, end + 1)));
        if (parsed) {
          const prose = text.slice(0, start).trim() || undefined;
          return { ...parsed, prose };
        }
      } catch { /* ignore */ }
    }
  }
}
function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/\*\*|__|~~|\*/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
/**
 * High-precision fallback: if an LLM presents a Markdown comparison table or numbered options
 * and explicitly closes by asking the user to pick/confirm one, extract those options into a
 * structured clarification prompt so the user still gets the interactive picker above the composer.
 */
function inferClarificationFromProse(text: string): ParsedClarification | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const nonEmpty = lines.map(l => l.trim()).filter(Boolean);
  if (nonEmpty.length < 3) return;
  const tail = nonEmpty.slice(-6);
  const choiceCue = /(?:哪一个|哪款|哪种|哪项|哪个|选哪|优先|倾向|想先|确认|选择|告诉我|请问|更喜欢|想从哪|打算选|which option|which one|which direction|which approach|would you like|would you prefer|please confirm|let me know which|choose one|pick one)/i;
  const questionLine = [...tail].reverse().find(l => /[?？]\s*$/.test(l) && choiceCue.test(l));
  if (!questionLine) return;
  const cleanQuestion = stripMarkdownInline(questionLine.replace(/^(?:[-*•>]\s*|\d+[.)]\s*)/, ''));
  if (cleanQuestion.length < 4) return;

  const options: ClarificationQuestion['options'] = [];
  const pushOption = (rawLabel: string, rawDesc?: string) => {
    const label = stripMarkdownInline(rawLabel).replace(/^(?:\d+[.、)）]\s*|[A-F][.、)）]\s*|选项\s*\d+[:：]?\s*)/i, '').trim();
    const description = rawDesc ? stripMarkdownInline(rawDesc).replace(/^[（(]|[)）]$/g, '').trim() : undefined;
    if (!label || label.length > 80 || options.some(o => o.label === label)) return;
    options.push({ id: 'o' + (options.length + 1), label, description: description || undefined });
  };

  // Strategy A: GFM table first column (e.g. | **1. 冒险岛怀旧私服**<br>*(Cosmic)* | ... |)
  for (let i = 0; i < lines.length - 2; i++) {
    const sep = lines[i + 1].trim();
    if (!lines[i].includes('|') || !/^\|?\s*:?-{2,}:?\s*\|/.test(sep)) continue;
    let r = i + 2;
    while (r < lines.length && lines[r].trim().includes('|')) {
      const cells = lines[r].trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
      const first = (cells[0] ?? '').trim();
      if (first) {
        const [head, ...rest] = first.split(/<br\s*\/?>/i);
        pushOption(head, rest.join(' '));
      }
      r++;
    }
    if (options.length >= 2) break;
    options.length = 0;
  }

  // Strategy B: Numbered/lettered bold option items (e.g. 1. **Option A** — desc)
  if (options.length < 2) {
    for (const line of lines) {
      const m = line.trim().match(/^(?:(?:###?\s*)?(?:\d+[.、)）]|[A-F][.、)）]|选项\s*\d+[:：]?)\s+)\*\*([^*]{2,60})\*\*(?:[:：\-\s—–]+(.*))?$/i);
      if (m) pushOption(m[1], m[2]?.slice(0, 120));
    }
  }

  if (options.length < 2 || options.length > 6) return;
  return {
    prose: text.trim(),
    questions: [{ id: 'q1', question: cleanQuestion, options, allowCustom: true }]
  };
}
const simulated: AgentProfile = {
  id: 'dry-run', name: 'Dry run', adapter: 'codex', model: 'simulated',
  enabled: true, roles, specialties: [], costTier: 'free-local'
};
function contextUsed(result: AttemptResult, prompt: string, instructions: string) {
  const reported = (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0) + (result.usage?.cacheReadTokens ?? 0);
  return reported || Math.max(256, Math.round((prompt.length + instructions.length + result.text.length) / 4));
}
function checkLocalInference(profile: AgentProfile, localOnly: boolean) {
  if (localOnly && !(profile.adapter === 'openai-http' && profile.endpoint && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(profile.endpoint).hostname))) throw new Error('Profile cannot guarantee local inference');
}
export function contextWindowLimit(adapter: AgentProfile['adapter'], model: string): number {
  const m = model.toLowerCase();
  if (adapter === 'antigravity' || adapter === 'gemini' || m.includes('gemini')) return 1_000_000;
  if (adapter === 'codex' || adapter === 'claude' || m.includes('claude') || m.includes('gpt-5') || m.includes('gpt-6') || m.includes('kimi')) return 200_000;
  return 128_000;
}
const simulate: StepExecutor = async i => ({
  ok: true,
  text: i.role === 'verifier' ? JSON.stringify({
    decision: i.gateResults.every(g => g.passed) ? 'PASS' : 'REJECT',
    summary: 'Dry-run review'
  }) : 'Dry-run ' + i.role
});
function defaultGates(root: string): GateCommand[] {
  const pkg = join(root, 'package.json');
  if (existsSync(pkg)) {
    const scripts = JSON.parse(readFileSync(pkg, 'utf8')).scripts ?? {};
    const gates = ['typecheck', 'test'].filter(k => typeof scripts[k] === 'string').map(id => ({
      id,
      command: 'npm',
      args: ['run', id]
    }));
    if (gates.length) return gates;
  }
  return [{
    id: 'patch-check',
    command: 'git',
    args: ['diff', '--check', 'HEAD^', 'HEAD']
  }];
}
export class DrongoOrchestrator {
  readonly csrfToken = randomBytes(32).toString('hex');
  readonly store: Store;
  readonly instructions: InstructionEngine;
  readonly trees: WorktreeManager;
  readonly gate = new GateRunner();
  private bus = new EventEmitter();
  private jobs = new Map<string, {
    controller: AbortController;
    done: Promise<void>;
  }>();
  config: DrongoConfig;
  private quotaCache: QuotaWindow[] = [];
  private cooledPools = new Map<string, number>();
  private quotaUpdated = 0;
  private collecting?: Promise<QuotaWindow[]>;
  private modelCache?: DiscoveredModels;
  private modelsUpdated = 0;
  private collectingModels?: Promise<DiscoveredModels>;
  private constructor(readonly projectRoot: string, public doctor: DoctorReport, readonly options: OrchestratorOptions) {
    this.config = loadConfig(projectRoot, doctor);
    this.store = new Store(projectRoot);
    this.store.recoverIncompleteRuns();
    this.instructions = new InstructionEngine(projectRoot, options.globalDir ?? globalConfigDir());
    this.trees = new WorktreeManager(projectRoot);
  }
  static async open(root = process.cwd(), options: OrchestratorOptions = {}) {
    const o = new DrongoOrchestrator(realpathSync.native(root), options.doctor ?? (await runDoctor(root)), options);
    try {
      await o.refreshQuotas();
      return o;
    } catch (err) {
      await o.close();
      throw err;
    }
  }
  static readQuotas(root = process.cwd(), options?: QuotaProbeOptions) {
    return collectLiveQuotas(readConfig(root)?.profiles, Store.readQuotaUsage(root), options);
  }
  listRuns() {
    return this.store.list('runs').reverse();
  }
  private projectForbiddenPaths(extra: string[] = []) {
    const profiles = this.config.profiles.filter(p => p.enabled);
    const denied = new Set([...forbidden, ...extra]);
    for (const profile of profiles.length ? profiles : [simulated]) {
      for (const role of profile.roles.filter(r => r !== 'verifier')) {
        for (const pattern of this.instructions.compile(profile, role).permissionSummary.forbiddenPaths) denied.add(pattern);
      }
    }
    return [...denied];
  }
  listProjectFiles(query = '', limit = 40): string[] {
    const files: string[] = [];
    const needle = query.toLowerCase();
    const forbiddenPaths = this.projectForbiddenPaths();
    const excluded = /(?:^|\/)(?:\.git|node_modules|\.drongo|dist|release)(?:\/|$)/i;
    const add = (name: string) => {
      if (excluded.test(name) || !name.toLowerCase().includes(needle)) return;
      try {
        const path = projectFilePath(this.projectRoot, name, forbiddenPaths);
        if (path && statSync(path.full).isFile()) files.push(path.name);
      } catch { /* Deleted files and symlinks are not candidates. */ }
    };
    if (limit <= 0) return files;
    let repository = false;
    try { repository = git(this.projectRoot, ['rev-parse', '--is-inside-work-tree']).trim() === 'true'; } catch {
      if (existsSync(join(this.projectRoot, '.git'))) return files;
    }
    if (repository) {
      for (const name of git(this.projectRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z']).split('\0')) {
        if (name) add(name);
        if (files.length >= limit) break;
      }
    } else {
      const walk = (dir: string, depth: number) => {
        let entries;
        try { entries = readdirSync(join(this.projectRoot, dir), { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          const name = dir ? dir + '/' + entry.name : entry.name;
          if (entry.isDirectory() && depth < 4 && !excluded.test(name)) walk(name, depth + 1);
          if (entry.isFile()) add(name);
          if (files.length >= limit) break;
        }
      };
      walk('', 0);
    }
    return files;
  }
  archiveRun(id: string, archived: boolean) {
    if (typeof archived !== 'boolean') throw new Error('Invalid archive flag');
    const run = this.store.transaction(() => {
      const current = this.store.get('runs', id);
      const updated: Run = {
        ...current,
        archived,
        version: current.version + 1,
        updatedAt: now()
      };
      this.store.put('runs', updated);
      return updated;
    });
    this.event(id, 'state.changed', {
      state: run.state,
      archived
    });
    return this.getRun(id);
  }
  getRun(id: string) {
    return this.store.snapshot(id);
  }
  getBootstrap(): BootstrapResponse {
    const runs = this.listRuns();
    const projectId = projectIdForPath(this.projectRoot);
    return {
      projectId,
      projectRoot: this.projectRoot,
      projects: [{
        id: projectId,
        name: this.config.projectName,
        rootPath: this.projectRoot,
        active: true,
        ...countRuns(runs)
      }],
      config: this.config,
      doctor: this.doctor,
      runs,
      activeRun: runs[0] && this.getRun(runs[0].id),
      chatMessages: this.store.list('chat_messages'),
      usageSummary: this.getUsageSummary(),
      quotas: this.getQuotas(),
      instructionsTree: this.listInstructions(),
      csrfToken: this.csrfToken
    };
  }
  async refreshDoctor() {
    return this.doctor = await runDoctor(this.projectRoot);
  }
  saveConfig(c: DrongoConfig) {
    this.config = saveConfig(this.projectRoot, c);
    this.quotaUpdated = 0;
    this.collecting = undefined;
    return this.config;
  }
  private profile(id: string) {
    const p = this.config.profiles.find(p => p.id === id);
    if (!p) throw new Error('Unknown profile');
    return p;
  }
  roster() {
    return {
      defaultCommanderId: this.config.defaultCommanderId ?? null,
      defaultVerifierId: this.config.defaultVerifierId ?? null,
      profiles: this.config.profiles.map(p => ({
        id: p.id, name: p.name, adapter: p.adapter, model: p.model, enabled: p.enabled,
        roles: p.roles, specialties: p.specialties, costTier: p.costTier, poolId: p.poolId,
        verify: Object.fromEntries(p.roles.map(role => [role, p.lastVerify?.[role]?.grade ?? 'unverified']))
      }))
    };
  }
  async delegate(req: { role: RoleKind; specialty?: AgentProfile['specialties'][number]; agent?: string; prompt: string; dryRun?: boolean }) {
    if (!roles.includes(req.role) || typeof req.prompt !== 'string' || !req.prompt.trim()) throw new Error('A valid role and non-empty prompt are required');
    const config = req.agent === undefined ? this.config : { ...this.config, profiles: [this.profile(req.agent)] };
    const { profile, reason } = req.dryRun && !config.profiles.length ? { profile: simulated, reason: 'Dry-run simulation' } : route(config, req.role, req.specialty);
    const manifest = this.instructions.compile(profile, req.role);
    let result: AttemptResult;
    if (req.dryRun) {
      result = { ok: true, text: 'Dry-run ' + req.role };
    } else {
      let work: Workspace | undefined;
      try {
        checkLocalInference(profile, manifest.permissionSummary.localOnly);
        work = this.trees.create(randomUUID());
        result = await adapters[profile.adapter].runAttempt({
          profile, role: req.role, prompt: req.prompt, cwd: work.path, instructions: manifest.effectivePrompt
        });
        if ((result.ok || result.usage) && (profile.adapter === 'gemini' || profile.adapter === 'antigravity')) {
          this.store.recordDelegateUsage({ profileId: profile.id, adapter: profile.adapter, observedAt: now(),
            inputTokens: result.usage?.inputTokens, outputTokens: result.usage?.outputTokens });
          this.quotaUpdated = 0;
        }
        const changes = this.trees.changes(work);
        if (changes.length) {
          for (const f of changes) this.checkWrite(manifest.permissionSummary, f.path);
          const patch = this.trees.diff(work, this.trees.commit(work));
          if (!result.text.includes(patch.trim())) result.text += '\n' + patch;
        }
      } catch (error) {
        result = { ok: false, text: String(error) };
      } finally {
        if (work) this.trees.cleanup(work);
      }
    }
    return {
      profileId: profile.id, adapter: profile.adapter, model: result.usage?.actualModel || profile.model,
      routingReason: req.agent ? 'Explicit profile: ' + reason : reason,
      ok: result.ok, text: result.text, usage: result.usage ?? null,
      contextUsedTokens: contextUsed(result, req.prompt, manifest.effectivePrompt),
      contextLimitTokens: contextWindowLimit(profile.adapter, result.usage?.actualModel || profile.model)
    };
  }
  private checkWrite(permissions: ReturnType<InstructionEngine['compile']>['permissionSummary'], path: string) {
    if (!permissions.canWrite || !permissions.allowedPaths.some(p => matchesGlob(path, p)) || permissions.forbiddenPaths.some(p => matchesGlob(path, p))) throw new Error('Path outside worker permissions: ' + path);
  }
  async verifyAgent(id: string, role: RoleKind, live = false) {
    if (!roles.includes(role) || typeof live !== 'boolean') throw new Error('Invalid verify request');
    const p = this.profile(id);
    const report = await verifyAgentProfile(p, role, {
      cwd: this.projectRoot,
      live
    });
    const config = this.saveConfig({
      ...this.config,
      profiles: this.config.profiles.map(a => a.id === id ? {
        ...a,
        lastVerify: {
          ...a.lastVerify,
          [role]: report
        }
      } : a)
    });
    return {
      report,
      config
    };
  }
  listInstructions() {
    return this.instructions.list(this.config.profiles);
  }
  readInstruction(scope: InstructionScope, key?: string) {
    return this.instructions.read(scope, key);
  }
  writeInstruction(req: SaveInstructionRequest) {
    return this.instructions.write(req);
  }
  previewInstructions(id: string, role: RoleKind) {
    return {
      manifest: this.instructions.compile(this.profile(id), role)
    };
  }
  subscribe(id: string, listener: (e: AgentEvent) => void) {
    this.bus.on(id, listener);
    return () => {
      this.bus.off(id, listener);
    };
  }
  private event(runId: string, kind: AgentEvent['kind'], payload: AgentEvent['payload'], attempt?: Attempt, source: AgentEvent['source'] = 'host_observed', stepId?: string) {
    let epoch = attempt?.leaseEpoch;
    if (epoch === undefined) {
      try { epoch = this.store.get('runs', runId).leaseEpoch; } catch { /* ignore */ }
    }
    const event = this.store.appendEvent({
      v: 1,
      runId,
      kind,
      payload,
      source,
      observedAt: now(),
      attemptId: attempt?.id,
      stepId: stepId ?? attempt?.stepId,
      epoch
    });
    this.bus.emit(runId, event);
  }
  private chat(id: string, role: 'user' | 'commander', content: string) {
    this.store.put('chat_messages', {
      id: randomUUID(),
      runId: id,
      role,
      content,
      createdAt: now(),
      deliverySummary: this.store.context(id).delivery
    });
  }
  // Called inside the transaction that updates the run context.
  private transition(current: Run, state: Run['state'], changes: Partial<Run> = {}) {
    const status: Ticket['status'] = state === 'succeeded' ? 'delivered' : state === 'cancelled' || state === 'failed' ? state : ['awaiting_approval', 'paused'].includes(state) ? 'waiting' : 'active';
    const run = { ...current, ...changes, tokenSavings: this.store.context(current.id).tokenSavings, state, updatedAt: now(), version: current.version + 1 };
    this.store.put('runs', run);
    const ticket = this.store.get('tickets', run.ticketId);
    this.store.put('tickets', { ...ticket, status, intent: run.intent, version: ticket.version + 1, updatedAt: run.updatedAt });
    return run;
  }
  private state(id: string, state: Run['state'], changes: Partial<Run> = {}, opts: {
    from?: Run['state'][]; session?: RunContext; update?: (ctx: RunContext) => void
  } = {}) {
    const run = this.store.transaction(() => {
      const current = this.store.get('runs', id);
      if (current.state === 'cancelled' && state !== 'cancelled') throw new Error('Run cancelled');
      if (opts.from && !opts.from.includes(current.state)) throw new Error('Run changed before the request was applied');
      if (opts.update || opts.session) {
        const ctx = this.store.context(id);
        if (opts.session && opts.session.sessionStartEpoch !== ctx.sessionStartEpoch) throw new Error('Run superseded');
        if (opts.update) {
          opts.update(ctx);
          this.store.setContext(id, ctx);
        }
      }
      return this.transition(current, state, changes);
    });
    this.event(id, 'state.changed', {
      state
    });
    return run;
  }
  private stopped(id: string, epoch: number | undefined) {
    return this.store.get('runs', id).state === 'cancelled' || this.store.context(id).sessionStartEpoch !== epoch;
  }
  private launch(id: string, fn: (signal: AbortSignal) => Promise<void>) {
    const previous = this.jobs.get(id);
    const { sessionStartEpoch, work } = this.store.context(id);
    const controller = new AbortController();
    const stopped = () => this.stopped(id, sessionStartEpoch);
    const monitor = setInterval(() => {
      if (stopped()) controller.abort();
    }, 250);
    const done = Promise.resolve(previous?.done).then(() => {
      if (stopped()) controller.abort();
      controller.signal.throwIfAborted();
      return fn(controller.signal);
    }).catch(error => {
      if (!controller.signal.aborted && !stopped()) {
        this.event(id, 'error', {
          summary: String(error)
        });
        this.state(id, 'failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }).finally(() => {
      clearInterval(monitor);
      if (this.jobs.get(id)?.controller === controller) this.jobs.delete(id);
      const current = this.store.context(id);
      if (current.sessionStartEpoch === sessionStartEpoch && this.store.get('runs', id).state === 'cancelled') this.cleanupCancelled(id);
      if (current.work.id !== work.id && existsSync(work.path)) this.trees.cleanup(work);
    });
    this.jobs.set(id, {
      controller,
      done
    });
  }
  async waitForRun(id: string) {
    await this.jobs.get(id)?.done;
    return this.getRun(id);
  }
  async dispatch(req: CreateRunRequest, onEvent?: (event: AgentEvent) => void) {
    const snapshot = this.createRun(req);
    if (onEvent) for (const e of snapshot.events) onEvent(e);
    const unsubscribe = onEvent && this.subscribe(snapshot.run.id, onEvent);
    try {
      return await this.waitForRun(snapshot.run.id);
    } finally {
      unsubscribe?.();
    }
  }
  createRun(req: CreateRunRequest) {
    if (typeof req.intent !== 'string' || !req.intent.trim() || [req.dryRun, req.autoApprove].some(v => v !== undefined && typeof v !== 'boolean')) throw new Error('Invalid run request');
    const id = randomUUID(),
      ticketId = randomUUID(),
      createdAt = now();
    const settings = runSettings(req, this.config);
    const chat = settings.mode === 'chat';
    // Reserve a workspace path for a later build turn without creating a checkout for chat.
    const work = chat ? { id, path: checkedPath(this.projectRoot, '.drongo/runtime/worktrees', id), baseSha: '', copy: true } : this.trees.create(id);
    const tokenSavings = emptyTokenSavings();
    try {
      const gates = chat ? [] : this.commands(!!req.dryRun, work.path);
      const gateIds = gates.map(g => g.id);
      if (!chat && !gateIds.length) throw new Error('At least one host gate is required');
      const body = {
        goal: req.intent,
        allowedPaths: ['**'],
        forbiddenPaths: [...forbidden],
        criteria: [{
          id: 'AC-1',
          description: req.intent,
          required: true
        }],
        gateIds,
        maxReworkRounds: 2
      };
      this.store.transaction(() => {
        this.store.put('tickets', {
          id: ticketId,
          intent: req.intent,
          desiredTarget: 'drongo/integration',
          activeRunId: id,
          status: 'open',
          version: 1,
          createdAt,
          updatedAt: createdAt
        });
        this.store.put('runs', {
          ...settings, tokenSavings,
          id,
          ticketId,
          title: req.intent.slice(0, 100),
          intent: req.intent,
          baseSha: work.baseSha,
          mandate: {
            ...body,
            hash: hash(JSON.stringify(body))
          },
          state: 'queued',
          reworkRound: 0,
          leaseEpoch: 0,
          version: 1,
          createdAt,
          updatedAt: createdAt
        });
        this.store.setContext(id, {
          ...settings, tokenSavings,
          work,
          gates,
          dryRun: !!req.dryRun,
          sessionStartEpoch: 0,
          ownerPid: process.pid
        });
      });
    } catch (error) {
      if (!chat) this.trees.cleanup(work);
      throw error;
    }
    this.chat(id, 'user', req.intent);
    this.event(id, 'state.changed', {
      state: 'queued'
    });
    this.launch(id, async signal => {
      this.state(id, 'planning');
      await this.plan(id, req.intent, req.autoApprove, signal);
    });
    return this.getRun(id);
  }
  private conversation(id: string, intent: string, ctx: RunContext) {
    const messages = this.store.list('chat_messages', id);
    const current = messages.findLastIndex(m => m.role === 'user' && m.content === intent);
    const recent = messages.slice(Math.max(0, current - 20), Math.max(0, current));
    const baseline = recent.map(m => m.role + ': ' + m.content).join('\n');
    const history = (ctx.tokenProfile ?? this.config.features.tokenProfile) === 'max' && ctx.mode !== 'chat'
      ? { text: baseline, savedChars: 0 }
      : compactConversation(messages, intent);
    ctx.tokenSavings.compactedHistoryChars += history.savedChars;
    ctx.tokenSavings.savedInputTokens += estimateTokens(Math.max(0, baseline.length - history.text.length));
    return [
      history.text && 'Prior conversation:\n' + history.text,
      ctx.clarificationHistory?.length && 'Confirmed clarifications:\n' + ctx.clarificationHistory.map(a => a.question + ' — ' + a.answer).join('\n')
    ].filter(Boolean).join('\n\n');
  }
  private async plan(id: string, intent: string, autoApprove: boolean | undefined, signal: AbortSignal, opts?: { skipClarification?: boolean }) {
    const ctx = this.store.context(id);
    const canClarify = !opts?.skipClarification && (ctx.clarificationHistory?.length ?? 0) < 6;
    const prompt = [
      this.conversation(id, intent, ctx),
      ctx.mode === 'chat' ? 'Answer the following directly in clear Markdown.\n' + intent : canClarify
        ? [
            'You are the Commander planning a task before any worker edits code.',
            'FIRST decide whether the user request has unresolved choices, multiple recommended directions, or missing key preferences that must be confirmed BEFORE dispatching workers:',
            '- If confirmation is needed: you may optionally include a concise Markdown overview/comparison first, and you MUST end your reply with a fenced ```drongo-clarification JSON block (do NOT write an execution plan yet):',
            '```drongo-clarification\n{"status":"needs_clarification","summary":"One-line summary","questions":[{"id":"q1","header":"Topic","question":"Clear question for the user?","options":[{"id":"o1","label":"Short option","description":"Brief rationale","recommended":true}],"allowCustom":true}]}\n```',
            '- If the request is already concrete and actionable: output a concise Markdown implementation plan directly (no clarification block).',
            'User request:\n' + intent,
          ].join('\n\n')
        : 'Write a concise Markdown implementation plan for:\n' + intent,
      (ctx.mode ?? 'auto') === 'auto' && 'For a question, explanation, brainstorm or review needing no edits, return only a fenced drongo-direct block containing the Markdown answer. For implementation tasks, plan or clarify.',
    ].filter(Boolean).join('\n\n');
    const commander = (cwd: string) => this.attempt(id, ctx, 'commander', cwd, prompt, [], signal);
    let plan;
    if (ctx.mode === 'chat') {
      const cwd = mkdtempSync(join(tmpdir(), 'drongo-chat-'));
      try {
        plan = await commander(cwd);
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    } else {
      plan = await this.trees.inspect(ctx.work, ctx.work.baseSha, commander);
    }
    signal.throwIfAborted();
    if (!plan.result.ok) throw new Error(plan.result.text);
    if (ctx.mode === 'chat' && !plan.result.text.trim()) throw new Error('Commander returned an empty answer');
    const answer = ctx.mode === 'chat' ? directAnswer(plan.result.text) ?? plan.result.text : ctx.mode !== 'build' && directAnswer(plan.result.text);
    if (answer) {
      this.store.transaction(() => {
        if (this.stopped(id, ctx.sessionStartEpoch)) throw new Error('Run cancelled');
        if (ctx.mode !== 'chat' && !ctx.publishedSha) this.trees.cleanup(ctx.work);
        ctx.tokenSavings.skippedWorkerCalls++;
        ctx.tokenSavings.skippedVerifierCalls++;
        // Lower bound: both skipped roles would receive their instructions and goal.
        ctx.tokenSavings.savedInputTokens += estimateTokens(workerInstruction.length + reviewInstruction.length + 2 * intent.length);
        ctx.ownerPid = undefined;
        this.store.setContext(id, ctx);
        this.chat(id, 'commander', answer);
        this.transition(this.store.get('runs', id), 'succeeded');
      });
      this.event(id, 'state.changed', { state: 'succeeded' });
      return;
    }
    const clarification = canClarify ? (parseClarification(plan.result.text) ?? inferClarificationFromProse(plan.result.text)) : undefined;
    if (clarification) {
      const pending = {
        id: randomUUID(),
        runId: id,
        summary: clarification.summary,
        questions: clarification.questions,
        createdAt: now(),
      };
      this.store.transaction(() => {
        const current = this.store.get('runs', id);
        const context = this.store.context(id);
        if (current.state !== 'planning' || context.sessionStartEpoch !== ctx.sessionStartEpoch) throw new Error('Run superseded');
        context.pendingClarification = pending;
        context.pendingAutoApprove = autoApprove;
        context.ownerPid = undefined;
        this.store.setContext(id, context);
        if (clarification.prose) this.chat(id, 'commander', clarification.prose);
        this.transition(current, 'paused');
      });
      this.event(id, 'state.changed', { state: 'paused' });
      this.event(id, 'decision.requested', { clarificationId: pending.id, count: pending.questions.length, summary: pending.summary }, plan.attempt);
      return;
    }
    ctx.plan = plan.result.text;
    const approved = autoApprove ?? this.config.features.autoApprovePlan;
    this.store.transaction(() => {
      if (this.stopped(id, ctx.sessionStartEpoch)) throw new Error('Run cancelled');
      if (!approved) ctx.ownerPid = undefined;
      this.store.setContext(id, ctx);
      this.chat(id, 'commander', plan.result.text);
      if (!approved) this.transition(this.store.get('runs', id), 'awaiting_approval');
    });
    if (approved) await this.execute(id, ctx, signal);
    else this.event(id, 'state.changed', { state: 'awaiting_approval' });
  }
  answerClarification(id: string, req: ClarifyRunRequest): RunDetailSnapshot {
    let autoApprove = req.autoApprove;
    if ([req.skip, autoApprove].some(v => v !== undefined && typeof v !== 'boolean')) throw new Error('Invalid clarification flag');
    const run = this.store.transaction(() => {
      const current = this.store.get('runs', id);
      const ctx = this.store.context(id);
      const pending = ctx.pendingClarification;
      if (current.state !== 'paused' || !pending || pending.id !== req.clarificationId) throw new Error('Clarification is no longer pending');
      if (!req.skip && !Array.isArray(req.answers)) throw new Error('Expected clarification answers');
      const confirmed = (req.skip ? [] : req.answers).map(a => {
        const question = pending.questions.find(q => q.id === a?.questionId);
        if (!question) throw new Error('Invalid clarification question');
        const option = question.options.find(o => o.id === a.optionId);
        if (a.optionId !== undefined && !option) throw new Error('Invalid clarification option');
        const custom = typeof a.customText === 'string' && a.customText.trim();
        if (custom && !question.allowCustom) throw new Error('Custom answer is disabled');
        const answer = [option?.label, custom].filter(Boolean).join(' — ');
        if (!answer) throw new Error('Missing clarification answer');
        return { question: question.question, answer };
      });
      if (!req.skip && (confirmed.length !== pending.questions.length || new Set(req.answers.map(a => a.questionId)).size !== confirmed.length)) throw new Error('Answer each clarification question once');
      ctx.clarificationHistory = [...(ctx.clarificationHistory ?? []), ...confirmed];
      autoApprove ??= ctx.pendingAutoApprove;
      ctx.pendingClarification = undefined;
      ctx.pendingAutoApprove = undefined;
      ctx.ownerPid = process.pid;
      this.store.setContext(id, ctx);
      this.chat(id, 'user', req.skip ? 'Skipped clarification.' : confirmed.map(a => a.question + ' — ' + a.answer).join('\n'));
      const resumed = this.transition(current, 'planning');
      this.remember(ctx, confirmed.map(a => a.question + ' — ' + a.answer));
      return resumed;
    });
    this.event(id, 'decision.resolved', { clarificationId: req.clarificationId, skipped: !!req.skip });
    this.event(id, 'state.changed', { state: 'planning' });
    this.launch(id, signal => this.plan(id, run.intent, autoApprove, signal, { skipClarification: true }));
    return this.getRun(id);
  }
  private advanceSession(run: Run, ctx: RunContext) {
    // Stamp legacy steps before advancing their first explicit round boundary.
    for (const step of this.store.list('steps', run.id)) {
      if (step.sessionStartEpoch === undefined) this.store.put('steps', { ...step, sessionStartEpoch: ctx.sessionStartEpoch ?? 0 });
    }
    ctx.sessionStartEpoch = run.leaseEpoch + 1;
    delete ctx.repoBrief;
    return ctx.sessionStartEpoch;
  }
  private updateGoal(run: Run, prompt: string) {
    const { hash: oldHash, ...body } = run.mandate;
    body.goal = prompt;
    body.criteria = body.criteria.map(c => c.id === 'AC-1' ? { ...c, description: prompt } : c);
    run.mandate = { ...body, hash: hash(JSON.stringify(body)) };
    run.intent = prompt;
  }
  continueRun(id: string, req: ContinueRunRequest): RunDetailSnapshot {
    if (typeof req.message !== 'string' || !req.message.trim()) throw new Error('A non-empty message is required');
    if (req.autoApprove !== undefined && typeof req.autoApprove !== 'boolean') throw new Error('Invalid autoApprove flag');
    const message = req.message.trim();
    let fresh: Workspace | undefined;
    try {
      this.store.transaction(() => {
        const run = this.store.get('runs', id);
        if (inFlight.includes(run.state)) throw new Error('Run is already active');
        const ctx = this.store.context(id);
        const epoch = this.advanceSession(run, ctx);
        const settings = runSettings(req, this.config, run);
        Object.assign(ctx, settings);
        Object.assign(run, settings);
        ctx.publishedSha ??= ctx.delivery?.candidateSha;
        if (settings.mode !== 'chat' && (run.pendingCancellation || !existsSync(ctx.work.path))) {
          // A cancelled executor may still be writing to its checkout.
          fresh = this.trees.create(id + '-turn-' + epoch);
          if (ctx.publishedSha && fresh.copy) {
            const source = existsSync(ctx.work.path) && !ctx.work.unborn ? ctx.work.path : this.projectRoot;
            git(fresh.path, ['fetch', '--no-tags', source, 'refs/heads/drongo/*:refs/heads/drongo/*']);
          }
          ctx.work = fresh;
        }
        if (settings.mode !== 'chat') {
          ctx.work = this.trees.rewind(ctx.work, ctx.publishedSha);
          ctx.work.baseSha = ctx.publishedSha ?? ctx.work.baseSha;
          if (!ctx.gates?.length) {
            ctx.gates = this.commands(ctx.dryRun, ctx.work.path);
            if (!ctx.gates.length) throw new Error('At least one host gate is required');
          }
        }
        run.mandate.gateIds = settings.mode === 'chat' ? [] : ctx.gates!.map(g => g.id);
        ctx.plan = undefined;
        ctx.pendingClarification = undefined;
        ctx.pendingAutoApprove = undefined;
        ctx.userFeedback = undefined;
        ctx.verifierFeedback = undefined;
        ctx.feedbackRound = undefined;
        ctx.delivery = undefined;
        ctx.ownerPid = process.pid;
        this.store.setContext(id, ctx);
        this.updateGoal(run, message);
        const { updatedAt } = this.transition(run, 'planning', { baseSha: ctx.work.baseSha, leaseEpoch: epoch,
          reworkRound: 0, error: undefined, pendingCancellation: undefined });
        this.store.put('chat_messages', { id: randomUUID(), runId: id, role: 'user', content: message, createdAt: updatedAt });
      });
    } catch (error) {
      if (fresh) this.trees.cleanup(fresh);
      throw error;
    }
    this.event(id, 'state.changed', { state: 'planning' });
    this.launch(id, signal => this.plan(id, message, req.autoApprove, signal));
    return this.getRun(id);
  }
  async editLastPrompt(id: string, prompt: string, autoApprove?: boolean): Promise<RunDetailSnapshot> {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A non-empty prompt is required');
    if (autoApprove !== undefined && typeof autoApprove !== 'boolean') throw new Error('Invalid autoApprove flag');
    prompt = prompt.trim();
    const current = this.store.get('runs', id);
    const job = this.jobs.get(id);
    if (inFlight.includes(current.state)) {
      this.state(id, 'cancelled', { pendingCancellation: 'edit-prompt' }, { from: inFlight });
    }
    if (job) {
      job.controller.abort();
      await job.done;
    } else {
      // A CLI process can own this worktree. Its finalizer acknowledges the stop.
      const deadline = Date.now() + 5000;
      while (this.store.get('runs', id).pendingCancellation) {
        const owner = this.store.context(id).ownerPid;
        if (owner) {
          try { process.kill(owner, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') break;
            throw error;
          }
        }
        if (Date.now() >= deadline) throw new Error('The previous run is still stopping');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    const ctx = this.store.transaction(() => {
      const run = this.store.get('runs', id);
      const context = this.store.context(id);
      if (inFlight.includes(run.state) || (context.sessionStartEpoch ?? 0) > current.leaseEpoch) throw new Error('Another request already restarted this run');
      const users = this.store.list('chat_messages', id).filter(m => m.role === 'user');
      const last = users.findLast(m => m.content === (context.userFeedback ?? run.intent)) ?? users.at(-1);
      const revision = context.delivery && (last?.deliverySummary ?? (context.userFeedback ? context.delivery : undefined));
      const ticket = this.store.get('tickets', run.ticketId);
      const updatedAt = now();
      context.publishedSha ??= context.delivery?.candidateSha;
      if (context.mode !== 'chat') context.work = this.trees.rewind(context.work, revision?.candidateSha ?? (context.publishedSha ? run.baseSha : undefined));
      const epoch = this.advanceSession(run, context);
      context.pendingClarification = undefined;
      context.pendingAutoApprove = undefined;
      context.ownerPid = process.pid;
      context.userFeedback = revision ? prompt : undefined;
      context.verifierFeedback = undefined;
      context.delivery = revision && { ...revision, deliveredAction: 'rework-requested' };
      run.reworkRound = revision ? context.feedbackRound ?? run.reworkRound : 0;
      if (!revision) {
        context.plan = undefined;
        ticket.intent = prompt;
        this.updateGoal(run, prompt);
        run.title = prompt.slice(0, 60);
      }
      this.store.setContext(id, context);
      this.store.put('runs', {
        ...run, baseSha: context.work.baseSha, state: revision ? 'executing' : 'planning',
        error: undefined, pendingCancellation: undefined, leaseEpoch: epoch,
        version: run.version + 1, updatedAt
      });
      this.store.put('tickets', { ...ticket, status: 'active', version: ticket.version + 1, updatedAt });
      this.store.truncateChat(id, last?.id);
      this.store.put('chat_messages', {
        id: last?.id ?? randomUUID(), runId: id, role: 'user', createdAt: last?.createdAt ?? updatedAt,
        content: prompt, deliverySummary: revision
      });
      return context;
    });
    const state = ctx.delivery ? 'executing' : 'planning';
    this.event(id, 'state.changed', { state });
    this.launch(id, signal => ctx.delivery ? this.execute(id, ctx, signal) : this.plan(id, prompt, autoApprove, signal));
    return this.getRun(id);
  }
  approveRun(id: string) {
    const run = this.store.get('runs', id);
    if (!['awaiting_approval', 'paused'].includes(run.state)) throw new Error('Run is not awaiting approval');
    this.state(id, run.mode === 'chat' ? 'planning' : 'executing', {}, { from: ['awaiting_approval', 'paused'], update: context => {
      if (context.pendingClarification) throw new Error('Clarification is pending');
      context.ownerPid = process.pid;
    } });
    const ctx = this.store.context(id);
    this.launch(id, signal => ctx.mode === 'chat' ? this.plan(id, run.intent, false, signal) : this.execute(id, ctx, signal));
    return this.getRun(id);
  }
  cancelRun(id: string) {
    const previous = this.store.transaction(() => {
      const run = this.store.get('runs', id);
      if (!isActiveRun(run.state)) return;
      const ctx = this.store.context(id);
      this.store.setContext(id, { ...ctx, pendingClarification: undefined, pendingAutoApprove: undefined });
      this.transition(run, 'cancelled', { pendingCancellation: 'cancel' });
      return run.state;
    });
    if (previous) {
      this.jobs.get(id)?.controller.abort();
      if (!this.jobs.has(id) && ['paused', 'awaiting_approval'].includes(previous)) this.cleanupCancelled(id);
      this.event(id, 'state.changed', { state: 'cancelled' });
    }
    return this.getRun(id);
  }
  private cleanupCancelled(id: string) {
    this.store.transaction(() => {
      const run = this.store.get('runs', id);
      if (run.state !== 'cancelled') return;
      const ctx = this.store.context(id);
      if (run.pendingCancellation !== 'edit-prompt' && !ctx.delivery && !ctx.publishedSha && existsSync(ctx.work.path)) this.trees.cleanup(ctx.work);
      this.store.setContext(id, { ...ctx, ownerPid: undefined });
      this.store.put('runs', { ...run, pendingCancellation: undefined });
    });
  }
  private commands(dry: boolean, cwd: string) {
    return this.options.gates ?? (dry ? [{
      id: 'dry-run',
      command: process.execPath,
      args: ['-e', 'process.exit(0)']
    }] : defaultGates(cwd));
  }
  private remember(ctx: RunContext, entries: string[]) {
    try {
      if (!ctx.dryRun || existsSync(join(this.projectRoot, '.drongo'))) recordProjectMemory(this.projectRoot, entries);
    } catch { /* Optional project memory must not block a delivery or clarification. */ }
  }
  private activeCooledPools() {
    for (const [pool, until] of this.cooledPools) {
      if (until <= Date.now()) this.cooledPools.delete(pool);
    }
    return new Set(this.cooledPools.keys());
  }
  private async attempt(id: string, ctx: RunContext, role: RoleKind, cwd: string, prompt: string, gates: GateCommandResult[], signal: AbortSignal, worker?: AgentProfile) {
    signal.throwIfAborted();
    const run = this.store.get('runs', id);
    const specialty = role === 'commander' ? 'architecture' : role === 'verifier' ? 'tests' : /frontend|界面|页面/i.test(run.intent) ? 'frontend' : /docs|文档/i.test(run.intent) ? 'docs' : 'backend';
    const complexity = classifyTaskComplexity(run.intent, ctx.contextFiles);
    const tokenProfile = ctx.tokenProfile ?? this.config.features.tokenProfile ?? 'balanced';
    const kind = role === 'commander' ? 'plan' : role === 'verifier' ? 'verify' : 'work';
    const steps = this.store.list('steps', id).filter(s => isCurrentStep(s, ctx));
    const prev = steps.filter(s => s.kind === kind);
    const commanderId = steps.findLast(s => s.kind === 'plan')?.assignedProfileId;
    const tried = new Set<string>();
    const select = () => route(this.config, role, specialty, worker, {
      quotas: this.getQuotas(), complexity, tokenProfile, excludeProfileIds: tried, cooledPools: this.activeCooledPools(),
      preferDifferentFrom: worker ?? (role === 'worker' ? this.config.profiles.find(p => p.id === commanderId) : undefined),
      forceCrossModel: tokenProfile === 'ultra'
    });
    let selection = ctx.dryRun && !this.config.profiles.length ? {
      profile: simulated,
      reason: 'Dry-run simulation'
    } : select();
    const step: Step = {
      id: randomUUID(), runId: id, logicalKey: kind, sessionStartEpoch: ctx.sessionStartEpoch ?? 0,
      title: role, description: prompt.slice(0, 2000), revision: prev.length + 1, kind,
      deps: steps.length ? [steps.at(-1)!.id] : [], role, specialty, state: 'running', startedAt: now()
    };
    const effort = tokenProfile === 'ultra' && role === 'worker' ? workerEffort(run.reworkRound, complexity) : undefined;
    if (effort && effort !== workerEffort(0, complexity)) {
      step.escalatedEffort = effort;
      ctx.tokenSavings.effortEscalations = (ctx.tokenSavings.effortEscalations ?? 0) + 1;
    }
    for (;;) {
      const { profile, reason } = selection;
      Object.assign(step, {
        assignedProfileId: profile.id, assignedProfileName: profile.name, assignedAdapter: profile.adapter,
        assignedModel: profile.model, routingReason: reason
      });
      const completed = await this.runAttempt(ctx, step, effort ? { ...profile, reasoningEffort: effort } : profile,
        cwd, prompt, gates, signal, prev, tried.size);
      if (completed.result.ok || !isQuotaExhaustedError(completed.result.text) ||
          (ctx.dryRun && (!this.options.executor || !this.config.profiles.length))) return completed;
      signal.throwIfAborted();
      if (this.stopped(id, ctx.sessionStartEpoch)) throw new Error('Run cancelled');
      this.cooledPools.set(profilePool(profile), Date.now() + 300_000);
      tried.add(profile.id);
      if (tried.size >= 3) return completed;
      try { selection = select(); } catch { return completed; }
      step.failoverFrom = profile.name;
      ctx.tokenSavings.quotaFailovers = (ctx.tokenSavings.quotaFailovers ?? 0) + 1;
    }
  }
  private async runAttempt(ctx: RunContext, step: Step, profile: AgentProfile, cwd: string, prompt: string,
    gates: GateCommandResult[], signal: AbortSignal, prev: Step[], relay: number) {
    const { runId: id, kind, role } = step;
    const run = this.store.get('runs', id);
    const tokenProfile = ctx.tokenProfile ?? this.config.features.tokenProfile ?? 'balanced';
    if (role !== 'commander' && tokenProfile !== 'max' && tokenProfile !== 'ultra' && ['high', 'xhigh', 'max'].includes(profile.reasoningEffort ?? '')) {
      const complexity = classifyTaskComplexity(run.intent, ctx.contextFiles);
      if (complexity === 'trivial') profile = { ...profile, reasoningEffort: 'low' };
      else if (complexity === 'standard' && tokenProfile === 'eco') profile = { ...profile, reasoningEffort: 'medium' };
    }
    const manifest = this.instructions.compile(profile, role, run.mandate);
    const workerSteps = new Set(prev.map(s => s.id));
    const previous = !relay && role === 'worker' && ['codex', 'claude', 'gemini', 'opencode'].includes(profile.adapter)
      ? this.store.list('attempts', id).findLast(a => workerSteps.has(a.stepId))
      : undefined;
    const sessionRef = previous?.profileId === profile.id && previous.model === profile.model &&
      previous.adapter === profile.adapter && previous.workspacePath && existsSync(previous.workspacePath) &&
      realpathSync.native(previous.workspacePath) === realpathSync.native(cwd) ? previous.sessionRef : undefined;
    if (sessionRef && tokenProfile !== 'max' && (ctx.userFeedback || ctx.verifierFeedback)) {
      const feedback = ctx.verifierFeedback;
      const delta = ['Revise the candidate in this workspace.', ctx.userFeedback && 'User rework requirement: ' + ctx.userFeedback,
        feedback && 'Verifier retry feedback: ' + (feedback.length > 2000 ? feedback.slice(0, 500) + '\n…\n' + feedback.slice(-1500) : feedback)].filter(Boolean).join('\n\n');
      ctx.tokenSavings.deltaResumes++;
      ctx.tokenSavings.savedInputTokens += estimateTokens(Math.max(0, prompt.length - delta.length));
      prompt = delta;
    } else if (role !== 'verifier') {
      const { forbiddenPaths } = manifest.permissionSummary;
      if (ctx.contextFiles?.length) {
        const pins = buildPinnedContext(this.projectRoot, ctx.contextFiles, forbiddenPaths);
        if (pins) prompt += '\n\n' + pins;
      }
      if (!prev.length && (!ctx.dryRun || tokenProfile === 'balanced' || tokenProfile === 'ultra')) {
        if (!ctx.repoBrief) {
          const sharedRestrictions = this.projectForbiddenPaths(forbiddenPaths);
          const brief = buildRepoBrief(this.projectRoot, run.intent, sharedRestrictions);
          ctx.repoBrief = { text: brief.text, forbiddenPaths: sharedRestrictions };
          if (brief.text) {
            ctx.tokenSavings.repoMapBriefs = (ctx.tokenSavings.repoMapBriefs ?? 0) + 1;
            ctx.tokenSavings.savedInputTokens += brief.savedTokenEstimate;
          }
        }
        // Instructions can be tightened while a run waits for approval.
        if (ctx.repoBrief.text && forbiddenPaths.every(p => ctx.repoBrief!.forbiddenPaths.includes(p))) prompt += '\n\n' + ctx.repoBrief.text;
        const memory = readProjectMemory(this.projectRoot);
        if (memory) prompt += '\n\nProject memory:\n' + memory;
      }
    }
    step.description = prompt.slice(0, 2000);
    const attempt: Attempt = {
      id: randomUUID(),
      runId: id,
      stepId: step.id,
      ordinal: step.revision + relay,
      profileId: profile.id,
      adapter: profile.adapter,
      model: profile.model,
      leaseEpoch: run.leaseEpoch + 1,
      outcome: 'running',
      startedAt: now(),
      workspacePath: cwd
    };
    this.store.transaction(() => {
      if (this.stopped(id, ctx.sessionStartEpoch)) throw new Error('Run cancelled');
      this.store.setContext(id, ctx);
      this.store.put('runs', {
        ...run,
        tokenSavings: ctx.tokenSavings,
        leaseEpoch: attempt.leaseEpoch,
        version: run.version + 1,
        updatedAt: now()
      });
      this.store.put('steps', step);
      this.store.put('attempts', attempt);
    });
    this.event(id, 'step.started', {
      role,
      kind,
      profileId: profile.id,
      profileName: profile.name,
      ...(step.failoverFrom && { failoverFrom: step.failoverFrom, profile: profile.name }),
      adapter: profile.adapter,
      model: profile.model,
      revision: step.revision
    }, attempt, 'host_observed');
    let result: AttemptResult;
    try {
      signal.throwIfAborted();
      const exec = this.options.executor ?? (ctx.dryRun ? simulate : (i: StepInput) => adapters[i.profile.adapter].runAttempt(i));
      if (!ctx.dryRun) checkLocalInference(profile, manifest.permissionSummary.localOnly);
      // Codex requires a repository even for read-only questions. No checkout or commit is needed.
      if (ctx.mode === 'chat' && !ctx.dryRun && profile.adapter === 'codex') git(cwd, ['init', '-q']);
      if (!ctx.dryRun && ctx.mode !== 'chat' && !ctx.contextFiles?.length && profile.adapter === 'openai-http' &&
          (role !== 'verifier' || tokenProfile === 'max')) {
        const files = git(cwd, ['ls-files', '-z']).split('\0').filter(Boolean);
        let sample = '';
        for (const file of files) {
          if (manifest.permissionSummary.forbiddenPaths.some(p => matchesGlob(file, p))) continue;
          const path = checkedPath(cwd, file),
            stat = statSync(path, {
              throwIfNoEntry: false
            });
          if (!stat?.isFile() || stat.size > 32000 || sample.length + stat.size > 96000) continue;
          const content = readFileSync(path, 'utf8');
          if (!content.includes('\0')) sample += '\n--- ' + file + ' ---\n' + content;
        }
        prompt += '\nRepository excerpts:\n' + sample;
      }
      result = await exec({
        profile,
        role,
        run,
        cwd,
        prompt,
        instructions: manifest.effectivePrompt,
        signal,
        gateResults: gates,
        sessionRef,
        onEvent: e => {
          if (!signal.aborted) this.event(id, e.kind, {
            summary: e.text,
            detail: e.detail
          }, attempt, 'agent_reported');
        }
      });
    } catch (error) {
      result = {
        ok: false,
        text: String(error)
      };
    }
    const finishedAt = now();
    const ctxLimit = contextWindowLimit(profile.adapter, result.usage?.actualModel || profile.model);
    const ctxUsed = contextUsed(result, prompt, manifest.effectivePrompt);
    const cancelled = signal.aborted || this.stopped(id, ctx.sessionStartEpoch);
    attempt.outcome = cancelled ? 'cancelled' : result.ok ? 'succeeded' : 'failed';
    attempt.sessionRef = result.sessionRef;
    attempt.finishedAt = finishedAt;
    attempt.summary = result.text.slice(-4000);
    attempt.contextUsedTokens = ctxUsed;
    attempt.contextLimitTokens = ctxLimit;
    this.store.transaction(() => {
      this.store.put('attempts', attempt);
      this.store.put('steps', {
        ...step,
        contextUsedTokens: ctxUsed,
        contextLimitTokens: ctxLimit,
        state: attempt.outcome === 'cancelled' ? 'cancelled' : result.ok ? 'succeeded' : 'failed',
        finishedAt
      });
      const usage = result.usage ?? (!ctx.dryRun && result.ok && ['gemini', 'antigravity'].includes(profile.adapter) ? { confidence: 'unknown' as const, actualModel: profile.model } : undefined);
      if (usage) this.store.put('usage_records', {
        ...usage,
        id: randomUUID(),
        runId: id,
        stepId: step.id,
        attemptId: attempt.id,
        profileId: profile.id,
        profileName: profile.name,
        role,
        adapter: profile.adapter,
        actualModel: usage.actualModel || profile.model,
        observedAt: finishedAt
      });
    });
    if (attempt.outcome !== 'cancelled') {
      this.event(id, result.ok ? 'step.finished' : 'error', {
        role,
        kind,
        outcome: attempt.outcome,
        adapter: profile.adapter,
        model: profile.model,
        summary: result.text.slice(0, 600)
      }, attempt, 'host_observed');
    }
    signal.throwIfAborted();
    if (cancelled) throw new Error('Run cancelled');
    return {
      profile,
      attempt,
      result,
      manifest
    };
  }
  private async execute(id: string, ctx: RunContext, signal: AbortSignal) {
    const {
      work
    } = ctx;
    const commands = ctx.gates ?? this.commands(ctx.dryRun, work.path);
    for (;;) {
      const run = this.state(id, 'executing', {}, { session: ctx });
      const task = [run.intent, this.conversation(id, run.intent, ctx), ctx.plan, ctx.userFeedback && 'User rework requirement: ' + ctx.userFeedback,
        ctx.verifierFeedback && 'Verifier retry feedback: ' + ctx.verifierFeedback,
        workerInstruction].filter(Boolean).join('\n\n');
      const worker = await this.attempt(id, ctx, 'worker', work.path, task, [], signal);
      const patch = unquote(worker.result.text);
      if (worker.result.ok && /^(diff --git |--- )/.test(patch)) {
        try {
          git(work.path, ['apply', '--whitespace=nowarn', '-'], patch + '\n');
        } catch (error) {
          // A CLI may both edit its checkout and include the applied diff in its reply.
          try {
            git(work.path, ['apply', '--reverse', '--check', '-'], patch + '\n');
          } catch {
            worker.result = {
              ...worker.result,
              ok: false,
              text: String(error)
            };
            this.store.put('attempts', {
              ...worker.attempt,
              outcome: 'failed',
              errorMessage: String(error)
            });
            this.store.put('steps', {
              ...this.store.get('steps', worker.attempt.stepId),
              state: 'failed'
            });
          }
        }
      }
      const permissions = worker.manifest.permissionSummary;
      for (const f of this.trees.changes(work)) {
        this.checkWrite(permissions, f.path);
      }
      const sha = this.trees.commit(work);
      this.state(id, 'verifying', {}, { session: ctx });
      signal.throwIfAborted();
      const prevGates = this.store.list('steps', id).filter(s => isCurrentStep(s, ctx) && s.kind === 'gate');
      const gateStep: Step = {
        id: randomUUID(),
        runId: id,
        logicalKey: 'gate',
        sessionStartEpoch: ctx.sessionStartEpoch ?? 0,
        kind: 'gate',
        role: 'verifier',
        state: 'running',
        title: 'Host acceptance gates',
        description: commands.map(g => g.id).join(', '),
        revision: prevGates.length + 1,
        deps: [worker.attempt.stepId],
        startedAt: now()
      };
      this.store.put('steps', gateStep);
      this.event(id, 'step.started', {
        kind: 'gate',
        role: 'verifier',
        title: gateStep.title,
      }, undefined, 'host_observed', gateStep.id);
      let gateResults: GateCommandResult[];
      try {
        gateResults = await this.trees.inspect(work, sha, cwd => this.gate.run(cwd, commands, signal));
        gateStep.state = gateResults.every(g => g.passed) ? 'succeeded' : 'failed';
        for (const result of gateResults) {
          this.event(id, 'gate.finished', {
            ...result,
            candidateSha: sha
          }, undefined, 'host_observed', gateStep.id);
        }
      } catch (error) {
        gateStep.state = signal.aborted ? 'cancelled' : 'failed';
        throw error;
      } finally {
        this.store.put('steps', {
          ...gateStep,
          finishedAt: now()
        });
        this.event(id, 'step.finished', {
          kind: 'gate',
          state: gateStep.state,
        }, undefined, 'host_observed', gateStep.id);
      }
      const tokenProfile = ctx.tokenProfile ?? this.config.features.tokenProfile ?? 'balanced';
      const allGatesPassed = gateResults.every(g => g.passed);
      const fastFail = (!worker.result.ok || !allGatesPassed) && (tokenProfile === 'eco' || tokenProfile === 'ultra' ||
        (tokenProfile === 'balanced' && this.config.features.fastFailOnGate === true));
      const diff = fastFail ? '' : this.trees.diff(work, sha);
      const evidence = {
        goal: run.intent,
        reworkRequirement: ctx.userFeedback,
        workerOk: worker.result.ok,
        gateResults,
        diff: diff.slice(0, 80000)
      };
      const instruction = tokenProfile === 'ultra'
        ? 'Act as an adversarial senior reviewer checking for edge cases, regressions, missing tests, and security flaws. ' + reviewInstruction
        : reviewInstruction;
      const fullPrompt = instruction + '\n' + JSON.stringify(evidence);
      let review;
      if (fastFail) {
        ctx.tokenSavings.skippedVerifierCalls++;
        ctx.tokenSavings.savedInputTokens += estimateTokens(fullPrompt.length);
      } else {
        let prompt = fullPrompt;
        if (tokenProfile !== 'max') {
          const distilled = distillDiff(diff);
          prompt = instruction + '\n' + JSON.stringify({ ...evidence, gateResults: compressGateResults(gateResults).summary, diff: distilled.diff });
          ctx.tokenSavings.distilledDiffChars += distilled.savedChars;
          ctx.tokenSavings.savedInputTokens += estimateTokens(Math.max(0, fullPrompt.length - prompt.length));
        }
        review = await this.trees.inspect(work, sha, cwd => this.attempt(id, ctx, 'verifier', cwd, prompt, gateResults, signal, worker.profile));
        if (tokenProfile === 'ultra' && differentModel(worker.profile, review.profile)) {
          ctx.tokenSavings.crossModelReviews = (ctx.tokenSavings.crossModelReviews ?? 0) + 1;
        }
      }
      let opinion: {
        decision?: unknown;
        summary?: unknown;
      } = {};
      try {
        if (review) opinion = JSON.parse(unquote(review.result.text)) ?? {};
      } catch {/* Invalid evidence fails closed. */}
      const pass = worker.result.ok && allGatesPassed && review?.result.ok && opinion.decision === 'PASS';
      const failed = gateResults.filter(g => !g.passed);
      const feedback = tokenProfile === 'max' ? failed : compressGateResults(failed).summary;
      const reasons = [!worker.result.ok && worker.result.text, ...feedback.map(g => g.command + '\n' + g.outputSnippet),
        typeof opinion.summary === 'string' ? opinion.summary : review?.result.text ?? 'Host rejected the candidate'].filter(Boolean).join('\n');
      const verdict: Verdict = {
        id: randomUUID(),
        runId: id,
        stepId: review?.attempt.stepId ?? gateStep.id,
        attemptId: review?.attempt.id ?? worker.attempt.id,
        reviewerProfileId: review?.profile.id ?? 'host-gate-fast-fail',
        candidateSha: sha,
        baseSha: work.baseSha,
        mandateHash: run.mandate.hash,
        decision: pass ? 'PASS' : 'REJECT',
        summary: reasons,
        findings: pass ? [] : [{
          criterionId: 'AC-1',
          severity: 'blocker',
          message: reasons
        }],
        gateResults,
        createdAt: now()
      };
      this.store.transaction(() => {
        if (this.stopped(id, ctx.sessionStartEpoch)) throw new Error('Run cancelled');
        if (fastFail || tokenProfile === 'ultra') {
          this.store.setContext(id, ctx);
          this.store.put('runs', { ...this.store.get('runs', id), tokenSavings: ctx.tokenSavings });
        }
        this.store.put('verdicts', verdict);
      });
      this.event(id, 'verdict.recorded', {
        decision: verdict.decision,
        candidateSha: sha,
        summary: reasons,
        gateBundleHash: hash(JSON.stringify(gateResults))
      }, review?.attempt, 'host_observed', verdict.stepId);
      if (pass) {
        this.state(id, 'integrating', {}, { session: ctx });
        signal.throwIfAborted();
        const filesChanged = this.trees.changes(work, sha);
        const resultBranch = this.store.transaction(() => {
          const current = this.store.get('runs', id);
          if (current.state !== 'integrating' || this.stopped(id, ctx.sessionStartEpoch)) throw new Error('Run cancelled');
          const branch = this.trees.publish(work, sha, ctx.publishedSha ?? ctx.delivery?.candidateSha, id);
          ctx.publishedSha = sha;
          ctx.delivery = { runId: id, resultBranch: branch, baseSha: work.baseSha, candidateSha: sha,
            filesChanged, gatePassed: true, verdict, diffPreview: diff.slice(0, 100000) };
          this.store.setContext(id, ctx);
          this.chat(id, 'commander', reasons);
          this.transition(current, 'succeeded');
          this.remember(ctx, [
            'Passed gates: ' + gateResults.map(g => g.gateId).join(', '),
            ...filesChanged.slice(0, 6).map(f => 'Delivered ' + f.status + ' path: ' + f.path)
          ]);
          return branch;
        });
        this.event(id, 'state.changed', { state: 'succeeded' });
        this.event(id, 'delivery.ready', {
          resultBranch,
          candidateSha: sha
        });
        return;
      }
      if (run.reworkRound >= run.mandate.maxReworkRounds) throw new Error('Rework limit reached: ' + reasons);
      ctx.verifierFeedback = reasons;
      this.state(id, 'executing', {
        reworkRound: run.reworkRound + 1
      }, { session: ctx, update: context => { context.verifierFeedback = reasons; } });
    }
  }
  deliverRun(id: string, req: DeliverRunRequest) {
    const actions = {
      merge: 'merged',
      'keep-branch': 'kept-branch',
      rework: 'rework-requested'
    } as const;
    if (!Object.hasOwn(actions, req.action) || req.feedback !== undefined && typeof req.feedback !== 'string') {
      throw new Error('Invalid delivery request');
    }
    const action = actions[req.action];
    let launchRework = false;
    const ctx = this.store.transaction(() => {
      const run = this.store.get('runs', id);
      const context = this.store.context(id);
      const delivery = context.delivery;
      if (delivery?.deliveredAction === action) return context;
      if (run.state !== 'succeeded' || !delivery) throw new Error('Delivery is not ready');
      if (delivery.deliveredAction) throw new Error('Delivery already resolved');
      if (req.action === 'merge') this.trees.merge(context.work, delivery.candidateSha);
      if (req.action === 'rework') {
        context.userFeedback = req.feedback ?? 'Revise the candidate';
        context.verifierFeedback = undefined;
        context.feedbackRound = run.reworkRound + 1;
        this.chat(id, 'user', context.userFeedback);
        context.ownerPid = process.pid;
        this.store.put('runs', {
          ...run,
          state: 'queued',
          reworkRound: context.feedbackRound,
          version: run.version + 1,
          updatedAt: now()
        });
        launchRework = true;
      }
      delivery.deliveredAction = action;
      this.store.setContext(id, context);
      return context;
    });
    if (launchRework) {
      this.event(id, 'state.changed', {
        state: 'queued'
      });
      this.launch(id, signal => this.execute(id, ctx, signal));
    } else if (req.action !== 'rework' && (!ctx.work.copy || ctx.work.unborn) && existsSync(ctx.work.path)) {
      this.trees.cleanup(ctx.work);
    }
    return this.getRun(id);
  }
  getQuotas(): QuotaWindow[] {
    // Synchronous callers get the last snapshot while an expired cache is revalidated.
    if (Date.now() - this.quotaUpdated >= 30_000 && !this.collecting) void this.refreshQuotas().catch(() => {});
    return this.quotaCache.map(w => w.resetsAt && Date.parse(w.resetsAt) <= Date.now()
      ? { ...w, stale: true, remainingPct: undefined, confidence: w.source === 'magpie-gateway' ? 'unknown' : w.confidence } : { ...w });
  }
  async refreshQuotas(force = true): Promise<QuotaWindow[]> {
    if (!force && Date.now() - this.quotaUpdated < 30_000) return this.getQuotas();
    if (this.collecting) return this.collecting;
    const config = this.config;
    this.collecting = collectLiveQuotas(config.profiles, Store.quotaUsage(this.store.db), this.options.quotaProbe)
      .then(windows => {
        if (this.config === config) {
          this.quotaCache = windows;
          this.quotaUpdated = Date.now();
        }
        return windows;
      }).finally(() => {
        if (this.config === config) this.collecting = undefined;
      });
    return this.collecting;
  }
  async discoverModels(force = false): Promise<DiscoveredModels> {
    if (!force && this.modelCache && Date.now() - this.modelsUpdated < 300_000) return this.modelCache;
    if (this.collectingModels) return this.collectingModels;
    const endpoints = this.config.profiles.map(p => p.endpoint).filter((e): e is string => !!e);
    this.collectingModels = probeModels({ endpoints })
      .then(models => {
        this.modelCache = models;
        this.modelsUpdated = Date.now();
        return models;
      })
      .finally(() => {
        this.collectingModels = undefined;
      });
    return this.collectingModels;
  }
  getUsageSummary(): UsageSummary {
    const empty = () => ({
      tokens: 0,
      costUsd: 0,
      runs: 0
    });
    const runs = this.listRuns();
    const s: UsageSummary = {
      totalRuns: runs.length,
      totalQuotaFailovers: runs.reduce((n, r) => n + (r.tokenSavings?.quotaFailovers ?? 0), 0),
      totalSavedTokens: runs.reduce((n, r) => n + (r.tokenSavings?.savedInputTokens ?? 0), 0),
      skippedLlmCalls: runs.reduce((n, r) => n + (r.tokenSavings?.skippedWorkerCalls ?? 0) + (r.tokenSavings?.skippedVerifierCalls ?? 0), 0),
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: 0,
      estimatedSavingsUsd: 0,
      byRole: {
        worker: empty(),
        verifier: empty(),
        commander: empty()
      },
      byProfile: []
    };
    const seen = new Set<string>();
    for (const u of this.store.list('usage_records')) {
      const input = u.inputTokens ?? 0,
        output = u.outputTokens ?? 0,
        cost = u.costUsd ?? 0,
        equiv = u.equivalentApiCostUsd ?? cost;
      s.totalInputTokens += input;
      s.totalOutputTokens += output;
      s.totalCacheReadTokens += u.cacheReadTokens ?? 0;
      s.totalCostUsd += cost;
      s.estimatedSavingsUsd += Math.max(0, equiv - cost);
      const bucket = s.byRole[u.role],
        key = u.role + ':' + u.runId;
      bucket.costUsd += cost;
      bucket.tokens += input + output;
      if (!seen.has(key)) {
        bucket.runs++;
        seen.add(key);
      }
      let p = s.byProfile.find(p => p.profileId === u.profileId);
      if (!p) {
        p = {
          profileId: u.profileId,
          name: u.profileName,
          adapter: u.adapter,
          tokens: 0,
          costUsd: 0,
          equivalentApiCostUsd: 0,
          attempts: 0
        };
        s.byProfile.push(p);
      }
      p.attempts++;
      p.tokens += input + output;
      p.costUsd += cost;
      p.equivalentApiCostUsd += equiv;
    }
    return s;
  }
  async close() {
    for (const id of this.jobs.keys()) {
      this.cancelRun(id);
    }
    await Promise.all([...this.jobs.values()].map(j => j.done));
    this.store.close();
  }
  [Symbol.asyncDispose]() {
    return this.close();
  }
}
