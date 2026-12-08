import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterKind, AgentProfile, RoleKind, UsageRecord } from '@drongo/protocol';
import { adapters, collectLiveQuotas, completionRequest, discoverModels, extractJsonObject, extractUnifiedDiff, parseAgyModels, parseCodexModelsCache, parseGeminiModels, parseOpenAiModelsPayload, parseOpenCodeModels, parsePiModels, runDoctor, verifyWithAdapter } from './index.js';
const profile = (adapter: AdapterKind): AgentProfile => ({
  id: 'test',
  name: 'test',
  adapter,
  enabled: true,
  model: 'fixture',
  roles: ['worker', 'commander', 'verifier'],
  costTier: 'low',
  specialties: []
});
test('local probes select newest Codex limits and deduplicate recent Claude API messages', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-quotas-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codexSessionsDir = join(root, 'sessions'), claudeProjectsDir = join(root, 'projects');
  const nested = join(codexSessionsDir, '2026', '12');
  mkdirSync(nested, { recursive: true });
  mkdirSync(claudeProjectsDir);
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 3600;
  const event = (used: number) => JSON.stringify({ type: 'event_msg', payload: {
    type: 'token_count', rate_limits: { plan_type: 'pro',
      primary: { used_percent: used, window_minutes: 300, resets_at: reset },
      secondary: { used_percent: 120, window_minutes: 10080, resets_at: reset + 86400 }
    }
  } });
  const roll = join(nested, 'rollout.jsonl'), older = join(codexSessionsDir, 'older.jsonl');
  writeFileSync(older, event(90));
  utimesSync(older, new Date(now - 60000), new Date(now - 60000));
  writeFileSync(roll, [event(78), event(12.4), '{"payload":{"type":"token_count","rate_limits":null}}', '{'].join('\n'));
  const message = (id: string, hours: number, output: number) => JSON.stringify({
    type: 'assistant', timestamp: new Date(now - hours * 3600000).toISOString(),
    message: { id, usage: { input_tokens: 4, output_tokens: output, cache_read_input_tokens: 2 } }
  });
  const log = join(claudeProjectsDir, 'session.jsonl');
  writeFileSync(log, [message('a', 1, 1), message('a', 1, 7), message('b', 2, 2), message('x', 6, 25),
    message('future', -1, 10), JSON.stringify({ type: 'user', timestamp: new Date().toISOString() }), '{'].join('\n'));
  const options = { codexSessionsDir, claudeProjectsDir };
  const windows = await collectLiveQuotas([profile('codex'), profile('claude')], [], options);
  const primary = windows.find(w => w.windowKind === '5h' && w.source === 'codex-sessions-jsonl')!;
  assert.equal(primary.provider, 'OpenAI Codex (pro)');
  assert.equal(primary.confidence, 'exact');
  assert.equal(primary.remainingPct, 88);
  assert.equal(primary.resetsAt, new Date(reset * 1000).toISOString());
  assert.equal(windows.find(w => w.windowKind === 'weekly')?.remainingPct, 0);
  const claude = windows.find(w => w.source === 'claude-local-sessions')!;
  assert.equal(claude.used, 2);
  assert.equal(claude.totalTokens, 21);
  assert.equal(claude.unit, 'requests');
  assert.equal(claude.confidence, 'estimated');
  writeFileSync(roll, event(60).replace(String(reset), String(reset - 7200)));
  writeFileSync(log, message('old', 6, 1));
  const again = await collectLiveQuotas([profile('codex'), profile('claude')], [], options);
  assert.equal(again[0].stale, true);
  assert.equal(again[0].remainingPct, undefined);
  assert.equal(again.find(w => w.source === 'claude-local-sessions')?.used, 0);
});
test('Magpie account windows preserve identities and expose only fresh percentage readings as exact', async t => {
  const future = '2099-12-07T18:00:00.000Z';
  const past = '2020-12-07T18:00:00.000Z';
  const asOf = '2026-12-07T08:00:00.000Z';
  const account = { provider: 'codex', name: 'work-account', alias: 'Work', plan: 'plus', asOf };
  let body: unknown = { data: [
    { ...account, windows: [
      { name: '5h', used: 35, remaining: 65, resetsAt: future, balance: null, notReadSince: null },
      { name: 'Weekly', used: 1, resetsAt: Date.parse(future) / 1000, lane: 'fast', pool: 'shared' },
      { name: 'expired', used: 10, resetsAt: past }, { name: 'unread', remaining: 90, notReadSince: asOf },
      { name: 'balance', remaining: 99, balance: 0 }, { name: 'text', text: true, used: 0 }, { name: 'missing' }
    ] },
    { ...account, name: 'personal', alias: 'Home', windows: [{ name: '5h', remaining_percent: 0, resetsAt: Date.parse(future) }] },
    { ...account, windows: [] }, account,
    { ...account, error: 'offline', windows: [{ name: 'error', used: 10 }] },
    { ...account, readError: 'timeout', windows: [{ name: 'read error', used: 10 }] }
  ] };
  const server = createServer((req, res) => {
    assert.equal(req.url, '/v1/magpie/quotas');
    res.end(JSON.stringify(body));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const previous = process.env.DRONGO_MAGPIE_URL;
  process.env.DRONGO_MAGPIE_URL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(() => {
    if (previous === undefined) delete process.env.DRONGO_MAGPIE_URL;
    else process.env.DRONGO_MAGPIE_URL = previous;
    server.close();
  });
  const read = () => collectLiveQuotas([], [], { skipOpenUsage: true });
  const windows = await read();
  assert.equal(windows.length, 7);
  assert.equal(new Set(windows.map(w => w.id)).size, 7);
  assert.equal(new Set(windows.map(w => w.label)).size, 7);
  assert.ok(windows.every(w => w.source === 'magpie-gateway' && w.observedAt === asOf));
  assert.match(windows[0].provider, /Work.*work-account.*plus/);
  assert.match(windows[1].label, /Weekly.*fast.*shared/);
  assert.match(windows[4].provider, /Home.*personal/);
  assert.deepEqual(windows.filter(w => !w.stale).map(w => [w.windowKind, w.remainingPct, w.resetsAt, w.confidence]),
    [['5h', 65, future, 'exact'], ['weekly', 99, future, 'exact'], ['5h', 0, future, 'exact']]);
  for (const i of [2, 3, 5, 6]) {
    assert.equal(windows[i].stale, true);
    assert.equal(windows[i].confidence, 'unknown');
    assert.equal(windows[i].remainingPct, undefined);
  }
  assert.equal(windows[2].resetsAt, past);
  body = [{ provider: 'Codex', windowName: 'Weekly', usedPct: 20 }];
  const [flat] = await read();
  assert.deepEqual([flat.label, flat.windowKind, flat.remainingPct, flat.confidence], ['Weekly', 'weekly', 80, 'exact']);
  const native = { ...flat, source: 'custom', id: 'custom-weekly', confidence: 'estimated' };
  body = { quotas: [native] };
  assert.deepEqual(await read(), [native]);
});
test('5h ledger counts stay scoped to each pool and survive a failed Magpie refresh', async t => {
  const remote = { id: 'extra', provider: 'Magpie', poolId: 'bridge', label: 'Credits', unit: 'usd', windowKind: 'credits',
    used: 5, source: 'magpie', confidence: 'exact', observedAt: new Date().toISOString() };
  let status = 200;
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    assert.ok(req.url === '/v1/magpie/quotas' || req.url === '/api/quotas');
    res.writeHead(status).end(JSON.stringify({ quotas: [null, remote] }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const previous = process.env.DRONGO_MAGPIE_URL;
  process.env.DRONGO_MAGPIE_URL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(() => {
    if (previous === undefined) delete process.env.DRONGO_MAGPIE_URL;
    else process.env.DRONGO_MAGPIE_URL = previous;
    server.close();
  });
  const profiles = ['gemini', 'antigravity'].map(adapter => ({ ...profile(adapter as AdapterKind), id: adapter, poolId: adapter + '-pool' }));
  function usage(p: AgentProfile, hours: number): UsageRecord {
    return { id: 'u', runId: 'r', profileId: p.id, profileName: p.name, role: 'worker', adapter: p.adapter,
      actualModel: 'm', confidence: 'exact', inputTokens: 10, outputTokens: 3, observedAt: new Date(Date.now() - hours * 3600000).toISOString() };
  }
  const records = [usage(profiles[0], 1), usage(profiles[0], 3), usage(profiles[0], 6), usage(profiles[1], 2)];
  const windows = await collectLiveQuotas(profiles, records, {
    antigravityStatuslineFile: join(tmpdir(), 'drongo-no-statusline.json'),
    antigravityHistoryFile: join(tmpdir(), 'drongo-no-history.jsonl'),
    antigravityConversationsDir: join(tmpdir(), 'drongo-no-convs'),
    geminiTmpDir: join(tmpdir(), 'drongo-no-gemtmp'),
    skipOpenUsage: true
  });
  assert.deepEqual(windows.map(w => [w.poolId, w.used, w.totalTokens]), [['gemini-pool', 2, 26], ['antigravity-pool', 1, 13], ['bridge', 5, undefined]]);
  status = 503;
  const local = await collectLiveQuotas(profiles, records, {
    antigravityStatuslineFile: join(tmpdir(), 'drongo-no-statusline.json'),
    antigravityHistoryFile: join(tmpdir(), 'drongo-no-history.jsonl'),
    antigravityConversationsDir: join(tmpdir(), 'drongo-no-convs'),
    geminiTmpDir: join(tmpdir(), 'drongo-no-gemtmp'),
    skipOpenUsage: true
  });
  assert.deepEqual(local.map(w => w.used), [2, 1]);
});
test('Antigravity official statusline hook reports exact remaining quota', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drongo-agy-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const statusFile = join(root, 'antigravity-statusline.json');
  writeFileSync(statusFile, JSON.stringify({
    agent_state: 'IDLE',
    model: { name: 'Gemini 4 Neon', tier: 'Google AI Pro' },
    quotas: {
      gemini: {
        rolling_5h: { remaining_fraction: 0.82, reset_in_seconds: 3600 },
        weekly_7d: { remaining_fraction: 0.65, reset_in_seconds: 250000 }
      }
    },
    observedAt: new Date().toISOString()
  }));
  const windows = await collectLiveQuotas([profile('antigravity')], [], {
    antigravityStatuslineFile: statusFile,
    skipOpenUsage: true
  });
  assert.equal(windows.length, 2);
  const w5 = windows.find(w => w.windowKind === '5h')!;
  const w7 = windows.find(w => w.windowKind === 'weekly')!;
  assert.equal(w5.provider, 'Antigravity (Google AI Pro)');
  assert.equal(w5.remainingPct, 82);
  assert.equal(w5.confidence, 'exact');
  assert.equal(w5.source, 'agy-statusline-hook');
  assert.equal(w7.remainingPct, 65);
  assert.ok(w5.resetsAt && w7.resetsAt);

  // Real agy 1.5.25 singular `quota` map shape with epoch-0 unstarted 3p windows
  writeFileSync(statusFile, JSON.stringify({
    model: { id: 'Gemini 4 Neon (High)', display_name: 'Gemini 4 Neon (High)' },
    quota: {
      '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      'gemini-5h': { remaining_fraction: 0.7884656, reset_time: new Date(Date.now() + 7200_000).toISOString(), reset_in_seconds: 7200 },
      'gemini-weekly': { remaining_fraction: 0.60442615, reset_time: new Date(Date.now() + 500000_000).toISOString(), reset_in_seconds: 500000 }
    },
    observedAt: new Date().toISOString()
  }));
  const realWindows = await collectLiveQuotas([profile('antigravity')], [], {
    antigravityStatuslineFile: statusFile,
    skipOpenUsage: true
  });
  assert.equal(realWindows.length, 3);
  assert.equal(realWindows.find(w => w.id.endsWith('3p-5h'))?.remainingPct, 100);
  assert.equal(realWindows.find(w => w.id.endsWith('3p-5h'))?.stale, undefined);
  assert.equal(realWindows.find(w => w.id.endsWith('gemini-5h'))?.remainingPct, 79);
  assert.equal(realWindows.find(w => w.id.endsWith('gemini-weekly'))?.remainingPct, 60);
});
test('all commands preserve literal task and explicit resume identifiers', () => {
  const input = {
    profile: profile('codex'),
    cwd: process.cwd(),
    prompt: 'task & input',
    instructions: 'rules',
    sessionRef: 's1',
    outputSchema: 'schema.json'
  };
  const c = adapters.codex.buildCommand(input);
  assert.deepEqual(c.args, ['exec', 'resume', 's1', '--json', '--model', 'fixture', '--output-schema', 'schema.json', '-']);
  assert.match(c.stdin!, /rules\n\ntask/);
  const a = adapters.claude.buildCommand(input);
  assert.deepEqual(a.args, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'fixture', '--append-system-prompt', input.instructions, '--resume', 's1']);
  assert.equal(a.stdin, input.prompt);
  assert.deepEqual(adapters.antigravity.buildCommand(input).args, ['--add-dir', input.cwd, '--output-format', 'stream-json', '--model', 'fixture', '-p', c.stdin]);
  assert.deepEqual(adapters.gemini.buildCommand(input).args, ['--output-format', 'stream-json', '--model', 'fixture', '--resume', 's1', '--prompt', c.stdin]);
  assert.deepEqual(adapters['openai-http'].buildCommand({
    ...input,
    profile: {
      ...profile('openai-http'),
      endpoint: 'http://localhost:123/v1'
    }
  }).args, ['http://localhost:123/v1/chat/completions']);
});
test('provider events normalize messages, tools, sessions, failures and usage', () => {
  const cases: [AdapterKind, object, string][] = [['codex', {
    type: 'thread.started',
    thread_id: 'a'
  }, 'session.started'], ['codex', {
    type: 'item.completed',
    item: {
      type: 'agent_message',
      text: 'hello'
    }
  }, 'message.final'], ['codex', {
    type: 'turn.failed',
    error: {
      message: 'failure'
    }
  }, 'error'], ['codex', {
    type: 'turn.completed',
    usage: {
      input_tokens: 2
    }
  }, 'usage.recorded'], ['claude', {
    type: 'system',
    subtype: 'init'
  }, 'session.started'], ['claude', {
    type: 'assistant',
    message: {
      content: [{
        type: 'tool_use'
      }]
    }
  }, 'tool.started'], ['claude', {
    type: 'result',
    is_error: true
  }, 'error'], ['antigravity', {
    type: 'init'
  }, 'session.started'], ['antigravity', {
    type: 'step_update'
  }, 'message.delta'], ['antigravity', {
    type: 'result',
    text: 'ok'
  }, 'message.final'], ['gemini', {
    type: 'init'
  }, 'session.started'], ['gemini', {
    type: 'message',
    delta: true
  }, 'message.delta'], ['gemini', {
    type: 'tool_use'
  }, 'tool.started'], ['gemini', {
    type: 'tool_result'
  }, 'tool.finished'], ['gemini', {
    type: 'error'
  }, 'error'], ['gemini', {
    type: 'result'
  }, 'message.final'], ['openai-http', {
    choices: [{
      delta: {
        content: 'hi'
      }
    }]
  }, 'message.delta']];
  for (const [kind, data, event] of cases) {
    assert.equal(adapters[kind].parseEventLine(JSON.stringify(data))[0].kind, event);
  }
  for (const a of Object.values(adapters)) {
    assert.deepEqual(a.parseEventLine('diagnostic noise'), []);
  }
});
test('Antigravity subtracts prior session usage', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-agy-'));
  t.after(() => rmSync(cwd, {
    recursive: true,
    force: true
  }));
  const file = join(cwd, 'agent.cjs');
  const adapter = {
    ...adapters.antigravity
  };
  writeFileSync(file, 'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"s1",response:"answer",usage:{input_tokens:170,output_tokens:30}}}));');
  const wrapper = process.platform === 'win32' ? join(cwd, 'agent.cmd') : join(cwd, 'agent');
  writeFileSync(wrapper, process.platform === 'win32' ? '@"node" "%~dp0\\agent.cjs" %*' : '#!/bin/sh\nexec "' + process.execPath + '" "' + file + '" "$@"\n', {
    mode: 0o700
  });
  const result = await adapter.runAttempt({
    profile: {
      ...profile('antigravity'),
      command: wrapper
    },
    cwd,
    prompt: 'hi',
    previousUsage: {
      inputTokens: 100,
      outputTokens: 20,
      actualModel: 'm',
      confidence: 'exact'
    }
  });
  assert.equal(result.usage?.inputTokens, 70);
  assert.equal(result.usage?.outputTokens, 10);
  assert.equal(result.sessionRef, 's1');
  assert.equal(result.text, 'answer');
});
test('HTTP POST exact and estimated accounting, configured tariff and role probes', async t => {
  let content = 'answer',
    exact = true;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') return void res.end('{"data":[]}');
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.model, 'fixture');
    res.end(JSON.stringify({
      model: 'used-model',
      choices: [{
        message: {
          content
        }
      }],
      usage: exact ? {
        prompt_tokens: 100,
        completion_tokens: 10
      } : undefined
    }));
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const p = {
    ...profile('openai-http'),
    endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  };
  const a = adapters['openai-http'],
    input = {
      profile: p,
      cwd: process.cwd(),
      prompt: 'Hello',
      pricing: {
        inputPerMillion: 1,
        outputPerMillion: 2
      }
    };
  const r = await a.runAttempt(input);
  assert.equal(r.usage?.costUsd, 0.00012);
  assert.equal(r.usage?.confidence, 'exact');
  exact = false;
  assert.equal((await a.runAttempt(input)).usage?.confidence, 'estimated');
  const options = {
    cwd: process.cwd(),
    live: true
  };
  assert.equal((await a.verify(p, 'worker', {
    ...options,
    live: false
  })).grade, 'degraded');
  for (const [role, response] of Object.entries({
    commander: '{"steps":["change greeting"]}',
    verifier: '{"A":"PASS","B":"REJECT"}',
    worker: '--- a/greeting.txt\n+++ b/greeting.txt\n@@ -1 +1 @@\n-hello\n+welcome'
  })) {
    content = response;
    assert.equal((await a.verify(p, role as RoleKind, options)).grade, 'pass', role);
  }
  content = '{"A":"PASS","B":"PASS"}';
  assert.equal((await a.verify(p, 'verifier', options)).grade, 'fail');
  assert.equal((await verifyWithAdapter(a, {
    ...p,
    enabled: false
  }, 'worker', options)).grade, 'fail');
});
test('doctor reports all adapters and actual host runtime', async () => {
  const d = await runDoctor(process.cwd());
  assert.equal(d.nodeVersion, process.version);
  assert.equal(d.sqliteReady, true);
  assert.match(d.gitVersion!, /git version/);
  assert.deepEqual(d.tools.map(t => t.adapter).sort(), Object.keys(adapters).sort());
});
test('Claude receives exact layered rules via argv or stdin and incomplete streams fail admission', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-claude-'));
  t.after(() => rmSync(cwd, {
    recursive: true,
    force: true
  }));
  const file = join(cwd, 'agent.cjs');
  const wrapper = process.platform === 'win32' ? join(cwd, 'agent.cmd') : join(cwd, 'agent');
  writeFileSync(wrapper, process.platform === 'win32' ? '@"node" "%~dp0\\agent.cjs" %*' : '#!/bin/sh\nexec "' + process.execPath + '" "' + file + '" "$@"\n', {
    mode: 0o700
  });
  writeFileSync(file, 'const stdin=require("fs").readFileSync(0,"utf8");console.log(JSON.stringify({type:"result",subtype:"success",result:JSON.stringify({args:process.argv.slice(2),stdin})}));');
  const input = {
    profile: {
      ...profile('claude'),
      command: wrapper
    },
    cwd,
    prompt: 'task',
    instructions: '## Project\nUse "quoted" rules & UTF-8.\n\n## Role\nVerify the patch.'.padEnd(16000, '.')
  };
  for (const rules of [input.instructions, input.instructions + '!', '']) {
    const result = await adapters.claude.runAttempt({ ...input, instructions: rules });
    assert.equal(result.ok, true, result.text);
    const direct = rules.length === 16000;
    assert.deepEqual(JSON.parse(result.text), {
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'fixture', ...(direct ? ['--append-system-prompt', rules] : [])],
      stdin: rules.length > 16000 ? rules + '\n\n' + input.prompt : input.prompt
    });
  }
  writeFileSync(file, 'console.log(JSON.stringify({type:"system",subtype:"init"}));');
  assert.equal((await adapters.claude.runAttempt(input)).ok, false);
});
test('OpenCode and Pi adapters parse JSONL streams, usage and resilient verify outputs', () => {
  const ocCmd = adapters.opencode.buildCommand({ profile: { ...profile('opencode'), model: 'moonshot/kimi-k3' }, cwd: '.', prompt: 'hello', sessionRef: 'ses_1' });
  assert.deepEqual(ocCmd.args.slice(0, 5), ['run', '--format', 'json', '--model', 'moonshot/kimi-k3']);
  assert.ok(ocCmd.args.includes('--session') && ocCmd.args.includes('ses_1'));
  const ocEvents = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_1' }),
    JSON.stringify({ type: 'text', part: { text: 'Done' } }),
    JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0.002, tokens: { input: 100, output: 20, cache: { read: 10, write: 0 } } } })
  ].flatMap(line => adapters.opencode.parseEventLine(line));
  assert.equal(ocEvents[0].kind, 'session.started');
  assert.equal(ocEvents[1].text, 'Done');
  assert.equal(ocEvents[2].terminal, true);
  assert.equal(ocEvents[2].usage?.inputTokens, 100);
  assert.equal(ocEvents[2].usage?.costUsd, 0.002);

  const piCmd = adapters.pi.buildCommand({ profile: { ...profile('pi'), model: 'openai/gpt-6' }, cwd: '.', prompt: 'fix' });
  assert.deepEqual(piCmd.args.slice(0, 6), ['--mode', 'json', '-p', '--no-session', '--model', 'openai/gpt-6']);
  const piEvents = [
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hi' } }),
    JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Hi there' }], usage: { input: 50, output: 12, cost: { total: 0.001 } }, model: 'openai/gpt-6' }], error: null })
  ].flatMap(line => adapters.pi.parseEventLine(line));
  assert.equal(piEvents[0].kind, 'message.delta');
  assert.equal(piEvents[1].kind, 'message.final');
  assert.equal(piEvents[1].terminal, true);
  assert.equal(piEvents[1].text, 'Hi there');
  assert.equal(piEvents[1].usage?.outputTokens, 12);

  assert.deepEqual(extractJsonObject('Sure, here is the JSON:\n```json\n{"A":"PASS","B":"REJECT"}\n```'), { A: 'PASS', B: 'REJECT' });
  assert.match(extractUnifiedDiff('Here is the patch:\n```diff\n--- a/greeting.txt\n+++ b/greeting.txt\n@@ -1 +1 @@\n-hello\n+welcome\n```'), /^--- a\/greeting\.txt/);
});
test('reasoningEffort maps to provider-specific CLI flags and HTTP body fields', () => {
  const codexCmd = adapters.codex.buildCommand({ profile: { ...profile('codex'), model: 'gpt-5.4', reasoningEffort: 'high' }, cwd: '.', prompt: 'hi' });
  assert.ok(codexCmd.args.includes('-c') && codexCmd.args.includes('model_reasoning_effort="high"'));
  const claudeCmd = adapters.claude.buildCommand({ profile: { ...profile('claude'), reasoningEffort: 'xhigh' }, cwd: '.', prompt: 'hi' });
  assert.ok(claudeCmd.args.includes('--effort') && claudeCmd.args.includes('max'));
  const agyCmd = adapters.antigravity.buildCommand({ profile: { ...profile('antigravity'), reasoningEffort: 'xhigh' }, cwd: '.', prompt: 'hi' });
  assert.ok(agyCmd.args.includes('--effort') && agyCmd.args.includes('xhigh'));
  const ocCmd = adapters.opencode.buildCommand({ profile: { ...profile('opencode'), reasoningEffort: 'low' }, cwd: '.', prompt: 'hi' });
  assert.ok(ocCmd.args.includes('--variant') && ocCmd.args.includes('low'));
  const piCmd = adapters.pi.buildCommand({ profile: { ...profile('pi'), reasoningEffort: 'medium' }, cwd: '.', prompt: 'hi' });
  assert.ok(piCmd.args.includes('--thinking') && piCmd.args.includes('medium'));
  const geminiCmd = adapters.gemini.buildCommand({ profile: { ...profile('gemini'), reasoningEffort: 'high' }, cwd: '.', prompt: 'hi' });
  assert.ok(!geminiCmd.args.includes('--effort') && !geminiCmd.args.includes('--thinking'));
  const httpReq = completionRequest({ profile: { ...profile('openai-http'), endpoint: 'http://127.0.0.1:8787/v1', model: 'o3', reasoningEffort: 'high' }, cwd: '.', prompt: 'hi' });
  assert.equal((httpReq.body as Record<string, unknown>).reasoning_effort, 'high');
  const httpDefault = completionRequest({ profile: { ...profile('openai-http'), endpoint: 'http://127.0.0.1:8787/v1', model: 'o3', reasoningEffort: 'default' }, cwd: '.', prompt: 'hi' });
  assert.equal((httpDefault.body as Record<string, unknown>).reasoning_effort, undefined);
});
test('discoverModels parses CLI outputs, local caches, and mock Magpie /v1/models', async t => {
  assert.deepEqual(
    parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n').map(m => m.id),
    ['gemini-4-neon-high', 'claude-opus-5-5-high']
  );
  assert.deepEqual(
    parseGeminiModels('Available Gemini Models:\n\nauto (Auto)\n  Description: best model\n\ngemini-2.5-pro (gemini-2.5-pro)\n\ngemini-3.5-flash (gemini-3.5-flash)\n\ngemini-3.1-flash-lite (gemini-3.1-flash-lite)\n').map(m => m.id),
    ['auto', 'gemini-2.5-pro', 'gemini-3.5-flash', 'gemini-3.1-flash-lite']
  );
  assert.deepEqual(
    parseOpenCodeModels('moonshot/kimi-k3\nanthropic/claude-sonnet-4-6\nnot a model line\n').map(m => m.id),
    ['moonshot/kimi-k3', 'anthropic/claude-sonnet-4-6']
  );
  assert.deepEqual(
    parsePiModels('provider  model  context\n---\nopenai  gpt-6-astra  200k\nanthropic  claude-opus-5-5  200k\n').map(m => m.id),
    ['openai/gpt-6-astra', 'anthropic/claude-opus-5-5']
  );
  assert.deepEqual(
    parseCodexModelsCache(JSON.stringify({ models: [{ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra' }] })).map(m => m.id),
    ['gpt-6.2-astra']
  );
  assert.deepEqual(
    parseOpenAiModelsPayload({ data: [{ id: 'magpie/claude-opus-5.5' }, { id: 'magpie/kimi-k3' }] }).map(m => m.id),
    ['magpie/claude-opus-5.5', 'magpie/kimi-k3']
  );

  const dir = mkdtempSync(join(tmpdir(), 'drongo-models-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const codexHome = join(dir, 'codex');
  const claudeDir = join(dir, 'claude');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.2-astra"\n');
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol' }] }));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ model: 'claude-opus-5-5', env: { ANTHROPIC_AUTH_TOKEN: 'secret-ignored' } }));

  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-opus-5.5' }, { id: 'kimi-k3.1-pro' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  const discovered = await discoverModels({
    codexHome,
    claudeConfigDir: claudeDir,
    magpieBaseUrl: `http://127.0.0.1:${port}`,
    skipCli: true,
  });
  assert.ok(discovered.codex.some(m => m.id === 'gpt-6.2-astra'));
  assert.ok(discovered.codex.some(m => m.id === 'gpt-6.2-sol'));
  assert.ok(discovered.claude.some(m => m.id === 'claude-opus-5-5'));
  assert.ok(discovered.claude.some(m => m.id === 'claude-opus-5.5'));
  assert.ok(!discovered.claude.some(m => m.id.includes('secret-ignored')));
  assert.ok(discovered['openai-http'].some(m => m.id === 'kimi-k3.1-pro'));
  assert.equal(discovered.codex[0].id, 'default');
});
test('CLI adapters omit unsupported effort/variant flags detected via --help or runtime error', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-effort-fallback-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const makeMock = (name: string, code: string) => {
    const file = join(cwd, name + '.cjs');
    const wrapper = process.platform === 'win32' ? join(cwd, name + '.cmd') : join(cwd, name);
    writeFileSync(file, code);
    writeFileSync(wrapper, process.platform === 'win32' ? `@"${process.execPath}" "%~dp0\\${name}.cjs" %*` : `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`, { mode: 0o700 });
    return wrapper;
  };

  // 1. Older Claude CLI (2.0.29): --help has no --effort; must skip --effort and pass CLAUDE_CODE_EFFORT_LEVEL env.
  const oldClaude = makeMock('old-claude', `
    if (process.argv.includes('--help')) { console.log('Usage: claude -p --model <m>'); process.exit(0); }
    if (process.argv.includes('--effort')) { console.error("error: unknown option '--effort'"); process.exit(1); }
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'env=' + (process.env.CLAUDE_CODE_EFFORT_LEVEL || '') }));
  `);
  const claudeRes = await adapters.claude.runAttempt({
    profile: { ...profile('claude'), command: oldClaude, reasoningEffort: 'high' },
    cwd,
    prompt: 'hello',
  });
  assert.equal(claudeRes.ok, true, claudeRes.text);
  assert.equal(claudeRes.text, 'env=high');

  // 2. OpenCode CLI (v2.2.7): --help mentions --variant misleadingly or errors at runtime -> must retry without --variant.
  const oldOpenCode = makeMock('old-opencode', `
    if (process.argv.includes('--help')) { console.log('Usage: opencode run --variant <v>'); process.exit(0); }
    if (process.argv.includes('--variant')) { console.error('ERROR Unrecognized flag: --variant in command opencode run'); process.exit(1); }
    console.log(JSON.stringify({ type: 'text', part: { text: 'ok-without-variant' } }));
    console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }));
  `);
  const ocRes = await adapters.opencode.runAttempt({
    profile: { ...profile('opencode'), command: oldOpenCode, reasoningEffort: 'high' },
    cwd,
    prompt: 'hello',
  });
  assert.equal(ocRes.ok, true, ocRes.text);
  assert.equal(ocRes.text, 'ok-without-variant');
});
test('adapters normalize thinking and reasoning blocks into thinking.delta events', () => {
  assert.equal(
    adapters.claude.parseEventLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Check auth edge cases' }] } }))[0]?.kind,
    'thinking.delta'
  );
  assert.equal(
    adapters.codex.parseEventLine(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Plan refactor' } }))[0]?.kind,
    'thinking.delta'
  );
  assert.equal(
    adapters.opencode.parseEventLine(JSON.stringify({ type: 'reasoning', part: { text: 'Inspect router' } }))[0]?.kind,
    'thinking.delta'
  );
  assert.equal(
    adapters.pi.parseEventLine(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Tracing state' } }))[0]?.kind,
    'thinking.delta'
  );
  assert.equal(
    adapters.antigravity.parseEventLine(JSON.stringify({ type: 'step_update', step_update: { step_type: 'thinking', thinking: 'Review diff' } }))[0]?.kind,
    'thinking.delta'
  );
  // Claude user/subagent text messages must NOT be emitted as assistant message.delta.
  assert.deepEqual(
    adapters.claude.parseEventLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Explore the repository at /tmp/worktree' }] } })),
    []
  );
  assert.equal(
    adapters.claude.parseEventLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }))[0]?.kind,
    'tool.finished'
  );
});
test('gemini adapter sets GEMINI_CLI_TRUST_WORKSPACE and strips ANSI codes from diagnostics', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'drongo-gemini-env-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const makeMock = (name: string, code: string) => {
    const file = join(cwd, name + '.cjs');
    const wrapper = process.platform === 'win32' ? join(cwd, name + '.cmd') : join(cwd, name);
    writeFileSync(file, code);
    writeFileSync(wrapper, process.platform === 'win32' ? `@"${process.execPath}" "%~dp0\\${name}.cjs" %*` : `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`, { mode: 0o700 });
    return wrapper;
  };
  const okMock = makeMock('gemini-ok', `
    console.log(JSON.stringify({ type: 'result', status: 'success', result: 'trust=' + (process.env.GEMINI_CLI_TRUST_WORKSPACE || '') }));
  `);
  const okRes = await adapters.gemini.runAttempt({
    profile: { ...profile('gemini'), command: okMock },
    cwd,
    prompt: 'hello',
  });
  assert.equal(okRes.ok, true, okRes.text);
  assert.equal(okRes.text, 'trust=true');

  const errMock = makeMock('gemini-err', `
    console.error('\\x1b[31mUntrusted folder error\\x1b[0m');
    process.exit(1);
  `);
  const errRes = await adapters.gemini.runAttempt({
    profile: { ...profile('gemini'), command: errMock },
    cwd,
    prompt: 'hello',
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.text, 'Untrusted folder error');
});
