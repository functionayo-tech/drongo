import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorReport } from '@drongo/protocol';
import { git } from '@drongo/runtime';
import { adapters, type AttemptInput } from '@drongo/adapters';
import { DrongoOrchestrator, InstructionEngine, recommendConfig, route, Store } from './index.js';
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
function workflowFixture(t: TestContext, root: string) {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  return { doctor, globalDir: join(root, 'global'), quotaProbe: { codexSessionsDir: join(root, 'sessions'), skipOpenUsage: true } };
}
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
