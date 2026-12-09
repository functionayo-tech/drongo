import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { request } from 'node:http';
import type { BootstrapResponse, InstructionFileResponse, PreviewInstructionsResponse, QuotaWindow, RunDetailSnapshot, VerifyAgentResponse } from '@drongo/protocol';
import { DrongoOrchestrator, ProjectRegistry, Store } from '@drongo/core';
import { startServer } from './server.js';
test('Studio HTTP API, CSRF, Host, SPA and SSE replay/live events', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-api-'));
  const o = await DrongoOrchestrator.open(root, {
    quotaProbe: { codexSessionsDir: join(root, 'sessions') },
    globalDir: join(root, 'global'),
    doctor: {
      platform: 'test',
      nodeVersion: process.version,
      sqliteReady: true,
      checkedAt: 'now',
      tools: [{
        adapter: 'codex',
        detected: true,
        label: 'fixture',
        authHint: 'unknown',
        executablePath: process.execPath
      }],
      warnings: []
    }
  });
  const server = await startServer(o, 0);
  t.after(async () => {
    await server.close();
    await o.close();
    rmSync(root, {
      recursive: true,
      force: true
    });
  });
  const get = (path: string, init?: RequestInit) => fetch(server.url + path, init);
  assert.deepEqual(await (await get('/api/health')).json(), {
    ok: true
  });
  const badHost = await new Promise<number | undefined>((ok, fail) => {
    const req = request(server.url + '/api/bootstrap', {
      headers: {
        Host: 'outside.example'
      }
    }, res => {
      res.resume();
      ok(res.statusCode);
    });
    req.on('error', fail);
    req.end();
  });
  assert.equal(badHost, 403);
  const boot = (await (await get('/api/bootstrap')).json()) as BootstrapResponse;
  assert.equal(boot.projectRoot, realpathSync.native(root));
  assert.ok(boot.csrfToken.length >= 32);
  const headers = {
    'x-drongo-csrf': boot.csrfToken,
    'content-type': 'application/json'
  };
  assert.equal((await get('/api/quotas/refresh', { method: 'POST' })).status, 403);
  assert.equal((await get('/api/preferences', { method: 'PUT', body: JSON.stringify({ theme: 'light' }) })).status, 403);
  const savedPrefsRes = await get('/api/preferences', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ theme: 'light', locale: 'zh', usagePlacement: 'header', showContextStrip: true })
  });
  assert.equal(savedPrefsRes.status, 200);
  assert.deepEqual(await savedPrefsRes.json(), {
    theme: 'light',
    locale: 'zh',
    usagePlacement: 'header',
    showContextStrip: true
  });
  assert.deepEqual(((await (await get('/api/bootstrap')).json()) as BootstrapResponse).preferences, {
    theme: 'light',
    locale: 'zh',
    usagePlacement: 'header',
    showContextStrip: true
  });
  mkdirSync(join(root, 'sessions'));
  writeFileSync(join(root, 'sessions', 'new.jsonl'), JSON.stringify({ payload: { type: 'token_count',
    rate_limits: { primary: { used_percent: 23, resets_at: Date.now() / 1000 + 600 } }
  } }));
  const refreshed = await get('/api/quotas/refresh', { method: 'POST', headers });
  assert.equal(refreshed.status, 200);
  assert.equal(((await refreshed.json()) as QuotaWindow[])[0].remainingPct, 77);
  assert.equal(((await (await get('/api/bootstrap')).json()) as BootstrapResponse).quotas[0].remainingPct, 77);
  assert.equal((await get('/api/runs', {
    method: 'POST',
    body: '{}'
  })).status, 403);
  const put = await get('/api/instructions/file', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      scope: 'project-shared',
      content: 'Project rule'
    })
  });
  assert.equal(((await put.json()) as InstructionFileResponse).content, 'Project rule');
  assert.equal(((await (await get('/api/instructions/file?scope=project-shared')).json()) as InstructionFileResponse).content, 'Project rule');
  const preview = (await (await get('/api/instructions/preview?profileId=codex&role=worker')).json()) as PreviewInstructionsResponse;
  assert.match(preview.manifest.effectivePrompt, /Project rule/);
  const verify = await get('/api/agents/codex/verify', {
    method: 'POST',
    headers,
    body: '{"role":"worker","live":false}'
  });
  assert.equal(((await verify.json()) as VerifyAgentResponse).report.grade, 'degraded');
  assert.match(await (await get('/nested/studio')).text(), /<html/i);
  assert.equal((await get('/api/missing')).status, 404);
  assert.equal((await get('/api/runs/missing')).status, 404);
  const created = (await (await get('/api/runs', {
    method: 'POST',
    headers,
    body: '{"intent":"Exercise lifecycle","dryRun":true}'
  })).json()) as RunDetailSnapshot;
  const id = created.run.id,
    base = '/api/runs/' + id;
  await o.waitForRun(id);
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const sse = await get(base + '/events', {
    headers: {
      'Last-Event-ID': String(created.events[0].seq)
    },
    signal: ctrl.signal
  });
  assert.match(sse.headers.get('content-type')!, /event-stream/);
  const reader = sse.body!.getReader(),
    decoder = new TextDecoder();
  let wire = '';
  async function until(fragment: string) {
    while (!wire.includes(fragment)) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      wire += decoder.decode(chunk.value, {
        stream: true
      });
    }
  }
  await until('awaiting_approval');
  assert.doesNotMatch(wire, new RegExp('^id: ' + created.events[0].seq + '$', 'm'));
  await t.test('POST edit-prompt requires CSRF and replaces the last prompt in the same run', async () => {
    const prompt = 'Revise the original task and verify the updated goal through the API';
    const path = base + '/edit-prompt';
    const body = JSON.stringify({ prompt: '  ' + prompt + ' ', autoApprove: false });
    assert.equal((await get(path, { method: 'POST', body })).status, 403);
    assert.equal((await get(path, { method: 'POST', headers, body: '{"prompt":" "}' })).status, 400);
    assert.equal((await get('/api/runs/missing/edit-prompt', { method: 'POST', headers, body })).status, 404);
    const res = await get(path, { method: 'POST', headers, body });
    assert.equal(res.status, 200);
    const edited = await res.json() as RunDetailSnapshot;
    assert.equal(edited.run.id, id);
    assert.equal(edited.run.intent, prompt);
    assert.equal(edited.run.mandate.goal, prompt);
    assert.equal(edited.run.title, prompt.slice(0, 60));
    assert.deepEqual(edited.messages.map(m => [m.id, m.role, m.content]), [[created.messages[0].id, 'user', prompt]]);
    await until('id: ' + edited.events.at(-1)!.seq + '\n');
    assert.equal((await o.waitForRun(id)).run.state, 'awaiting_approval');
  });
  assert.equal((await get(base + '/approve', {
    method: 'POST',
    headers
  })).status, 200);
  await until('delivery.ready');
  ctrl.abort();
  const ids = [...wire.matchAll(/^id: (\d+)$/gm)].map(m => Number(m[1]));
  assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b));
  const result = (await (await get(base)).json()) as RunDetailSnapshot;
  assert.equal(result.run.state, 'succeeded');
  assert.ok(result.steps.some(s => (s.contextUsedTokens ?? 0) > 0 && (s.contextLimitTokens ?? 0) >= 128000));
  assert.ok(result.attempts.some(a => (a.contextUsedTokens ?? 0) > 0 && (a.contextLimitTokens ?? 0) >= 128000));
  assert.ok(boot.quotas.length >= 1);
  assert.equal(((await (await get(base + '/deliver', {
    method: 'POST',
    headers,
    body: '{"action":"keep-branch"}'
  })).json()) as RunDetailSnapshot).delivery?.deliveredAction, 'kept-branch');

  // Verify strict multi-project isolation
  const secondRoot = mkdtempSync(join(tmpdir(), 'drongo-api-second-'));
  t.after(() => rmSync(secondRoot, { recursive: true, force: true }));
  const switched = (await (await get('/api/projects', {
    method: 'POST',
    headers,
    body: JSON.stringify({ rootPath: secondRoot, name: 'second-project' })
  })).json()) as BootstrapResponse;
  assert.equal(switched.projects.length, 2);
  assert.equal(switched.runs.length, 0);
  assert.equal(switched.chatMessages.length, 0);

  const backToFirst = (await (await get('/api/projects/' + encodeURIComponent(boot.projectId) + '/activate', {
    method: 'POST',
    headers
  })).json()) as BootstrapResponse;
  assert.equal(backToFirst.projectId, boot.projectId);
  assert.equal(backToFirst.runs.length, 1);

  // Verify run archive / unarchive
  const archived = (await (await get(base + '/archive', {
    method: 'POST',
    headers,
    body: '{"archived":true}'
  })).json()) as RunDetailSnapshot;
  assert.equal(archived.run.archived, true);
  const unarchived = (await (await get(base + '/archive', {
    method: 'POST',
    headers,
    body: '{"archived":false}'
  })).json()) as RunDetailSnapshot;
  assert.equal(unarchived.run.archived, false);

  // Verify project rename & removal (without touching disk directory)
  const renamed = (await (await get('/api/projects/' + encodeURIComponent(switched.projectId), {
    method: 'PATCH',
    headers,
    body: '{"name":"renamed-second"}'
  })).json()) as BootstrapResponse;
  assert.equal(renamed.projects.find(p => p.id === switched.projectId)?.name, 'renamed-second');
  const removed = (await (await get('/api/projects/' + encodeURIComponent(switched.projectId), {
    method: 'DELETE',
    headers
  })).json()) as BootstrapResponse;
  assert.equal(removed.projects.length, 1);
  assert.equal(removed.projectId, boot.projectId);
});

test('clarification and follow-up POSTs require CSRF and resume the same run', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-api-turns-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let plans = 0;
  await using o = await DrongoOrchestrator.open(root, {
    globalDir: join(root, 'config'), quotaProbe: { skipOpenUsage: true, codexSessionsDir: join(root, 'sessions') },
    doctor: { platform: 'test', nodeVersion: process.version, sqliteReady: true, checkedAt: 'now', tools: [], warnings: [] },
    executor: async i => {
      if (i.role === 'commander' && ++plans === 1) return { ok: true, text: '{"status":"needs_clarification","questions":[{"question":"Which color?","options":[]}]}' };
      return { ok: true, text: i.role === 'verifier' ? '{"decision":"PASS","summary":"OK"}' : 'Plan: implement' };
    }
  });
  const server = await startServer(o, 0);
  try {
    const boot = await (await fetch(server.url + '/api/bootstrap')).json() as BootstrapResponse;
    const post = (path: string, body: object, csrf = true) => fetch(server.url + path, { method: 'POST',
      headers: csrf ? { 'x-drongo-csrf': boot.csrfToken } : {}, body: JSON.stringify(body) });
    const created = await (await post('/api/runs', { intent: 'Choose a theme', dryRun: true })).json() as RunDetailSnapshot;
    const id = created.run.id;
    const base = '/api/runs/' + id;
    await o.waitForRun(id);
    const paused = await (await fetch(server.url + base)).json() as RunDetailSnapshot;
    const answer = { clarificationId: paused.pendingClarification!.id, skip: true, autoApprove: true };
    assert.equal((await post(base + '/clarify', answer, false)).status, 403);
    assert.equal((await post(base + '/clarify', { clarificationId: answer.clarificationId })).status, 400);
    const resumed = await post(base + '/clarify', answer);
    assert.equal(resumed.status, 200);
    const plan = await resumed.json() as RunDetailSnapshot;
    assert.equal(plan.run.state, 'planning');
    assert.match(plan.messages.at(-1)!.content, /skip/i);
    const done = await o.waitForRun(id);
    assert.equal(done.run.state, 'succeeded', done.run.error);
    const followup = { message: 'Add a dark theme', autoApprove: true };
    assert.equal((await post(base + '/messages', followup, false)).status, 403);
    const next = await post(base + '/messages', followup);
    assert.equal(next.status, 200);
    const snapshot = await next.json() as RunDetailSnapshot;
    assert.equal(snapshot.run.id, id);
    assert.deepEqual(snapshot.messages.slice(0, -1), done.messages);
    assert.equal(snapshot.messages.at(-1)?.content, followup.message);
    assert.equal((await o.waitForRun(id)).run.state, 'succeeded');
  } finally { await server.close(); }
});

test('cold bootstrap reads unloaded project counts without opening an orchestrator or creating database files', async t => {
  const requestServer = fetch;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  const root = mkdtempSync(join(tmpdir(), 'drongo-cold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'A'), b = join(root, 'B'), empty = join(root, 'Empty'), corrupt = join(root, 'Corrupt');
  for (const dir of [a, b, empty, corrupt]) mkdirSync(dir);
  const globalDir = join(root, 'config');
  const options = { globalDir, doctor: { platform: 'test', nodeVersion: process.version, sqliteReady: true,
    checkedAt: 'now', tools: [], warnings: [] }, quotaProbe: { skipOpenUsage: true } };
  const registry = new ProjectRegistry(globalDir);
  const entry = registry.register(a);
  registry.register(empty);
  registry.register(corrupt);
  mkdirSync(join(corrupt, '.drongo/runtime'), { recursive: true });
  writeFileSync(join(corrupt, '.drongo/runtime/drongo.sqlite'), 'broken database');
  {
    await using first = await DrongoOrchestrator.open(a, options);
    assert.equal((await first.dispatch({ intent: 'Pending', dryRun: true })).run.state, 'awaiting_approval');
    assert.equal((await first.dispatch({ intent: 'Done', autoApprove: true, dryRun: true })).run.state, 'succeeded');
    assert.deepEqual(Store.readRunCounts(a), { taskCount: 2, activeRunCount: 1 }); // committed WAL
  }
  const runtime = join(a, '.drongo/runtime');
  const db = join(runtime, 'drongo.sqlite');
  const bytes = readFileSync(db);
  const files = readdirSync(runtime);
  await using current = await DrongoOrchestrator.open(b, options);
  const open = t.mock.method(DrongoOrchestrator, 'open');
  const server = await startServer(current, 0);
  try {
    const bootstrap = await (await requestServer(server.url + '/api/bootstrap')).json() as BootstrapResponse;
    const counts = (s: BootstrapResponse) => Object.fromEntries(s.projects.map(p => [p.name, [p.taskCount, p.activeRunCount]]));
    assert.deepEqual(counts(bootstrap), { A: [2, 1], B: [0, 0], Empty: [0, 0], Corrupt: [null, null] });
    assert.deepEqual(Store.readRunCounts(join(root, 'missing')), { taskCount: null, activeRunCount: null });
    assert.equal(open.mock.callCount(), 0);
    assert.deepEqual(readdirSync(runtime), files);
    assert.deepEqual(readFileSync(db), bytes);
    assert.equal(existsSync(join(empty, '.drongo')), false);
    const activated = await (await requestServer(server.url + '/api/projects/' + entry.id + '/activate', {
      method: 'POST', headers: { 'x-drongo-csrf': bootstrap.csrfToken }
    })).json() as BootstrapResponse;
    assert.equal(activated.projectId, entry.id);
    assert.deepEqual(counts(activated), counts(bootstrap));
    assert.equal(open.mock.callCount(), 1);
  } finally { await server.close(); }
});

test('agent CLI commands and stdio MCP use project configuration and clean JSON stdout', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-agent-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.drongo'));
  writeFileSync(join(cwd, '.drongo/config.json'), JSON.stringify({
    version: 1, projectName: 'CLI fixture', defaultCommanderId: 'fixture', defaultVerifierId: 'fixture',
    features: { quotaCockpit: true, autoApprovePlan: false, crossModelReview: false, magpieBridge: false },
    profiles: [{ id: 'fixture', name: 'Fixture', adapter: 'gemini', model: 'test-model', roles: ['commander','worker','verifier'],
      specialties: ['backend'], costTier: 'subscription', enabled: true }]
  }));
  const bin = fileURLToPath(new URL('./bin.js', import.meta.url));
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd, DRONGO_MAGPIE_URL: 'disabled:' };
  function cli(args: string[], input = '', status = 0) {
    const p = spawnSync(process.execPath, [bin, ...args], { cwd, env, input, encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.ifError(p.error);
    assert.equal(p.status, status, p.stderr + p.stdout);
    return p.stdout.trim().split('\n').filter(Boolean).map(s => JSON.parse(s));
  }
  const [quotas] = cli(['agent', 'quotas', '--json']);
  assert.equal(quotas[0].source, 'drongo-local-ledger');
  assert.equal(quotas[0].used, 0);
  assert.equal(existsSync(join(cwd, '.drongo/runtime')), false);
  const [roster] = cli(['agent', 'roster', '--json']);
  assert.equal(roster.defaultCommanderId, 'fixture');
  assert.equal(roster.profiles[0].verify.worker, 'unverified');
  const [delegate] = cli(['agent', 'delegate', '--role', 'worker', '--specialty', 'backend', '--prompt', '-', '--dry-run', '--json'], 'hello stdin');
  assert.equal(delegate.ok, true);
  assert.equal(delegate.profileId, 'fixture');
  assert.equal(delegate.model, 'test-model');
  assert.ok(delegate.contextUsedTokens > 0 && delegate.contextLimitTokens >= delegate.contextUsedTokens);
  assert.ok(Object.hasOwn(delegate, 'usage'));
  const stream = cli(['agent', 'dispatch', 'dry team workflow', '--dry-run', '--auto-approve', '--stream-json']);
  const snapshot = stream.pop() as RunDetailSnapshot;
  assert.equal(snapshot.run.state, 'succeeded');
  assert.equal(snapshot.delivery?.gatePassed, true);
  assert.deepEqual(snapshot.steps.map(s => s.kind), ['plan', 'work', 'gate', 'verify']);
  assert.deepEqual(stream, snapshot.events);
  assert.equal(cli(['agent', 'status', snapshot.run.id])[0].delivery.candidateSha, snapshot.delivery.candidateSha);
  assert.equal(cli(['agent', 'deliver', snapshot.run.id, '--action', 'keep-branch'])[0].delivery.deliveredAction, 'kept-branch');
  cli(['agent', 'delegate', '--role', 'invalid'], '', 2);
  const rpc = (id: number | undefined, method: string, params?: object) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const replies = cli(['mcp'], [rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    rpc(undefined, 'notifications/initialized'), rpc(2, 'tools/list'), rpc(3, 'tools/call', { name: 'drongo_roster' }), rpc(4, 'ping'),
    rpc(5, 'tools/call', { name: 'drongo_dispatch', arguments: { intent: 'x', autoApprove: 'false' } })
  ].join('\n') + '\n');
  assert.deepEqual(replies.map(r => r.id), [1,2,3,4,5]);
  assert.equal(replies[0].result.protocolVersion, '2025-03-26');
  assert.equal(replies[0].result.serverInfo.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.deepEqual(replies[1].result.tools.map((t: {name: string}) => t.name).sort(), ['drongo_delegate','drongo_dispatch','drongo_quotas','drongo_roster','drongo_verify']);
  assert.deepEqual(JSON.parse(replies[2].result.content[0].text), roster);
  assert.equal(replies[2].result.isError, false);
  assert.deepEqual(replies[3].result, {});
  assert.equal(replies[4].error.code, -32602);
});

test('app starts a loopback service, owns the app window and closes the port on window exit', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-window-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const shim = join(cwd, 'window.cjs');
  // Replace only the GUI process at the spawn boundary. The CLI and HTTP server run normally.
  writeFileSync(shim, `
    const cp = require('node:child_process'), fs = require('node:fs');
    const spawn = cp.spawn, exists = fs.existsSync;
    fs.existsSync = path => !String(path).replaceAll('\\\\', '/').endsWith('/desktop/main.mjs') && exists(path);
    cp.spawn = (cmd, args, opts) => {
      const app = args.find(a => a.startsWith('--app='));
      if (!app) return spawn(cmd, args, opts);
      fs.writeFileSync('args.json', JSON.stringify(args));
      return spawn(process.execPath, ['-e', "fetch(process.argv[1] + '/api/health').then(r => r.json()).then(v => process.exit(v.ok ? 0 : 1))", app.slice(6)], opts);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  writeFileSync(join(cwd, process.platform === 'win32' ? 'msedge.exe' : 'google-chrome'), '', { mode: 0o700 });
  const bin = fileURLToPath(new URL('./bin.js', import.meta.url));
  const p = spawnSync(process.execPath, ['--require', shim, bin, 'app', '--port', '0'], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 20000,
    env: { ...process.env, PATH: cwd + delimiter + process.env.PATH, XDG_CONFIG_HOME: cwd, CODEX_HOME: cwd, CLAUDE_CONFIG_DIR: cwd,
      DRONGO_MAGPIE_URL: '', MAGPIE_URL: '' }
  });
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
  const url = p.stdout.trim();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const args: string[] = JSON.parse(readFileSync(join(cwd, 'args.json'), 'utf8'));
  assert.ok(args.includes('--app=' + url));
  const userDir = args.find(a => a.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
  assert.equal(existsSync(userDir), false);
  await assert.rejects(fetch(url + '/api/health'));
});

test('project file picker filters plain and Git projects before applying its limit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const o = await DrongoOrchestrator.open(root, {
    globalDir: join(root, '.drongo/global'), quotaProbe: { skipOpenUsage: true, codexSessionsDir: join(root, '.drongo/sessions') },
    doctor: { platform: 'test', nodeVersion: process.version, checkedAt: '', sqliteReady: true, tools: [], warnings: [] }
  });
  const server = await startServer(o, 0);
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/Picker.ts'), '');
    writeFileSync(join(root, '.env.picker'), '');
    writeFileSync(join(root, '.drongo/picker.json'), '');
    writeFileSync(join(root, 'private-picker.txt'), '');
    o.writeInstruction({ scope: 'project-shared', content: '\x60\x60\x60drongo-permissions\n{"forbiddenPaths":["private-*"]}\n\x60\x60\x60' });
    const search = async (q: string) => {
      const res = await fetch(server.url + '/api/files?q=' + encodeURIComponent(q));
      assert.equal(res.status, 200);
      return await res.json() as string[];
    };
    assert.deepEqual(await search('PICKER'), ['src/Picker.ts']);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    writeFileSync(join(root, '.git/picker'), '');
    writeFileSync(join(root, '.gitignore'), 'ignored-picker.txt\n');
    writeFileSync(join(root, 'ignored-picker.txt'), '');
    writeFileSync(join(root, 'untracked-picker.txt'), '');
    assert.equal(spawnSync('git', ['add', 'src/Picker.ts', '.env.picker'], { cwd: root }).status, 0);
    assert.deepEqual((await search('picker')).sort(), ['src/Picker.ts', 'untracked-picker.txt']);
    assert.equal(o.listProjectFiles('picker', 1).length, 1);
    assert.deepEqual(await search('no-such-file'), []);
  } finally {
    await server.close();
    await o.close();
  }
});
