import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BossChatMessage, DoctorReport, QuotaWindow } from '@drongo/protocol';
import { git } from '@drongo/runtime';
import { adapters, type AttemptInput } from '@drongo/adapters';
import { buildPinnedContext, classifyTaskComplexity, compactConversation, compressGateResults, distillDiff, DrongoOrchestrator, estimateTokens, forbidden, InstructionEngine, recommendConfig, route, Store } from './index.js';
import { buildRepoBrief, isQuotaExhaustedError, readProjectMemory, recordProjectMemory } from './index.js';
const doctor: DoctorReport = {
  checkedAt: 'now',
  platform: 'test',
  nodeVersion: process.version,
  sqliteReady: true,
  warnings: [],
  tools: [{
    adapter: 'codex',
    label: 'Fixture agent',
    detected: true,
    authHint: 'unknown'
  }]
};
function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'drongo-core-'));
  t.after(() => rmSync(root, {
    recursive: true,
    force: true
  }));
  return root;
}
test('standalone delegate receives layered instructions, returns its patch and contributes to local quotas', async t => {
  const root = project(t);
  await using o = await DrongoOrchestrator.open(root, { doctor, globalDir: join(root, 'global'), quotaProbe: { codexSessionsDir: join(root, 'sessions') } });
  const p = { ...o.config.profiles[0], adapter: 'gemini' as const };
  o.saveConfig({ ...o.config, profiles: [p] });
  o.writeInstruction({ scope: 'project-role', key: 'worker', content: 'Return a tested patch.' });
  t.mock.method(adapters.gemini, 'runAttempt', async (i: AttemptInput) => {
    assert.match(i.instructions!, /Return a tested patch/);
    assert.equal(i.prompt, 'implement');
    writeFileSync(join(i.cwd, 'from-worker.txt'), 'done\n');
    return { ok: true, text: 'implemented', usage: { confidence: 'exact', actualModel: 'fixture', inputTokens: 17, outputTokens: 4 } };
  });
  const req = { role: 'worker' as const, prompt: 'implement', agent: p.id };
  await o.delegate({ ...req, dryRun: true });
  const result = await o.delegate(req);
  assert.equal(result.ok, true, result.text);
  assert.match(result.text, /diff --git a\/from-worker.txt/);
  assert.equal(existsSync(join(root, 'from-worker.txt')), false);
  assert.equal(result.contextUsedTokens, 21);
  const [local] = await DrongoOrchestrator.readQuotas(root);
  assert.equal(local.used, 1);
  assert.equal(local.totalTokens, 21);
});
test('permission intersection across six layers, conflict reporting, stable hashes and native protection', t => {
  const root = project(t),
    engine = new InstructionEngine(root, join(root, 'global'));
  const p = recommendConfig(root, doctor).profiles[0];
  const block = (data: object) => '\x60\x60\x60drongo-permissions\n' + JSON.stringify(data) + '\n\x60\x60\x60';
  engine.write({
    scope: 'global-default',
    content: block({
      canRunCommands: false,
      allowedPaths: ['src/**']
    })
  });
  engine.write({
    scope: 'global-agent',
    key: p.id,
    content: 'global agent'
  });
  engine.write({
    scope: 'project-shared',
    content: block({
      forbiddenPaths: ['src/private/**']
    })
  });
  engine.write({
    scope: 'project-role',
    key: 'worker',
    content: block({
      canRunCommands: true,
      allowedPaths: ['src/a.ts', 'docs/**']
    })
  });
  engine.write({
    scope: 'project-agent',
    key: p.id,
    content: 'agent style'
  });
  const m = engine.compile(p, 'worker');
  assert.deepEqual(m.layers.map(l => l.scope), ['global-default', 'global-agent', 'project-shared', 'project-role', 'project-agent', 'runtime-mandate']);
  assert.deepEqual(m.permissionSummary.allowedPaths, ['src/a.ts']);
  assert.equal(m.permissionSummary.canRunCommands, false);
  assert.ok(m.permissionSummary.forbiddenPaths.includes('src/private/**'));
  assert.ok(m.conflicts.length);
  assert.equal(m.combinedHash, engine.compile(p, 'worker').combinedHash);
  assert.match(m.layers[0].sha256!, /^[0-9a-f]{64}$/);
  assert.match(m.effectivePrompt, /agent style/);
  for (const key of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
    writeFileSync(join(root, key), 'native');
    assert.equal(engine.read('native-project', key).node.readOnly, true);
    assert.throws(() => engine.write({
      scope: 'native-project',
      key,
      content: 'overwrite'
    }), /Read-only/);
    assert.equal(readFileSync(join(root, key), 'utf8'), 'native');
  }
  assert.throws(() => engine.write({
    scope: 'project-agent',
    key: '../../AGENTS.md',
    content: 'bad'
  }), /identifier/);
});
test('router honors single CLI binding, hard exclusions and explainable scoring', t => {
  const c = recommendConfig(project(t), doctor),
    p = c.profiles[0];
  for (const role of p.roles) {
    assert.equal(route(c, role).profile.id, p.id);
  }
  c.features.crossModelReview = true;
  assert.throws(() => route(c, 'verifier', 'tests', p), /No eligible/);
  c.profiles.push({
    ...p,
    id: 'second',
    model: 'other',
    specialties: ['tests']
  });
  assert.match(route(c, 'verifier', 'tests', p).reason, /specialty=8/);
  c.profiles[1].enabled = false;
  assert.throws(() => route(c, 'verifier', 'tests', p), /No eligible/);
});
test('WAL crash recovery rolls back partial writes and fences an interrupted attempt', async t => {
  const root = project(t),
    globalDir = join(root, 'global');
  const o = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir
  });
  const id = o.createRun({
    intent: 'crash fixture',
    dryRun: true
  }).run.id;
  const snapshot = await o.waitForRun(id);
  await o.close();
  assert.equal(snapshot.run.state, 'awaiting_approval');
  const storeUrl = new URL('./store.js', import.meta.url).href;
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', ['import {Store} from ' + JSON.stringify(storeUrl), 'const store=new Store(process.argv[1]),id=process.argv[2],s=store.snapshot(id)', 'store.put("runs",{...s.run,state:"executing"})', 'store.put("steps",{...s.steps[0],state:"running"})', 'store.put("attempts",{...s.attempts[0],outcome:"running"})', 'store.setContext(id,{...store.context(id),ownerPid:process.pid})', 'store.db.exec("BEGIN IMMEDIATE")', 'store.put("runs",{...s.run,state:"succeeded"})', 'process.exit(19)'].join(';\n'), root, id], {
    encoding: 'utf8'
  });
  assert.equal(crash.status, 19, crash.stderr);
  using store = new Store(root);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
  assert.deepEqual(store.recoverIncompleteRuns(), [id]);
  const s = store.snapshot(id);
  assert.equal(s.run.state, 'paused');
  assert.equal(s.attempts[0].outcome, 'lost');
  assert.equal(s.steps[0].state, 'held');
  assert.deepEqual(store.recoverIncompleteRuns(), []);
});
test('bad candidate → host failure → REJECT → repaired candidate → host pass → delivery', async t => {
  const root = project(t);
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'answer.txt'), 'base\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  const gate = {
    id: 'answer',
    command: process.execPath,
    args: ['-e', 'const s=require("fs").readFileSync("answer.txt","utf8").trim();console.log(s);process.exit(s==="correct"?0:1)']
  };
  let workers = 0;
  const o = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'global'),
    gates: [gate],
    executor: async i => {
      if (i.role === 'worker') {
        workers++;
        writeFileSync(join(i.cwd, 'answer.txt'), workers === 1 ? 'wrong\n' : 'correct\n');
        if (workers === 2) assert.match(i.prompt, /wrong/);
        return {
          ok: workers !== 1,
          text: 'worker patch ' + workers,
          usage: {
            actualModel: 'test',
            confidence: 'exact',
            inputTokens: 10,
            outputTokens: 4,
            costUsd: 0.01
          }
        };
      }
      if (i.role === 'verifier') return {
        ok: true,
        text: JSON.stringify({
          decision: i.gateResults[0].passed ? 'PASS' : 'REJECT',
          summary: 'checked answer'
        })
      };
      return {
        ok: true,
        text: 'Plan: change answer and test it'
      };
    }
  });
  await using owner = o;
  const id = o.createRun({
    intent: 'Fix answer'
  }).run.id;
  assert.equal((await o.waitForRun(id)).run.state, 'awaiting_approval');
  o.approveRun(id);
  const s = await o.waitForRun(id);
  assert.equal(s.run.state, 'succeeded', JSON.stringify(s.events.at(-2)));
  assert.deepEqual(s.verdicts.map(v => v.decision), ['REJECT', 'PASS']);
  assert.deepEqual(s.steps.map(step => step.kind), ['plan', 'work', 'gate', 'verify', 'work', 'gate', 'verify']);
  assert.deepEqual(s.steps.map(step => step.deps), s.steps.map((_, i) => i ? [s.steps[i - 1].id] : []));
  assert.equal(new Set(s.steps.map(step => step.sessionStartEpoch)).size, 1);
  assert.deepEqual(s.history.steps, []);
  assert.deepEqual(s.verdicts.map(v => v.gateResults[0].exitCode), [1, 0]);
  const gateSteps = s.steps.filter(step => step.kind === 'gate');
  assert.deepEqual(gateSteps.map(step => step.revision), [1, 2]);
  assert.deepEqual(
    s.events.filter(e => e.kind === 'gate.finished').map(e => ({ stepId: e.stepId, passed: e.payload.passed })),
    [
      { stepId: gateSteps[0].id, passed: false },
      { stepId: gateSteps[1].id, passed: true }
    ]
  );
  assert.equal(s.attempts.find(a => a.ordinal === 1 && a.summary === 'worker patch 1')?.outcome, 'failed');
  assert.equal(s.run.reworkRound, 1);
  assert.equal(s.delivery?.candidateSha, s.verdicts[1].candidateSha);
  assert.notEqual(s.verdicts[0].candidateSha, s.verdicts[1].candidateSha);
  assert.equal(s.events.at(-1)?.kind, 'delivery.ready');
  assert.equal(git(root, ['show', s.delivery!.resultBranch + ':answer.txt']).trim(), 'correct');
  assert.equal(readFileSync(join(root, 'answer.txt'), 'utf8'), 'base\n');
  assert.equal(o.getUsageSummary().totalCostUsd, 0.02);
  const audit = readFileSync(join(root, '.drongo/runtime/events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(audit, s.events);
  const delivered = o.deliverRun(id, {
    action: 'merge'
  });
  assert.equal(delivered.delivery?.deliveredAction, 'merged');
  assert.equal(readFileSync(join(root, 'answer.txt'), 'utf8'), 'base\n');
});
test('failed host gate prevents delivery even when reviewer says PASS', async t => {
  const root = project(t);
  const o = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'global'),
    gates: [{
      id: 'fail',
      command: process.execPath,
      args: ['-e', 'process.exit(1)']
    }],
    executor: async () => ({
      ok: true,
      text: '{"decision":"PASS","summary":"claims passed"}'
    })
  });
  await using owner = o;
  const id = o.createRun({
      intent: 'test',
      autoApprove: true
    }).run.id,
    s = await o.waitForRun(id);
  assert.equal(s.run.state, 'failed');
  assert.equal(s.delivery, undefined);
  assert.equal(s.verdicts.length, 3);
  assert.ok(s.verdicts.every(v => v.decision === 'REJECT'));
});
test('cancellation before dispatch and during a worker fences late results', async t => {
  const root = project(t);
  const started = Promise.withResolvers<void>();
  await using o = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'global'),
    executor: async i => {
      if (i.role === 'worker') {
        started.resolve();
        await new Promise<void>(ok => i.signal!.addEventListener('abort', () => ok(), {
          once: true
        }));
      }
      return {
        ok: true,
        text: 'done'
      };
    }
  });
  const first = o.createRun({
    intent: 'queued',
    autoApprove: true
  }).run.id;
  o.cancelRun(first);
  assert.equal((await o.waitForRun(first)).run.state, 'cancelled');
  const id = o.createRun({
    intent: 'running',
    autoApprove: true
  }).run.id;
  await started.promise;
  const path = o.store.context(id).work.path;
  o.cancelRun(id);
  const s = await o.waitForRun(id);
  assert.equal(s.run.state, 'cancelled');
  assert.equal(s.attempts.at(-1)?.outcome, 'cancelled');
  assert.equal(s.pendingClarification, undefined);
  assert.equal(o.store.context(id).pendingClarification, undefined);
  assert.equal(s.delivery, undefined);
  assert.equal(existsSync(path), false);
});
test('editing a prompt drains the old worker, replaces its conversation and retries failed planning', async t => {
  const root = project(t);
  const started = Promise.withResolvers<void>();
  const goal = 'Implement the edited task with its updated acceptance criteria in this workspace';
  const workerPrompts: string[] = [];
  await using o = await DrongoOrchestrator.open(root, {
    doctor, globalDir: join(root, 'global'),
    executor: async i => {
      if (i.role === 'commander') return { ok: i.run.intent !== 'bad plan', text: i.run.intent === 'bad plan' ? 'Planner unavailable' : 'Plan for ' + i.run.intent };
      if (i.role === 'verifier') return { ok: true, text: '{"decision":"PASS","summary":"Verified"}' };
      workerPrompts.push(i.prompt);
      if (i.run.intent === 'original') {
        started.resolve();
        await new Promise<void>(resolve => i.signal!.addEventListener('abort', () => resolve(), { once: true }));
        writeFileSync(join(i.cwd, 'aborted.txt'), 'late result');
        return { ok: true, text: 'late result', sessionRef: 'stale-session' };
      }
      assert.equal(i.sessionRef, undefined);
      assert.equal(existsSync(join(i.cwd, 'aborted.txt')), false);
      return { ok: true, text: 'done' };
    }
  });
  const original = o.createRun({ intent: 'original', autoApprove: true, dryRun: true });
  const id = original.run.id;
  await started.promise;
  await assert.rejects(o.editLastPrompt(id, '  '), /non-empty/);
  await assert.rejects(o.editLastPrompt('missing', 'new'), /Unknown/);
  const edited = await o.editLastPrompt(id, 'bad plan', false);
  assert.equal(edited.run.state, 'planning');
  assert.equal(edited.history.attempts.at(-1)?.outcome, 'cancelled');
  assert.deepEqual(edited.messages.map(m => m.content), ['bad plan']);
  const failed = await o.waitForRun(id);
  assert.equal(failed.run.state, 'failed');
  assert.equal(failed.run.error, 'Planner unavailable');
  const retry = await o.editLastPrompt(id, '  ' + goal + '\n', true);
  assert.equal(retry.run.error, undefined);
  assert.equal(retry.delivery, undefined);
  assert.ok(retry.run.leaseEpoch > failed.run.leaseEpoch);
  assert.equal(retry.run.intent, goal);
  assert.equal(retry.run.title, goal.slice(0, 60));
  assert.equal(retry.run.mandate.goal, goal);
  assert.equal(retry.run.mandate.criteria[0].description, goal);
  assert.equal(o.store.get('tickets', retry.run.ticketId).intent, goal);
  assert.notEqual(retry.run.mandate.hash, failed.run.mandate.hash);
  const done = await o.waitForRun(id);
  assert.equal(done.run.state, 'succeeded', done.run.error);
  assert.deepEqual(done.messages.map(m => m.content), [goal, 'Plan for ' + goal, 'Verified']);
  assert.equal(done.messages[0].id, original.messages[0].id);
  assert.match(workerPrompts[1], new RegExp(goal));
  assert.doesNotMatch(workerPrompts[1], /original|bad plan/);
  await o.editLastPrompt(id, 'Edit the delivered initial task', true);
  const redone = await o.waitForRun(id);
  assert.equal(redone.run.state, 'succeeded', redone.run.error);
  assert.equal(redone.delivery?.resultBranch, done.delivery?.resultBranch);
});
test('editing from another orchestrator waits for cancellation before reusing the workspace', async t => {
  const root = project(t);
  const started = Promise.withResolvers<void>();
  const options = { doctor, globalDir: join(root, 'global') };
  await using cli = await DrongoOrchestrator.open(root, {
    ...options,
    executor: async i => {
      started.resolve();
      await new Promise<void>(resolve => i.signal!.addEventListener('abort', () => resolve(), { once: true }));
      return { ok: true, text: 'obsolete plan' };
    }
  });
  const id = cli.createRun({ intent: 'original', dryRun: true }).run.id;
  await started.promise;
  await using studio = await DrongoOrchestrator.open(root, options);
  const edited = await studio.editLastPrompt(id, 'Replacement', false);
  assert.equal(edited.history.attempts[0].outcome, 'cancelled');
  const done = await studio.waitForRun(id);
  assert.deepEqual(done.messages.map(m => m.content), ['Replacement', 'Dry-run commander']);
  assert.equal(done.run.state, 'awaiting_approval');
});
const originalFetch = globalThis.fetch;
function workflowFixture(t: TestContext, root: string) {
  // A benchmark can open multiple fixtures under the same test's mock tracker.
  if (globalThis.fetch === originalFetch) t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  return {
    doctor,
    globalDir: join(root, 'global'),
    quotaProbe: {
      codexSessionsDir: join(root, 'sessions'),
      claudeProjectsDir: join(root, 'claude-projects'),
      antigravityStatuslineFile: join(root, 'agy-status.json'),
      antigravityHistoryFile: join(root, 'agy-history.json'),
      antigravityConversationsDir: join(root, 'agy-convos'),
      geminiTmpDir: join(root, 'gemini-tmp'),
      skipOpenUsage: true
    }
  };
}
test('a clarification pauses before work and confirmed answers reach both planner and worker', async t => {
  const root = project(t);
  const request = { status: 'needs_clarification', summary: 'Choose the output', questions: [
    { header: 'Format', question: 'Which format?', options: [{ label: 'CSV', description: 'Tabular', recommended: true }], allowCustom: false },
    { id: 'name', question: 'What filename?', options: [] }
  ] };
  const prompts: string[] = [];
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => {
    prompts.push(i.prompt);
    if (prompts.length === 1) return { ok: true, text: '~~~json\n' + JSON.stringify(request) + '\n~~~' };
    return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"Delivered"}' : 'Plan: export the report' };
  } });
  const paused = await o.dispatch({ intent: 'Export the report', dryRun: true, autoApprove: true });
  const id = paused.run.id;
  assert.equal(paused.run.state, 'paused');
  assert.deepEqual(paused.steps.map(s => s.kind), ['plan']);
  const pending = paused.pendingClarification!;
  assert.equal(pending.runId, id);
  assert.ok(Date.parse(pending.createdAt));
  assert.equal(o.store.context(id).ownerPid, undefined);
  assert.deepEqual(pending.questions[0].options, [{ ...request.questions[0].options[0], id: 'o1' }]);
  assert.equal(pending.questions[1].allowCustom, true);
  const event = paused.events.at(-1)!;
  assert.equal(event.kind, 'decision.requested');
  assert.equal(event.attemptId, paused.attempts[0].id);
  assert.deepEqual(event.payload, { clarificationId: pending.id, count: 2, summary: request.summary });
  const answers = [{ questionId: 'q1', optionId: 'o1', label: 'Untrusted label' }, { questionId: 'name', customText: ' totals.csv ' }];
  assert.throws(() => o.approveRun(id), /larification/);
  assert.throws(() => o.answerClarification(id, { clarificationId: 'stale', answers }), /pending/);
  for (const invalid of [[], [answers[0], answers[0]], [{ questionId: 'q1', optionId: 'bad' }], [{ questionId: 'q1', customText: 'no' }]]) {
    assert.throws(() => o.answerClarification(id, { clarificationId: pending.id, answers: invalid }));
  }
  assert.deepEqual(o.getRun(id), paused);
  const resumed = o.answerClarification(id, { clarificationId: pending.id, answers });
  assert.match(readProjectMemory(root), /Which format\?.*CSV/);
  assert.doesNotMatch(readProjectMemory(root), /Untrusted label/);
  assert.equal(resumed.run.state, 'planning');
  assert.equal(resumed.pendingClarification, undefined);
  assert.deepEqual(resumed.events.slice(-2).map(e => e.kind), ['decision.resolved', 'state.changed']);
  assert.throws(() => o.answerClarification(id, { clarificationId: pending.id, answers }));
  const done = await o.waitForRun(id);
  assert.equal(done.run.state, 'succeeded', done.run.error);
  assert.ok(done.delivery?.gatePassed);
  assert.deepEqual(o.store.context(id).clarificationHistory, [
    { question: 'Which format?', answer: 'CSV' }, { question: 'What filename?', answer: 'totals.csv' }
  ]);
  for (const text of [done.messages[1].content, prompts[1], prompts[2]]) {
    assert.match(text, /Which format\?.*CSV/);
    assert.match(text, /What filename\?.*totals\.csv/);
    assert.doesNotMatch(text, /Untrusted label/);
  }
  assert.doesNotMatch(prompts[1], /needs_clarification/);
});

for (const repo of ['plain', 'git']) {
  test('follow-ups preserve conversation, archived steps and candidate ancestry in a ' + repo + ' project', async t => {
    const root = project(t);
    if (repo === 'git') {
      git(root, ['init', '-q']);
      git(root, ['commit', '--allow-empty', '-qm', 'base']);
    }
    const prompts: string[] = [];
    await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => {
      prompts.push(i.prompt);
      if (i.role === 'worker') writeFileSync(join(i.cwd, i.run.intent + '.txt'), 'done');
      if (i.role === 'commander' && i.run.intent === 'First') return { ok: true, text: '{"status":"needs_clarification","questions":[{"question":"Audience?","options":[]}]}' };
      return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"Delivered"}' : 'Plan: ' + i.run.intent };
    } });
    const first = await o.dispatch({ intent: 'First', autoApprove: true, dryRun: true });
    const id = first.run.id;
    const original = o.store.context(id).work;
    assert.ok(first.pendingClarification);
    const stopped = o.cancelRun(id);
    assert.equal(stopped.run.state, 'cancelled');
    assert.equal(stopped.pendingClarification, undefined);
    assert.equal(o.store.context(id).pendingClarification, undefined);
    assert.equal(existsSync(original.path), false);
    assert.throws(() => o.continueRun(id, { message: '   ' }));
    const retry = o.continueRun(id, { message: ' Second ', autoApprove: true });
    assert.equal(retry.run.id, id);
    assert.equal(retry.run.intent, 'Second');
    assert.equal(retry.run.mandate.criteria[0].description, 'Second');
    assert.deepEqual(retry.history.steps, stopped.steps);
    assert.deepEqual(retry.messages.slice(0, -1), stopped.messages);
    assert.deepEqual(retry.steps, []);
    assert.equal(o.store.context(id).work.id, id + '-turn-' + retry.run.leaseEpoch);
    assert.throws(() => o.continueRun(id, { message: 'Concurrent' }), /active/);
    const second = await o.waitForRun(id);
    assert.equal(second.run.state, 'succeeded', second.run.error);
    assert.match(prompts[1], /user: First/);
    assert.match(prompts[2], /user: First/);
    const work = o.store.context(id).work;
    if (repo === 'git') o.trees.cleanup(work);
    else writeFileSync(join(work.path, 'abandoned.txt'), 'discard');
    const third = o.continueRun(id, { message: 'Third', autoApprove: true });
    assert.deepEqual(third.messages.slice(0, -1), second.messages);
    assert.deepEqual(third.history.steps, [...stopped.steps, ...second.steps]);
    assert.equal(third.delivery, undefined);
    assert.equal(o.store.get('tickets', third.run.ticketId).status, 'active');
    const done = await o.waitForRun(id);
    assert.equal(done.run.state, 'succeeded', done.run.error);
    for (const text of prompts.slice(4, 6)) {
      assert.match(text, /user: First/);
      assert.match(text, /commander: Plan: Second/);
      assert.match(text, /commander: Delivered/);
    }
    assert.equal(done.delivery!.resultBranch, second.delivery!.resultBranch);
    assert.equal(done.delivery!.baseSha, second.delivery!.candidateSha);
    const workspace = o.store.context(id).work.path;
    assert.equal(git(workspace, ['rev-parse', 'HEAD^']).trim(), second.delivery!.candidateSha);
    assert.deepEqual(done.delivery!.filesChanged.map(f => f.path), ['Third.txt']);
    assert.equal(readFileSync(join(workspace, 'Second.txt'), 'utf8'), 'done');
    assert.equal(existsSync(join(workspace, 'abandoned.txt')), false);
  });
}
test('cancellation at each planning, approval, verification and integration boundary prevents delivery', async t => {
  const root = project(t);
  await using o = await DrongoOrchestrator.open(root, workflowFixture(t, root));
  for (const state of ['planning', 'awaiting_approval', 'verifying', 'integrating']) {
    const { run } = o.createRun({ intent: state, dryRun: true, autoApprove: state !== 'awaiting_approval' });
    const unsubscribe = o.subscribe(run.id, e => {
      if (e.kind === 'state.changed' && e.payload.state === state) o.cancelRun(run.id);
    });
    try {
      const stopped = await o.waitForRun(run.id);
      assert.equal(stopped.run.state, 'cancelled', state);
      assert.equal(stopped.delivery, undefined);
      assert.equal(stopped.events.some(e => e.kind === 'delivery.ready'), false);
      assert.equal(stopped.run.pendingCancellation, undefined);
    } finally { unsubscribe(); }
  }
});

test('an immediate follow-up isolates a draining worker and preserves published plain-project refs', async t => {
  const root = project(t);
  const options = workflowFixture(t, root);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await using worker = await DrongoOrchestrator.open(root, { ...options, executor: async i => {
    if (i.role === 'worker') {
      if (i.run.intent === 'Stop this') {
        started.resolve();
        await release.promise;
        writeFileSync(join(i.cwd, 'obsolete.txt'), 'late result');
      } else writeFileSync(join(i.cwd, 'first.txt'), 'published');
    }
    return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"OK"}' : 'done' };
  } });
  await using client = await DrongoOrchestrator.open(root, options);
  const first = await worker.dispatch({ intent: 'First', autoApprove: true, dryRun: true });
  const id = first.run.id;
  worker.deliverRun(id, { action: 'merge' });
  worker.continueRun(id, { message: 'Stop this', autoApprove: true });
  await started.promise;
  const oldPath = worker.store.context(id).work.path;
  const integrated = git(oldPath, ['rev-parse', 'drongo/integration']).trim();
  try {
    assert.equal(client.cancelRun(id).run.state, 'cancelled');
    const next = client.continueRun(id, { message: 'Finish', autoApprove: true });
    assert.equal(next.run.state, 'planning');
    assert.notEqual(client.store.context(id).work.path, oldPath);
  } finally { release.resolve(); }
  await worker.waitForRun(id);
  const done = await client.waitForRun(id);
  assert.equal(done.run.state, 'succeeded', done.run.error);
  assert.equal(done.history.attempts.at(-1)?.outcome, 'cancelled');
  const path = client.store.context(id).work.path;
  assert.equal(done.delivery?.resultBranch, first.delivery?.resultBranch);
  assert.equal(git(path, ['rev-parse', 'HEAD^']).trim(), first.delivery?.candidateSha);
  assert.equal(git(path, ['rev-parse', 'drongo/integration']).trim(), integrated);
  assert.equal(readFileSync(join(path, 'first.txt'), 'utf8'), 'published');
  assert.equal(existsSync(join(path, 'obsolete.txt')), false);
  assert.equal(existsSync(oldPath), false);
});

test('resending a delivered initial prompt scopes the plan, gates and verdict to the new round', async t => {
  const root = project(t);
  await using o = await DrongoOrchestrator.open(root, {
    ...workflowFixture(t, root),
    executor: async i => ({ ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"OK"}' : i.run.intent,
      usage: { confidence: 'exact', actualModel: 'fixture', inputTokens: 3 } })
  });
  const before = await o.dispatch({ intent: 'Original', dryRun: true, autoApprove: true });
  const id = before.run.id;
  assert.equal(before.run.state, 'succeeded', before.run.error);
  assert.equal(before.verdicts[0].decision, 'PASS');
  assert.ok(before.verdicts[0].gateResults[0].passed);
  assert.equal(before.usageRecords.length, 3);
  await o.editLastPrompt(id, 'Replacement', false);
  const pending = await o.waitForRun(id);
  assert.equal(pending.run.state, 'awaiting_approval');
  assert.deepEqual(pending.steps.map(s => [s.kind, s.revision, s.deps]), [['plan', 1, []]]);
  assert.deepEqual(pending.attempts.map(a => a.summary), ['Replacement']);
  assert.deepEqual(pending.verdicts, []);
  assert.equal(pending.delivery, undefined);
  assert.deepEqual(pending.history, { steps: before.steps, attempts: before.attempts, verdicts: before.verdicts });
  assert.deepEqual(pending.events.slice(0, before.events.length), before.events);
  assert.deepEqual(pending.usageRecords.slice(0, 3), before.usageRecords);
  assert.equal(pending.usageRecords.length, 4);
  o.approveRun(id);
  const after = await o.waitForRun(id);
  assert.equal(after.run.state, 'succeeded', after.run.error);
  assert.deepEqual(after.steps.map(s => s.kind), ['plan', 'work', 'gate', 'verify']);
  assert.deepEqual(after.steps.map(s => s.deps), after.steps.map((_, i) => i ? [after.steps[i - 1].id] : []));
  assert.deepEqual(after.attempts.map(a => a.stepId), after.steps.filter(s => s.kind !== 'gate').map(s => s.id));
  assert.deepEqual(after.verdicts.map(v => v.stepId), [after.steps[3].id]);
  assert.equal(after.delivery?.verdict.id, after.verdicts[0].id);
  assert.deepEqual(after.history, pending.history);
});
test('v0.2.1 pending plans without epoch metadata stay current until edited', async t => {
  const root = project(t);
  await using o = await DrongoOrchestrator.open(root, workflowFixture(t, root));
  const before = await o.dispatch({ intent: 'Legacy task', dryRun: true, autoApprove: false });
  const id = before.run.id;
  const { sessionStartEpoch, ...legacyStep } = before.steps[0];
  const { sessionStartEpoch: epoch, ...legacyContext } = o.store.context(id);
  o.store.put('steps', legacyStep);
  o.store.setContext(id, legacyContext);
  assert.deepEqual(o.getRun(id).steps, [legacyStep]);
  // Some v0.2.1 contexts already carried a boundary for agent session reuse.
  o.store.setContext(id, { ...legacyContext, sessionStartEpoch: 1 });
  assert.deepEqual(o.getRun(id).steps, [legacyStep]);
  await o.editLastPrompt(id, 'Revised legacy task', false);
  const revised = await o.waitForRun(id);
  assert.deepEqual(revised.history.steps.map(s => s.id), [legacyStep.id]);
  assert.deepEqual(revised.steps.map(s => s.deps), [[]]);
});
test('review checks the active user requirement against the candidate on every rework attempt', async t => {
  const root = project(t);
  const goal = 'Write a one-line greeting';
  const requirement = 'Change the greeting to two lines';
  const edited = 'Greet the reader in Spanish';
  const rejection = 'The candidate still has only one line';
  const workerPrompts: string[] = [];
  const reviews: { goal: string; reworkRequirement?: string; diff: string }[] = [];
  await using o = await DrongoOrchestrator.open(root, {
    ...workflowFixture(t, root),
    executor: async i => {
      if (i.role === 'worker') {
        workerPrompts.push(i.prompt);
        const greeting = i.prompt.includes(edited) ? 'Hola' : i.prompt.includes(rejection) ? 'Hello\nfriend' : 'Hello';
        writeFileSync(join(i.cwd, 'greeting.txt'), greeting + '\n');
      }
      if (i.role === 'verifier') {
        const review = JSON.parse(i.prompt.slice(i.prompt.indexOf('\n') + 1));
        reviews.push(review);
        const reject = review.reworkRequirement === requirement && !review.diff.includes('+friend\n');
        return { ok: true, text: JSON.stringify({ decision: reject ? 'REJECT' : 'PASS', summary: reject ? rejection : 'Accepted' }) };
      }
      return { ok: true, text: 'done' };
    }
  });
  const initial = await o.dispatch({ intent: goal, dryRun: true, autoApprove: true });
  const id = initial.run.id;
  o.deliverRun(id, { action: 'rework', feedback: requirement });
  const revised = await o.waitForRun(id);
  assert.equal(reviews[1].goal, goal);
  assert.equal(reviews[1].reworkRequirement, requirement);
  assert.match(reviews[1].diff, /\+Hello\n/);
  assert.doesNotMatch(reviews[1].diff, /\+friend/);
  assert.deepEqual(revised.verdicts.slice(-2).map(v => v.decision), ['REJECT', 'PASS']);
  assert.equal(reviews[2].goal, goal);
  assert.equal(reviews[2].reworkRequirement, requirement);
  assert.match(reviews[2].diff, /\+Hello\n\+friend\n/);
  assert.ok(workerPrompts[1].includes(requirement));
  assert.ok(workerPrompts[2].includes(requirement) && workerPrompts[2].includes(rejection));
  assert.equal(revised.run.state, 'succeeded', revised.run.error);
  assert.equal(revised.delivery?.candidateSha, revised.verdicts.at(-1)?.candidateSha);
  await o.editLastPrompt(id, edited);
  const resent = await o.waitForRun(id);
  assert.equal(resent.run.state, 'succeeded', resent.run.error);
  assert.ok(workerPrompts[3].includes(edited) && workerPrompts[3].includes(goal));
  assert.ok(!workerPrompts[3].includes(requirement) && !workerPrompts[3].includes(rejection));
  assert.equal(reviews[3].goal, goal);
  assert.equal(reviews[3].reworkRequirement, edited);
  assert.ok(!JSON.stringify(reviews[3]).includes(requirement));
  assert.match(reviews[3].diff, /\+Hola\n/);
});
test('approved delivery can be returned with feedback and republished on the same branch', async t => {
  const root = project(t);
  let feedback = '';
  await using o = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'global'),
    executor: async i => {
      if (i.role === 'worker') {
        feedback = i.prompt;
        if (feedback.includes('Change the revision')) writeFileSync(join(i.cwd, 'superseded.txt'), 'old feedback');
        if (feedback.includes('Edited feedback')) assert.equal(existsSync(join(i.cwd, 'superseded.txt')), false);
        writeFileSync(join(i.cwd, 'revision.txt'), String(i.run.reworkRound));
      }
      return {
        ok: true,
        text: i.role === 'verifier' ? '{"decision":"PASS","summary":"ok"}' : 'done'
      };
    }
  });
  const id = o.createRun({
    intent: 'Revise file',
    autoApprove: true
  }).run.id;
  const before = await o.waitForRun(id);
  assert.equal(before.run.state, 'succeeded');
  o.deliverRun(id, {
    action: 'rework',
    feedback: 'Change the revision'
  });
  const after = await o.waitForRun(id);
  assert.equal(after.run.state, 'succeeded');
  assert.match(feedback, /Change the revision/);
  assert.equal(before.delivery?.resultBranch, after.delivery?.resultBranch);
  assert.notEqual(before.delivery?.candidateSha, after.delivery?.candidateSha);
  const edited = await o.editLastPrompt(id, 'Edited feedback');
  assert.equal(edited.run.intent, 'Revise file');
  assert.equal(edited.run.mandate.hash, before.run.mandate.hash);
  assert.equal(edited.delivery?.candidateSha, before.delivery?.candidateSha);
  assert.deepEqual(edited.messages.filter(m => m.role === 'user').map(m => m.content), ['Revise file', 'Edited feedback']);
  assert.equal(edited.messages.at(-1)?.id, after.messages.at(-2)?.id);
  const redone = await o.waitForRun(id);
  assert.equal(redone.run.state, 'succeeded', redone.run.error);
  assert.match(feedback, /Edited feedback/);
  assert.doesNotMatch(feedback, /Change the revision/);
  assert.equal(redone.delivery?.resultBranch, after.delivery?.resultBranch);
  assert.equal(o.deliverRun(id, {
    action: 'keep-branch'
  }).delivery?.deliveredAction, 'kept-branch');
  assert.equal(o.deliverRun(id, {
    action: 'keep-branch'
  }).delivery?.deliveredAction, 'kept-branch');
});
test('default executor applies an HTTP worker diff and meters all three roles', async t => {
  const root = project(t);
  writeFileSync(join(root, 'answer.txt'), 'before\n');
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = body.messages.at(-1).content;
    let response = 'Plan to update answer.txt';
    if (prompt.startsWith('Review this candidate')) {
      response = '{"decision":"PASS","summary":"checked diff and gate"}';
    } else if (prompt.includes('unified git diff')) response = '--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-before\n+after';
    res.end(JSON.stringify({
      model: 'fixture',
      choices: [{
        message: {
          content: response
        }
      }],
      usage: {
        prompt_tokens: 2,
        completion_tokens: 3,
        cost: 0.001
      }
    }));
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  await using o = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'global')
  });
  const p = {
    ...o.config.profiles[0],
    adapter: 'openai-http' as const,
    model: 'fixture',
    endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  };
  o.saveConfig({
    ...o.config,
    profiles: [p]
  });
  const id = o.createRun({
    autoApprove: true,
    intent: 'Update the answer'
  }).run.id;
  const s = await o.waitForRun(id);
  assert.equal(s.run.state, 'succeeded', JSON.stringify(s.events.at(-2)));
  assert.equal(s.delivery?.filesChanged[0].path, 'answer.txt');
  assert.equal(s.usageRecords.length, 3);
  assert.equal(o.getUsageSummary().totalCostUsd, 0.003);
  assert.equal(readFileSync(join(root, 'answer.txt'), 'utf8'), 'before\n');
});

test('Commander hybrid Markdown + drongo-clarification and prose-table fallback both pause cleanly with options', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-clarify-hybrid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.txt'), 'init\n');
  const gate = { id: 'ok', command: process.execPath, args: ['-e', 'process.exit(0)'] };

  // 1. Hybrid Markdown table + fenced drongo-clarification JSON block
  let workerCalled = 0;
  await using o1 = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'g1'),
    gates: [gate],
    executor: async i => {
      if (i.role === 'worker') {
        workerCalled++;
        return { ok: true, text: 'done' };
      }
      return {
        ok: true,
        text: [
          '## 推荐方向对比',
          '',
          '| 方案 | 特点 |',
          '| :--- | :--- |',
          '| **1. 方案 A** | 轻量快速 |',
          '| **2. 方案 B** | 功能全面 |',
          '',
          '```drongo-clarification',
          JSON.stringify({
            status: 'needs_clarification',
            summary: '请先选定实现方向',
            questions: [{
              id: 'dir',
              header: '方向',
              question: '你想优先落地哪一个方案？',
              options: [
                { id: 'a', label: '方案 A', description: '轻量快速', recommended: true },
                { id: 'b', label: '方案 B', description: '功能全面' }
              ],
              allowCustom: true
            }]
          }),
          '```'
        ].join('\n')
      };
    }
  });
  const r1 = o1.createRun({ intent: '推荐两个方案给我选', autoApprove: true }).run.id;
  const paused1 = await o1.waitForRun(r1);
  assert.equal(paused1.run.state, 'paused');
  assert.equal(workerCalled, 0, 'Worker must not run before clarification');
  assert.equal(paused1.pendingClarification?.questions.length, 1);
  assert.equal(paused1.pendingClarification?.questions[0].options.length, 2);
  const commanderProse1 = paused1.messages.find(m => m.role === 'commander')?.content ?? '';
  assert.match(commanderProse1, /推荐方向对比/);
  assert.doesNotMatch(commanderProse1, /drongo-clarification/, 'Raw JSON block must be stripped from chat prose');

  // 2. Prose-only GFM table with <br> cells + closing Chinese choice question (fallback extraction)
  await using o2 = await DrongoOrchestrator.open(root, {
    doctor,
    globalDir: join(root, 'g2'),
    gates: [gate],
    executor: async i => {
      if (i.role === 'worker') {
        workerCalled++;
        return { ok: true, text: 'done' };
      }
      return {
        ok: true,
        text: [
          '## 一、结合你口味的 4 个私服推荐',
          '',
          '| 推荐项目 | 特点 |',
          '| :--- | :--- |',
          '| **1. 冒险岛怀旧私服**<br>*(Cosmic / HeavenMS)* | 2D 横版刷图 |',
          '| **2. 仙境传说 RO**<br>*(rAthena)* | 极致刷宝 |',
          '| **3. 魔兽世界单人爽刷服**<br>*(AzerothCore)* | 副本开荒 |',
          '| **4. 国风武侠 H5 页游私服**<br>*(Java / Node.js)* | 浏览器直连 |',
          '',
          '你想先从哪一个方向开始落地？'
        ].join('\n')
      };
    }
  });
  const r2 = o2.createRun({ intent: '推荐几个私服方向', autoApprove: true }).run.id;
  const paused2 = await o2.waitForRun(r2);
  assert.equal(paused2.run.state, 'paused');
  assert.equal(workerCalled, 0);
  assert.deepEqual(
    paused2.pendingClarification?.questions[0].options.map(o => o.label),
    ['冒险岛怀旧私服', '仙境传说 RO', '魔兽世界单人爽刷服', '国风武侠 H5 页游私服']
  );
  assert.equal(paused2.pendingClarification?.questions[0].options[0].description, 'Cosmic / HeavenMS');
  assert.match(paused2.messages.find(m => m.role === 'commander')?.content ?? '', /冒险岛怀旧私服/);
});

test('budget helpers preserve source hunks, recent conversation and failing gate evidence', () => {
  const section = (path: string, body: string) => 'diff --git a/' + path + ' b/' + path + '\n--- a/' + path + '\n+++ b/' + path + '\n@@ -1 +1 @@\n' + body;
  const source = section('src/main.ts', '-old\n+fixed\n');
  const lock = section('package-lock.json', '+dependency\n'.repeat(80) + '-old\n');
  const dist = section('dist/app.js', '+compiled\n'.repeat(80));
  const raw = lock + source + dist;
  const compressed = distillDiff(raw);
  assert.deepEqual(compressed.omittedFiles, ['package-lock.json', 'dist/app.js']);
  assert.ok(compressed.diff.includes(source));
  assert.match(compressed.diff, /\[omitted generated\/lockfile diff: package-lock.json \(\+80\/-1 lines\)\]/);
  assert.doesNotMatch(compressed.diff, /compiled|dependency/);
  assert.equal(compressed.savedChars, raw.length - compressed.diff.length);
  const large = source + '@@ -2 +2 @@\n+' + 'x'.repeat(1000);
  const limited = distillDiff(large, 220);
  assert.ok(limited.diff.length <= 220 && limited.diff.includes(source));
  assert.match(limited.diff, /File stats:[\s\S]*diff truncated/);
  assert.doesNotMatch(limited.diff, /@@ -2/);
  assert.equal(limited.savedChars, large.length - limited.diff.length);

  const prior: BossChatMessage[] = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), createdAt: '', role: i % 2 ? 'commander' : 'user',
    content: i < 4 ? 'old ' + i + '\n' + 'detailed context '.repeat(80) : 'recent ' + i + '\nsecond line'
  }));
  const messages = [...prior, { ...prior[0], content: 'current request' }];
  const history = compactConversation(messages, 'current request', 800);
  assert.ok(history.text.length <= 800);
  for (const msg of prior.slice(-4)) assert.ok(history.text.includes(msg.role + ': ' + msg.content));
  assert.match(history.text, /- commander: old 3/);
  assert.doesNotMatch(history.text, /current request/);
  assert.equal(history.savedChars, prior.map(m => m.role + ': ' + m.content).join('\n').length - history.text.length);

  const gate = { gateId: 'test', passed: true, durationMs: 12, command: 'npm test', exitCode: 0, outputSnippet: 'passing log\n'.repeat(1000) };
  const results = [gate, { ...gate, passed: false, exitCode: 1, outputSnippet: gate.outputSnippet + '\x1b[31mError at parser.ts:2\x1b[0m' }];
  const gates = compressGateResults(results);
  assert.deepEqual(gates.summary[0], { gateId: 'test', passed: true, durationMs: 12 });
  const tail = gates.summary[1].outputSnippet!;
  assert.ok(tail.length <= 1500 && tail.endsWith('Error at parser.ts:2'));
  assert.ok(!tail.includes('\x1b'));
  assert.equal(gates.savedChars, JSON.stringify(results).length - JSON.stringify(gates.summary).length);
  const noisy = compressGateResults([{ ...gate, passed: false, outputSnippet: 'Assertion failed at parser.ts:2\n' + gate.outputSnippet }]);
  assert.match(noisy.summary[0].outputSnippet!, /parser.ts:2/);
  assert.equal(estimateTokens(5), 2);
});

test('complexity and live quota scores honor boundaries and configured pools', t => {
  assert.equal(classifyTaskComplexity('Fix a typo in README', ['a', 'b']), 'trivial');
  assert.equal(classifyTaskComplexity('Fix a typo in README', ['a', 'b', 'c']), 'standard');
  assert.equal(classifyTaskComplexity('Document database migration'), 'complex');
  assert.equal(classifyTaskComplexity('fix', Array(5).fill('a')), 'complex');
  assert.equal(classifyTaskComplexity('x'.repeat(601)), 'complex');
  assert.equal(classifyTaskComplexity('Add a search endpoint'), 'standard');
  const c = recommendConfig(project(t), doctor);
  const a = { ...c.profiles[0], id: 'a', poolId: 'first', costTier: 'subscription' as const };
  const b = { ...a, id: 'b', poolId: 'second', costTier: 'low' as const };
  c.profiles = [a, b];
  const quota: QuotaWindow = { id: 'weekly', poolId: 'first', provider: 'fixture', label: '', windowKind: 'weekly',
    unit: 'percent', observedAt: new Date().toISOString(), source: 'fixture', confidence: 'exact', remainingPct: 5 };
  assert.equal(route(c, 'worker').profile.id, 'a');
  assert.equal(route(c, 'worker', undefined, undefined, { quotas: [quota] }).profile.id, 'b');
  for (const ignored of [{ ...quota, stale: true }, { ...quota, resetsAt: '2000-01-01' }, { ...quota, remainingPct: 20 }]) {
    assert.equal(route(c, 'worker', undefined, undefined, { quotas: [ignored] }).profile.id, 'a');
  }
  assert.match(route(c, 'worker', undefined, undefined, { tokenProfile: 'eco' }).reason, /economy=/);
});

test('instruction preview retains empty layers while the prompt keeps static content before the mandate', t => {
  const root = project(t), engine = new InstructionEngine(root, join(root, 'global'));
  engine.write({ scope: 'project-shared', content: 'Project policy' });
  engine.write({ scope: 'project-role', key: 'worker', content: ' \n\t' });
  const manifest = engine.compile(recommendConfig(root, doctor).profiles[0], 'worker');
  assert.equal(manifest.layers.length, 6);
  assert.match(manifest.effectivePrompt, /Project policy[\s\S]*## Runtime Mandate/);
  assert.doesNotMatch(manifest.effectivePrompt, /## project-role/);
});

test('pins enforce text and path limits, including directory links', t => {
  const root = project(t), outside = project(t);
  writeFileSync(join(root, 'plain.txt'), 'abcdef\n'.repeat(2000));
  writeFileSync(join(root, 'binary'), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, '.env'), 'secret');
  writeFileSync(join(outside, 'key'), 'secret');
  symlinkSync(outside, join(root, 'linked'), 'junction');
  const pins = buildPinnedContext(root, ['linked/key', '../key', '.env', 'binary', 'missing', 'plain.txt'], forbidden, 200);
  assert.match(pins, /^Pinned context files:\n--- plain.txt ---\nabcdef/);
  assert.equal(pins.length, 200);
  assert.doesNotMatch(pins, /secret|binary|missing/);
  assert.ok(buildPinnedContext(root, ['plain.txt'], forbidden).length < 8100);
});

test('chat answers without worktrees, persists settings and savings and can continue as a build', async t => {
  const root = project(t);
  const roles: string[] = [];
  writeFileSync(join(root, 'notes.txt'), 'pinned note');
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => {
    roles.push(i.role);
    if (i.run.mode === 'chat') {
      assert.match(i.prompt, /pinned note/);
      if (i.run.intent === 'Follow up') assert.match(i.prompt, /commander: ## Answer/);
      writeFileSync(join(i.cwd, 'scratch.txt'), 'private');
      return { ok: true, text: '## Answer\n\nUse the queue.' };
    }
    return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"OK"}' : 'Plan: implement' };
  } });
  const create = t.mock.method(o.trees, 'create');
  assert.throws(() => o.createRun({ intent: 'q', contextFiles: Array(13).fill('file') }), /context files/);
  const first = await o.dispatch({ intent: 'How does it work?', mode: 'chat', contextFiles: ['notes.txt'] });
  assert.equal(create.mock.callCount(), 0);
  assert.deepEqual(roles, ['commander']);
  assert.deepEqual(first.steps.map(s => s.kind), ['plan']);
  assert.equal(first.run.state, 'succeeded', first.run.error);
  assert.equal(first.messages.at(-1)?.content, '## Answer\n\nUse the queue.');
  assert.equal(first.run.tokenProfile, 'balanced');
  assert.equal(first.run.tokenSavings?.skippedWorkerCalls, 1);
  assert.equal(first.run.tokenSavings?.skippedVerifierCalls, 1);
  assert.ok(first.run.tokenSavings!.savedInputTokens > 0);
  assert.equal(o.getUsageSummary().totalSavedTokens, first.run.tokenSavings!.savedInputTokens);
  assert.equal(o.getUsageSummary().skippedLlmCalls, 2);
  assert.equal(existsSync(join(root, 'scratch.txt')), false);
  o.continueRun(first.run.id, { message: 'Follow up' });
  const next = await o.waitForRun(first.run.id);
  assert.equal(next.run.state, 'succeeded', next.run.error);
  assert.equal(next.run.mode, 'chat');
  assert.deepEqual(next.run.contextFiles, ['notes.txt']);
  assert.equal(create.mock.callCount(), 0);
  o.continueRun(first.run.id, { message: 'Implement it', mode: 'build', tokenProfile: 'eco', contextFiles: [], autoApprove: true });
  const built = await o.waitForRun(first.run.id);
  assert.equal(built.run.state, 'succeeded', built.run.error);
  assert.ok(built.delivery?.gatePassed);
  assert.equal(built.run.tokenProfile, 'eco');
  assert.deepEqual(built.run.contextFiles, []);
  assert.deepEqual(roles, ['commander', 'commander', 'commander', 'worker', 'verifier']);
  assert.deepEqual(built.run.tokenSavings, o.store.context(first.run.id).tokenSavings);
});

test('auto recognizes explicit fenced and JSON answers while build treats them as plans', async t => {
  const root = project(t);
  const answer = 'A queue preserves **order**.';
  const texts = ['~~~drongo-direct\n' + answer + '\n~~~', JSON.stringify({ status: 'direct_answer', answer })];
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => ({
    ok: true, text: texts[Number(i.run.intent)]
  }) });
  for (const intent of ['0', '1']) {
    const s = await o.dispatch({ intent, dryRun: true });
    assert.equal(s.run.state, 'succeeded', s.run.error);
    assert.deepEqual(s.attempts.map(a => a.stepId), [s.steps[0].id]);
    assert.equal(s.messages.at(-1)?.content, answer);
    assert.equal(s.run.tokenSavings?.skippedWorkerCalls, 1);
  }
  assert.equal((await o.dispatch({ intent: '0', mode: 'build', dryRun: true })).run.state, 'awaiting_approval');
});

test('Eco skips only the failed host review and resumes workers with both feedback deltas', async t => {
  const totals: number[] = [];
  const requirement = 'Keep the revised label accessible';
  for (const profile of ['max', 'eco'] as const) {
    const root = project(t);
    writeFileSync(join(root, 'notes.txt'), 'The visible label is Save.');
    writeFileSync(join(root, '.env'), 'SENSITIVE_KEY');
    git(root, ['init', '-q']);
    writeFileSync(join(root, '.git/private'), 'SENSITIVE_KEY');
    git(root, ['add', 'notes.txt']);
    git(root, ['commit', '-qm', 'baseline']);
    const workers: string[] = [];
    const reviews: number[] = [];
    let input = 0;
    const plan = 'Update the settings button label, preserve keyboard navigation and verify the rendered label.\n' +
      'Inspect the existing template and tests before changing any user-facing text.';
    await using o = await DrongoOrchestrator.open(root, {
      ...workflowFixture(t, root),
      gates: [{ id: 'label', command: process.execPath, args: ['-e',
        'const ok=require("fs").readFileSync("label.txt","utf8") === "Save"; console.log(ok ? "PASS settings label" : "Expected Save"); process.exit(ok ? 0 : 1)'] }],
      executor: async i => {
        input += estimateTokens(i.prompt.length + (i.instructions?.length ?? 0));
        assert.doesNotMatch(i.prompt, /SENSITIVE_KEY|--- \.env|--- \.git\//);
        if (i.role === 'commander') {
          assert.match(i.prompt, /The visible label is Save/);
          assert.equal(i.profile.reasoningEffort, 'high');
          return { ok: true, text: plan };
        }
        assert.equal(i.profile.reasoningEffort, profile === 'eco' ? 'medium' : 'high');
        if (i.role === 'worker') {
          workers.push(i.prompt);
          if (workers.length === 1) assert.match(i.prompt, /The visible label is Save/);
          else assert.equal(i.sessionRef, 'label-session');
          writeFileSync(join(i.cwd, 'label.txt'), workers.length === 1 ? 'Wrong' : 'Save');
          mkdirSync(join(i.cwd, 'dist'), { recursive: true });
          writeFileSync(join(i.cwd, 'dist/labels.js'), 'export const labels = ' + JSON.stringify(
            Array.from({ length: 36 }, (_, n) => ({ id: n, text: 'Save settings' }))) + ';\n');
          return { ok: true, text: 'Updated label', sessionRef: 'label-session' };
        }
        reviews.push(workers.length);
        if (profile === 'eco') assert.doesNotMatch(i.prompt, /export const labels|PASS settings label/);
        return { ok: true, text: '{"decision":"PASS","summary":"Checked label"}' };
      }
    });
    o.saveConfig({ ...o.config, profiles: o.config.profiles.map(p => ({ ...p, reasoningEffort: 'high' })) });
    const first = await o.dispatch({ intent: 'Change button text to Save', mode: 'build', tokenProfile: profile,
      contextFiles: ['notes.txt', '.env', '.git/private'], autoApprove: true });
    assert.equal(first.run.state, 'succeeded', first.run.error);
    assert.deepEqual(first.verdicts.map(v => v.decision), ['REJECT', 'PASS']);
    assert.equal(first.verdicts[0].gateResults[0].passed, false);
    if (profile === 'eco') {
      assert.deepEqual(first.steps.map(s => s.kind), ['plan', 'work', 'gate', 'work', 'gate', 'verify']);
      assert.equal(first.verdicts[0].reviewerProfileId, 'host-gate-fast-fail');
      assert.equal(first.verdicts[0].stepId, first.steps[2].id);
      assert.ok(first.run.tokenSavings!.savedInputTokens > 0);
      assert.equal(first.run.tokenSavings!.skippedVerifierCalls, 1);
      assert.doesNotMatch(workers[1], /Inspect the existing template|Pinned context files/);
      assert.match(workers[1], /Expected Save/);
    }
    o.deliverRun(first.run.id, { action: 'rework', feedback: requirement });
    const revised = await o.waitForRun(first.run.id);
    assert.equal(revised.run.state, 'succeeded', revised.run.error);
    assert.ok(workers[2].includes(requirement));
    assert.deepEqual(reviews, profile === 'eco' ? [2, 3] : [1, 2, 3]);
    if (profile === 'eco') {
      assert.ok(workers[2].length < workers[0].length / 2);
      assert.equal(revised.run.tokenSavings!.deltaResumes, 2);
      assert.ok(revised.run.tokenSavings!.distilledDiffChars > 0);
      assert.equal(o.getUsageSummary().skippedLlmCalls, 1);
    }
    totals.push(input);
  }
  const [baseline, eco] = totals;
  t.diagnostic('Repair + user rework, estimated input tokens (full system and task prompts): Max ' + baseline + ', Eco ' + eco +
    ', reduction ' + ((1 - eco / baseline) * 100).toFixed(1) + '%');
  assert.ok(eco <= baseline * 0.6, 'Expected at least a 40% reduction on this fixture');
});

test('balanced session retries keep the active user requirement alongside verifier feedback', async t => {
  const root = project(t);
  const prompts: string[] = [];
  const requirement = 'Use the supplied title';
  const feedback = 'Preserve the final period';
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => {
    if (i.role === 'commander') return { ok: true, text: 'Original plan: update the title.' };
    assert.equal(i.profile.reasoningEffort, 'low');
    if (i.role === 'worker') {
      prompts.push(i.prompt);
      if (prompts.length > 1) assert.equal(i.sessionRef, 'title-session');
      return { ok: true, text: 'Updated', sessionRef: 'title-session' };
    }
    if (prompts.length > 1) assert.match(i.prompt, /Use the supplied title/);
    return { ok: true, text: JSON.stringify({ decision: prompts.length === 2 ? 'REJECT' : 'PASS', summary: feedback }) };
  } });
  o.saveConfig({ ...o.config, profiles: o.config.profiles.map(p => ({ ...p, reasoningEffort: 'xhigh' })) });
  const original = await o.dispatch({ intent: 'Change button text', autoApprove: true, dryRun: true });
  o.deliverRun(original.run.id, { action: 'rework', feedback: requirement });
  const done = await o.waitForRun(original.run.id);
  assert.equal(done.run.state, 'succeeded', done.run.error);
  assert.ok(prompts[2].includes(requirement) && prompts[2].includes(feedback));
  assert.doesNotMatch(prompts[2], /Original plan/);
  assert.equal(done.run.tokenSavings?.deltaResumes, 2);
});

test('an explicit question takes one Commander call and measures less input than the full harness', async t => {
  const root = project(t);
  const costs = { chat: 0, build: 0 };
  const calls = { chat: 0, build: 0 };
  const intent = 'Explain how the queue handles jobs submitted while another job is running.';
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => {
    const mode = i.run.mode === 'chat' ? 'chat' : 'build';
    costs[mode] += estimateTokens(i.prompt.length + (i.instructions?.length ?? 0));
    calls[mode]++;
    return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"Answered"}' :
      mode === 'chat' ? 'Jobs wait in submission order.' : 'Inspect the queue and explain the ordering.' };
  } });
  for (const mode of ['build', 'chat'] as const) {
    const s = await o.dispatch({ intent, mode, tokenProfile: mode === 'build' ? 'max' : 'balanced', dryRun: true, autoApprove: true });
    assert.equal(s.run.state, 'succeeded', s.run.error);
  }
  assert.deepEqual(calls, { build: 3, chat: 1 });
  assert.ok(costs.chat < costs.build * 0.6);
  t.diagnostic('Q&A estimated input tokens, full harness ' + costs.build + ', chat ' + costs.chat + ', reduction ' +
    ((1 - costs.chat / costs.build) * 100).toFixed(1) + '%');
});

test('host scout canonicalizes the root and filters every source of repository evidence', t => {
  const root = project(t), outside = project(t);
  const alias = join(outside, 'alias');
  symlinkSync(realpathSync.native(root), alias, 'junction');
  mkdirSync(join(root, 'src', 'queue'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['apps/*'], scripts: { test: 'secret-command' } }));
  writeFileSync(join(root, 'src/queue/jobs.ts'), 'export async function scheduleJob() {\n}\n');
  writeFileSync(join(root, '调度器.py'), 'def enqueue():\n    pass\n');
  writeFileSync(join(root, 'queue.bin'), Buffer.from([0, 1, 2]));
  for (const dir of ['private', 'dist', 'build', 'release', 'coverage', 'node_modules', '.drongo']) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'queue-hidden.ts'), 'export class Hidden {}');
  }
  writeFileSync(join(root, '.env.queue'), 'export const Hidden = 1');
  git(root, ['init', '-q']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'seed']);
  symlinkSync(outside, join(root, 'queue-link'), 'junction');
  writeFileSync(join(outside, 'queue-outside.ts'), 'export class Hidden {}');
  const brief = buildRepoBrief(alias, 'Update queue and 调度器', ['private/**']);
  assert.deepEqual(brief, buildRepoBrief(realpathSync.native(root), 'Update queue and 调度器', ['private/**']));
  assert.match(brief.text, /4 files/);
  assert.match(brief.text, /src\/queue\//);
  assert.match(brief.text, /workspaces: apps\/\*.*scripts: test/);
  assert.match(brief.text, /Recent files: .*jobs\.ts/);
  assert.match(brief.text, /export async function scheduleJob/);
  assert.match(brief.text, /def enqueue/);
  assert.deepEqual(brief.matchedFiles.sort(), ['src/queue/jobs.ts', '调度器.py']);
  assert.doesNotMatch(brief.text, /private|Hidden|hidden|secret-command|\.env|\.git|queue-link|queue-outside/);
  assert.equal(brief.savedTokenEstimate, 1200);
  assert.equal(buildRepoBrief(root, 'queue', [], 41).text.length, 41);
});

test('Ultra quota nudges use fresh windows, respect exclusions, and keep explicit verifier independence strict', t => {
  const c = recommendConfig(project(t), doctor);
  const a = { ...c.profiles[0], id: 'a', poolId: 'first' };
  const b = { ...a, id: 'b', adapter: 'antigravity' as const, poolId: 'second' };
  c.profiles = [a, b];
  const window: QuotaWindow = { id: 'q', poolId: 'second', provider: 'fixture', label: '', unit: 'percent',
    windowKind: '5h', observedAt: new Date().toISOString(), source: 'fixture', confidence: 'exact' };
  const score = (remainingPct: number, stale = false) => route(c, 'worker', undefined, undefined, {
    tokenProfile: 'ultra', excludeProfileIds: [a.id], preferDifferentFrom: a, quotas: [{ ...window, remainingPct, stale }]
  }).reason;
  assert.match(score(5), /quota=-18/);
  assert.match(score(19), /quota=-6/);
  assert.doesNotMatch(score(19), /spread=/);
  assert.match(score(20), /spread=4/);
  assert.match(score(70), /quota=4/);
  assert.doesNotMatch(score(70, true), /quota=/);
  c.profiles = [a, { ...a, id: 'alias' }];
  assert.equal(route(c, 'verifier', undefined, a, { forceCrossModel: true }).profile.id, a.id);
  c.features.crossModelReview = true;
  assert.throws(() => route(c, 'verifier', undefined, a, { forceCrossModel: true }), /No eligible verifier/);
});

test('project memory is cold-readable, FIFO bounded, deduplicated and editable through instructions', t => {
  const root = project(t);
  assert.equal(readProjectMemory(root), '');
  assert.ok(!existsSync(join(root, '.drongo')));
  const engine = new InstructionEngine(root, join(root, 'global'));
  const node = engine.list([]).find(n => n.scope === 'project-memory')!;
  assert.equal(node.readOnly, false);
  assert.equal(node.exists, false);
  engine.write({ scope: 'project-memory', content: '- first\n' });
  recordProjectMemory(root, ['first', 'second', 'second', '\n third ']);
  assert.equal(readProjectMemory(root), '- first\n- second\n- third');
  assert.equal(readProjectMemory(root, 12), '- first');
  recordProjectMemory(root, ['fourth'], 20);
  assert.equal(engine.read('project-memory').content, '- third\n- fourth\n');
  assert.ok(!existsSync(join(root, 'AGENTS.md')) && !existsSync(join(root, 'CLAUDE.md')));
  const linked = project(t), outside = project(t);
  symlinkSync(outside, join(linked, '.drongo'), 'junction');
  assert.equal(readProjectMemory(linked), '');
  assert.throws(() => recordProjectMemory(linked, ['escape']), /link/i);
  assert.ok(!existsSync(join(outside, 'memory.md')));
});

test('quota relay keeps the step, records both attempts, and cools the pool across roles', async t => {
  const root = project(t);
  const calls: AttemptInput[] = [];
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root),
    gates: [{ id: 'check', command: process.execPath, args: ['-e', ''] }],
    executor: async i => {
      calls.push(i);
      if (i.role === 'worker' && i.profile.id === 'codex') {
        writeFileSync(join(i.cwd, 'partial.txt'), 'partial progress');
        return { ok: false, text: "You've hit your usage limit (429)", sessionRef: 'codex-only' };
      }
      if (i.role === 'worker') assert.equal(readFileSync(join(i.cwd, 'partial.txt'), 'utf8'), 'partial progress');
      return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS"}' : 'Proceed' };
    } });
  const codex = { ...o.config.profiles[0], name: 'codex' };
  o.saveConfig({ ...o.config, profiles: [{ ...codex, specialties: ['backend'] },
    { ...codex, id: 'antigravity', name: 'Antigravity Pro', adapter: 'antigravity', specialties: [] }] });
  const s = await o.dispatch({ intent: 'Implement the queue', autoApprove: true });
  assert.equal(s.run.state, 'succeeded', s.run.error);
  assert.deepEqual(calls.map(i => i.profile.id), ['codex', 'codex', 'antigravity', 'antigravity']);
  const [, first, second] = calls;
  assert.equal(realpathSync.native(first.cwd), realpathSync.native(second.cwd));
  assert.equal(first.prompt, second.prompt);
  assert.equal(second.sessionRef, undefined);
  const work = s.steps.filter(step => step.kind === 'work');
  assert.equal(work.length, 1);
  assert.equal(work[0].assignedProfileId, 'antigravity');
  assert.equal(work[0].failoverFrom, 'codex');
  assert.deepEqual(s.attempts.filter(a => a.stepId === work[0].id).map(a => [a.ordinal, a.outcome]), [[1, 'failed'], [2, 'succeeded']]);
  assert.ok(s.events.some(e => e.stepId === work[0].id && e.kind === 'step.started' && e.payload.failoverFrom === 'codex' && e.payload.profile === 'Antigravity Pro'));
  assert.equal(s.run.tokenSavings?.quotaFailovers, 1);
  assert.equal(o.getUsageSummary().totalQuotaFailovers, 1);
  assert.ok(isQuotaExhaustedError('RESOURCE HAS BEEN EXHAUSTED'));
  assert.ok(!isQuotaExhaustedError('Unexpected syntax error'));
});

test('Ultra skips rejected host candidates, raises effort and reviews the repaired patch across subscriptions', async t => {
  const root = project(t);
  writeFileSync(join(root, 'queue.ts'), 'export class Queue {}\n');
  writeFileSync(join(root, 'queue-private.ts'), 'export class PrivateQueue {}\n');
  recordProjectMemory(root, ['Use FIFO ordering']);
  const calls: { role: string; id: string; effort?: string; prompt: string }[] = [];
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root),
    gates: [{ id: 'queue-behavior', command: process.execPath, args: ['-e', 'process.exit(require("fs").existsSync("fixed.txt") ? 0 : 1)'] }],
    executor: async i => {
      calls.push({ role: i.role, id: i.profile.id, effort: i.profile.reasoningEffort, prompt: i.prompt });
      if (i.role === 'worker' && i.run.reworkRound) writeFileSync(join(i.cwd, 'fixed.txt'), 'fixed');
      return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS"}' : 'Implement the queue' };
    } });
  const codex = o.config.profiles[0];
  o.saveConfig({ ...o.config, features: { ...o.config.features, tokenProfile: 'ultra', crossModelReview: false },
    profiles: [codex, { ...codex, id: 'other', name: 'Second subscription', adapter: 'antigravity' }] });
  o.writeInstruction({ scope: 'project-role', key: 'worker',
    content: '\x60\x60\x60drongo-permissions\n{"forbiddenPaths":["queue-private.ts"]}\n\x60\x60\x60' });
  const s = await o.dispatch({ intent: 'Implement the queue', mode: 'build', autoApprove: true });
  assert.equal(s.run.state, 'succeeded', s.run.error);
  assert.deepEqual(calls.map(c => [c.role, c.id]), [['commander', 'codex'], ['worker', 'other'], ['worker', 'other'], ['verifier', 'codex']]);
  assert.deepEqual(calls.filter(c => c.role === 'worker').map(c => c.effort), ['medium', 'high']);
  assert.deepEqual(s.steps.filter(s => s.kind === 'work').map(s => s.escalatedEffort), [undefined, 'high']);
  for (const call of calls.slice(0, 2)) {
    assert.match(call.prompt, /export class Queue/);
    assert.match(call.prompt, /Use FIFO ordering/);
    assert.doesNotMatch(call.prompt, /PrivateQueue|queue-private\.ts/);
  }
  assert.doesNotMatch(calls[2].prompt, /Repository \(/);
  assert.match(calls[3].prompt, /adversarial senior reviewer.*regressions.*security flaws/);
  assert.deepEqual(s.verdicts.map(v => v.decision), ['REJECT', 'PASS']);
  assert.equal(s.verdicts[0].reviewerProfileId, 'host-gate-fast-fail');
  const savings = s.run.tokenSavings!;
  assert.equal(savings.skippedVerifierCalls, 1);
  assert.equal(savings.repoMapBriefs, 1);
  assert.ok(savings.savedInputTokens >= 1200);
  assert.equal(savings.effortEscalations, 1);
  assert.equal(savings.crossModelReviews, 1);
  assert.match(readProjectMemory(root), /Passed gates: queue-behavior[\s\S]*fixed\.txt/);
});

test('Ultra with a single enabled profile escalates through xhigh and delivers', async t => {
  const root = project(t);
  const efforts: (string | undefined)[] = [];
  await using o = await DrongoOrchestrator.open(root, { ...workflowFixture(t, root), executor: async i => {
    if (i.role === 'worker') {
      efforts.push(i.profile.reasoningEffort);
      return { ok: efforts.length === 3, text: 'worker check' };
    }
    return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS"}' : 'Plan' };
  } });
  const s = await o.dispatch({ intent: 'Fix a typo', tokenProfile: 'ultra', dryRun: true, autoApprove: true });
  assert.equal(s.run.state, 'succeeded', s.run.error);
  assert.deepEqual(efforts, ['low', 'high', 'xhigh']);
  assert.equal(s.run.tokenSavings?.skippedVerifierCalls, 2);
  assert.equal(s.run.tokenSavings?.effortEscalations, 2);
  assert.equal(s.run.tokenSavings?.crossModelReviews ?? 0, 0);
  assert.equal(s.verdicts.at(-1)?.reviewerProfileId, 'codex');
});

test('HTTP 429 relays stop after two retries and cooled subscriptions become eligible after five minutes', async t => {
  const root = project(t);
  const models: string[] = [];
  let limited = true;
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    models.push(JSON.parse(Buffer.concat(body).toString()).model);
    if (limited) { res.writeHead(429).end(); return; }
    res.end(JSON.stringify({ choices: [{ message: { content: 'Answer' } }] }));
  });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  t.after(() => server.close());
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) =>
    String(url).startsWith(endpoint + '/') ? request(url, init) : Promise.resolve(new Response(null, { status: 404 })));
  await using o = await DrongoOrchestrator.open(root, { doctor, globalDir: join(root, 'global'),
    quotaProbe: { codexSessionsDir: join(root, 'sessions'), skipOpenUsage: true } });
  const profiles = ['a', 'b', 'c', 'd'].map(id => ({
    ...o.config.profiles[0], id, name: id, adapter: 'openai-http' as const, model: id, poolId: id, endpoint
  }));
  o.saveConfig({ ...o.config, profiles, defaultCommanderId: 'a', defaultVerifierId: 'a' });
  const ask = () => o.dispatch({ intent: 'Explain the queue', mode: 'chat' });
  const failed = await ask();
  assert.equal(failed.run.state, 'failed');
  assert.match(failed.run.error!, /HTTP 429/);
  assert.equal(failed.steps.length, 1);
  assert.equal(failed.run.tokenSavings?.quotaFailovers, 2);
  assert.deepEqual(models, ['a', 'b', 'c']);
  limited = false;
  assert.equal((await ask()).run.state, 'succeeded');
  assert.equal(models.at(-1), 'd');
  const expired = Date.now() + 300_001;
  t.mock.method(Date, 'now', () => expired);
  assert.equal((await ask()).run.state, 'succeeded');
  assert.equal(models.at(-1), 'a');
  assert.equal(o.getUsageSummary().totalQuotaFailovers, 2);
});
