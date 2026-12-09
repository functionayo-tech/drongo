import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { createGoldenReplayFixture, type BootstrapResponse, type DiscoveredModels, type RunDetailSnapshot, type RunState } from '@drongo/protocol';
import App from './App';
import { MarkdownContent } from './components/MarkdownContent';
import { buildRunTrace, mergeRunSnapshot } from './runTrace';

function createBootstrapFixture(): BootstrapResponse {
  return {
    projectId: 'proj-alpha',
    projectRoot: '/tmp/drongo-alpha',
    projects: [
      {
        id: 'proj-alpha',
        name: 'alpha-repo',
        rootPath: '/tmp/drongo-alpha',
        active: true,
        taskCount: 1,
        activeRunCount: 0,
      },
    ],
    config: {
      version: 1,
      projectName: 'alpha-repo',
      defaultCommanderId: 'codex',
      defaultVerifierId: 'claude',
      features: {
        quotaCockpit: true,
        autoApprovePlan: false,
        crossModelReview: true,
        magpieBridge: false,
      },
      profiles: [
        {
          id: 'codex',
          name: 'codex',
          adapter: 'codex',
          model: 'default',
          roles: ['commander', 'worker', 'verifier'],
          specialties: ['backend'],
          costTier: 'subscription',
          enabled: true,
        },
        {
          id: 'claude',
          name: 'claude',
          adapter: 'claude',
          model: 'default',
          roles: ['commander', 'worker', 'verifier'],
          specialties: ['frontend'],
          costTier: 'subscription',
          enabled: true,
        },
      ],
    },
    doctor: {
      checkedAt: '2026-12-07T00:00:00.000Z',
      platform: 'darwin',
      nodeVersion: 'v24.0.0',
      gitVersion: 'git version 2.47.0',
      sqliteReady: true,
      tools: [
        { adapter: 'codex', label: 'codex', detected: true, version: '0.172.0', authHint: 'unknown' },
        { adapter: 'claude', label: 'claude', detected: true, version: '2.1.0', authHint: 'unknown' },
      ],
      warnings: [],
    },
    runs: [],
    chatMessages: [],
    usageSummary: {
      totalRuns: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: 0,
      estimatedSavingsUsd: 0,
      byRole: {
        commander: { tokens: 0, costUsd: 0, runs: 0 },
        worker: { tokens: 0, costUsd: 0, runs: 0 },
        verifier: { tokens: 0, costUsd: 0, runs: 0 },
      },
      byProfile: [],
    },
    quotas: [],
    instructionsTree: [],
    csrfToken: 'test-csrf-token-0123456789abcdef0123456789abcdef',
  };
}

function createModelsFixture(): DiscoveredModels {
  return {
    codex: [
      { id: 'default', label: 'default' },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', source: 'codex-cache' },
    ],
    claude: [
      { id: 'default', label: 'default' },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', source: 'claude-settings' },
    ],
    antigravity: [{ id: 'default', label: 'default' }],
    gemini: [{ id: 'default', label: 'default' }],
    opencode: [{ id: 'default', label: 'default' }],
    pi: [{ id: 'default', label: 'default' }],
    'openai-http': [{ id: 'default', label: 'default' }],
  };
}

async function installDomGlobals() {
  const win = new Window({ url: 'http://127.0.0.1:4318/' });
  const keys = [
    'window',
    'document',
    'localStorage',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'SVGElement',
    'Element',
    'Node',
    'Event',
    'CustomEvent',
    'MouseEvent',
    'KeyboardEvent',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ] as const;

  const previous = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  for (const key of keys) {
    setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
  }
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let eventSource: { onmessage: ((ev: MessageEvent) => void) | null } | undefined;
  setGlobal(
    'EventSource',
    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor() { eventSource = this; }
      close() { if (eventSource === this) eventSource = undefined; }
    }
  );

  return {
    win,
    emitRunEvent(event: { runId: string; seq: number; kind: string }) {
      assert.ok(eventSource?.onmessage);
      eventSource.onmessage(new MessageEvent('message', { data: JSON.stringify({
        v: 1, source: 'host_observed', observedAt: new Date().toISOString(), payload: {}, ...event,
      }) }));
    },
    // React detects native input event support when the DOM client is first loaded.
    createRoot: (await import('react-dom/client')).createRoot,
    cleanup() {
      for (const [key, desc] of previous.entries()) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }
      void win.happyDOM.close();
    },
  };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

test('App transitions from pending bootstrap to rendered workspace without React hook errors and loads Team models', async (t) => {
  const dom = await installDomGlobals();
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const uncaughtErrors: unknown[] = [];
  const consoleErrors: string[] = [];

  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map(String).join(' '));
  };

  const bootstrapFixture = createBootstrapFixture();
  const modelsFixture = createModelsFixture();
  let resolveBootstrap!: (res: Response) => void;
  const bootstrapPending = new Promise<Response>((resolve) => {
    resolveBootstrap = resolve;
  });

  const modelRequests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/bootstrap') {
      return bootstrapPending;
    }
    if (url.startsWith('/api/models')) {
      modelRequests.push(url);
      return new Response(JSON.stringify(modelsFixture), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/doctor/refresh' && init?.method === 'POST') {
      return new Response(JSON.stringify(bootstrapFixture.doctor), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | undefined;

  const onWindowError = (event: Event) => {
    const errEvent = event as ErrorEvent;
    uncaughtErrors.push(errEvent.error ?? errEvent.message);
  };
  window.addEventListener('error', onWindowError);

  t.after(async () => {
    window.removeEventListener('error', onWindowError);
    if (root) {
      await act(async () => {
        root!.unmount();
      });
    }
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    dom.cleanup();
  });

  // 1. Mount App ONCE while /api/bootstrap is still pending.
  await act(async () => {
    root = dom.createRoot(container, {
      onUncaughtError(error) {
        uncaughtErrors.push(error);
      },
      onCaughtError(error) {
        uncaughtErrors.push(error);
      },
    });
    root.render(React.createElement(App));
  });

  // Confirm loading indicator is visible and main workspace is not mounted yet.
  assert.match(container.textContent ?? '', /Starting Drongo/);
  assert.equal(container.querySelector('aside.sidebar'), null);
  assert.equal(container.querySelector('main.stage-body'), null);

  // 2. Resolve /api/bootstrap on the SAME mounted App instance.
  await act(async () => {
    resolveBootstrap(
      new Response(JSON.stringify(bootstrapFixture), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.deepEqual(
    uncaughtErrors.map((e) => (e instanceof Error ? e.message : String(e))),
    [],
    `Unexpected React render errors: ${uncaughtErrors.map(String).join('; ')}`
  );
  assert.doesNotMatch(
    consoleErrors.join('\n'),
    /Rendered more hooks|Minified React error #310/i
  );

  // Confirm loading indicator is gone and sidebar + main workspace are rendered.
  assert.doesNotMatch(container.textContent ?? '', /Starting Drongo/);
  const sidebar = container.querySelector('aside.sidebar');
  const stageBody = container.querySelector('main.stage-body');
  assert.ok(sidebar, 'Expected sidebar to be rendered after bootstrap');
  assert.ok(stageBody, 'Expected main workspace to be rendered after bootstrap');
  assert.match(sidebar.textContent ?? '', /alpha-repo/);
  assert.equal(modelRequests.length, 0, 'Should not fetch /api/models before opening Team drawer');

  // 3. Open Team drawer and verify /api/models loads once without re-trigger loop.
  const agentsButton = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('Agents')
  );
  assert.ok(agentsButton, 'Expected Agents button in header');
  await act(async () => {
    agentsButton.click();
  });
  await flush();

  assert.deepEqual(modelRequests, ['/api/models']);
  assert.match(container.textContent ?? '', /gpt-6\.2-astra/);

  // Wait another tick to ensure setModels does not re-trigger /api/models in a loop.
  await flush();
  assert.deepEqual(modelRequests, ['/api/models']);

  // 4. Click Rescan to verify forced model refresh works.
  const rescanButton = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('Rescan')
  );
  assert.ok(rescanButton, 'Expected Rescan button in Team drawer');
  await act(async () => {
    rescanButton.click();
  });
  await flush();
  assert.deepEqual(modelRequests, ['/api/models', '/api/models?refresh=1']);
});

test('App enters demo mode when bootstrap fails and skips /api/models on Team drawer', async (t) => {
  const dom = await installDomGlobals();
  const originalFetch = globalThis.fetch;
  const uncaughtErrors: unknown[] = [];
  const modelRequests: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/bootstrap') {
      throw new Error('offline');
    }
    if (url.startsWith('/api/models')) {
      modelRequests.push(url);
    }
    throw new Error(`Unexpected fetch in demo mode: ${url}`);
  }) as typeof fetch;

  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | undefined;

  t.after(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
    }
    globalThis.fetch = originalFetch;
    dom.cleanup();
  });

  await act(async () => {
    root = dom.createRoot(container, {
      onUncaughtError(error) {
        uncaughtErrors.push(error);
      },
      onCaughtError(error) {
        uncaughtErrors.push(error);
      },
    });
    root.render(React.createElement(App));
  });
  await flush();

  assert.deepEqual(uncaughtErrors, []);
  assert.ok(container.querySelector('aside.sidebar'));
  const agentsButton = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('Agents')
  );
  assert.ok(agentsButton);
  await act(async () => {
    agentsButton.click();
  });
  await flush();
  assert.deepEqual(modelRequests, [], 'Demo mode must skip /api/models');
});

test('App displays live thinking, tool calls, and errors inside the main chat thread', async (t) => {
  const dom = await installDomGlobals();
  const originalFetch = globalThis.fetch;
  const uncaughtErrors: unknown[] = [];

  const fixture = createBootstrapFixture();
  const now = '2026-12-07T11:00:00.000Z';
  const activeRunId = 'run-live-1';
  const stepId = 'step-work-1';
  const runSummary = {
    id: activeRunId,
    ticketId: 'ticket-1',
    title: 'Build login page',
    intent: 'Build login page',
    state: 'executing' as const,
    baseSha: 'abc1234',
    reworkRound: 0,
    leaseEpoch: 1,
    version: 2,
    mandate: {
      hash: 'h1',
      goal: 'Build login page',
      allowedPaths: ['**/*'],
      forbiddenPaths: [],
      criteria: [{ id: 'AC-1', description: 'Login form works', required: true }],
      gateIds: ['test'],
      maxReworkRounds: 2,
    },
    createdAt: now,
    updatedAt: now,
  };
  fixture.runs = [runSummary];
  fixture.activeRun = {
    run: runSummary,
    messages: [{ id: 'm1', runId: activeRunId, role: 'user', content: 'Build login page', createdAt: now }],
    steps: [{
      id: stepId,
      runId: activeRunId,
      logicalKey: 'work',
      title: 'worker',
      description: 'Build login page',
      revision: 1,
      kind: 'work',
      deps: [],
      role: 'worker',
      assignedProfileId: 'codex',
      assignedProfileName: 'codex',
      assignedAdapter: 'codex',
      assignedModel: 'gpt-6.2-astra',
      state: 'running',
      startedAt: now,
    }],
    attempts: [{
      id: 'att-1',
      runId: activeRunId,
      stepId,
      ordinal: 1,
      profileId: 'codex',
      adapter: 'codex',
      model: 'gpt-6.2-astra',
      leaseEpoch: 2,
      outcome: 'running',
      startedAt: now,
    }],
    verdicts: [],
    history: { steps: [], attempts: [], verdicts: [] },
    usageRecords: [],
    events: [
      // Historical failed round BEFORE retry (no epoch, simulating legacy SQLite events)
      { v: 1, seq: 1, runId: activeRunId, source: 'host_observed', kind: 'state.changed', observedAt: now, payload: { state: 'failed', error: 'OLD_ROUND_ERROR_SHOULD_NOT_APPEAR' } },
      { v: 1, seq: 2, runId: activeRunId, source: 'host_observed', kind: 'state.changed', observedAt: now, payload: { state: 'planning' } },
      // Current round events
      { v: 1, seq: 3, runId: activeRunId, stepId, attemptId: 'att-1', epoch: 2, source: 'agent_reported', kind: 'thinking.delta', observedAt: now, payload: { summary: 'Checking auth routes and form validation' } },
      { v: 1, seq: 4, runId: activeRunId, stepId, attemptId: 'att-1', epoch: 2, source: 'agent_reported', kind: 'tool.started', observedAt: now, payload: { detail: { name: 'Bash', input: { command: 'npm test' } } } },
      { v: 1, seq: 5, runId: activeRunId, stepId, attemptId: 'att-1', epoch: 2, source: 'host_observed', kind: 'error', observedAt: now, payload: { summary: 'TypeScript error in LoginForm.tsx' } },
    ],
  };

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/bootstrap') {
      return new Response(JSON.stringify(fixture), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('/api/runs/')) {
      return new Response(JSON.stringify(fixture.activeRun), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | undefined;

  t.after(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
    }
    globalThis.fetch = originalFetch;
    dom.cleanup();
  });

  await act(async () => {
    root = dom.createRoot(container, {
      onUncaughtError(error) { uncaughtErrors.push(error); },
      onCaughtError(error) { uncaughtErrors.push(error); },
    });
    root.render(React.createElement(App));
  });
  await flush();

  assert.deepEqual(uncaughtErrors, []);
  const thread = container.querySelector('.thread-scroll');
  assert.ok(thread, 'Expected main chat thread');
  const text = thread.textContent ?? '';
  assert.match(text, /Checking auth routes and form validation/);
  assert.match(text, /Bash/);
  assert.match(text, /npm test/);
  assert.match(text, /TypeScript error in LoginForm\.tsx/);
  assert.doesNotMatch(text, /OLD_ROUND_ERROR_SHOULD_NOT_APPEAR/);
});

test('buildRunTrace preserves thinking whitespace, deduplicates tools, isolates rework gates, and mergeRunSnapshot never rewinds SSE', () => {
  const now = '2026-12-09T01:00:00.000Z';
  const fixture = createBootstrapFixture();
  const run = {
    id: 'run-rework',
    ticketId: 'ticket-rework',
    title: 'Fix auth tests',
    intent: 'Fix auth tests',
    baseSha: 'abc123',
    mandate: {
      hash: 'hash-rw',
      goal: 'Fix auth tests',
      allowedPaths: ['**/*'],
      forbiddenPaths: [],
      criteria: [],
      gateIds: ['unit-tests'],
      maxReworkRounds: 2,
    },
    state: 'succeeded' as const,
    reworkRound: 1,
    leaseEpoch: 2,
    version: 5,
    createdAt: now,
    updatedAt: now,
  };
  const snap = {
    run,
    messages: [
      { id: 'm1', runId: run.id, role: 'user' as const, content: 'Fix auth tests', createdAt: now },
      { id: 'm2', runId: run.id, role: 'commander' as const, content: 'All auth tests now pass.', createdAt: now },
    ],
    steps: [
      { id: 's-plan', runId: run.id, logicalKey: 'plan', title: 'commander', description: 'plan', revision: 1, kind: 'plan' as const, deps: [], role: 'commander' as const, assignedProfileName: 'claude', state: 'succeeded' as const, startedAt: now, finishedAt: now },
      { id: 's-work-1', runId: run.id, logicalKey: 'work', title: 'worker', description: 'w1', revision: 1, kind: 'work' as const, deps: ['s-plan'], role: 'worker' as const, assignedProfileName: 'codex', state: 'succeeded' as const, startedAt: now, finishedAt: now },
      { id: 's-gate-1', runId: run.id, logicalKey: 'gate', title: 'Host acceptance gates', description: 'unit-tests', revision: 1, kind: 'gate' as const, deps: ['s-work-1'], role: 'verifier' as const, state: 'failed' as const, startedAt: now, finishedAt: now },
      { id: 's-verify-1', runId: run.id, logicalKey: 'verify', title: 'verifier', description: 'v1', revision: 1, kind: 'verify' as const, deps: ['s-gate-1'], role: 'verifier' as const, assignedProfileName: 'claude', state: 'succeeded' as const, startedAt: now, finishedAt: now },
      { id: 's-work-2', runId: run.id, logicalKey: 'work', title: 'worker', description: 'w2', revision: 2, kind: 'work' as const, deps: ['s-verify-1'], role: 'worker' as const, assignedProfileName: 'codex', state: 'succeeded' as const, startedAt: now, finishedAt: now },
      { id: 's-gate-2', runId: run.id, logicalKey: 'gate', title: 'Host acceptance gates', description: 'unit-tests', revision: 2, kind: 'gate' as const, deps: ['s-work-2'], role: 'verifier' as const, state: 'succeeded' as const, startedAt: now, finishedAt: now },
      { id: 's-verify-2', runId: run.id, logicalKey: 'verify', title: 'verifier', description: 'v2', revision: 2, kind: 'verify' as const, deps: ['s-gate-2'], role: 'verifier' as const, assignedProfileName: 'claude', state: 'succeeded' as const, startedAt: now, finishedAt: now },
    ],
    attempts: [],
    verdicts: [
      { id: 'v1', runId: run.id, stepId: 's-verify-1', attemptId: 'a1', reviewerProfileId: 'claude', candidateSha: 'sha1', baseSha: 'abc123', mandateHash: 'hash-rw', decision: 'REJECT' as const, summary: 'unit-tests failed', findings: [], gateResults: [{ gateId: 'unit-tests', command: 'npm test', exitCode: 1, passed: false, durationMs: 320, outputSnippet: 'Assertion failed' }], createdAt: now },
      { id: 'v2', runId: run.id, stepId: 's-verify-2', attemptId: 'a2', reviewerProfileId: 'claude', candidateSha: 'sha2', baseSha: 'abc123', mandateHash: 'hash-rw', decision: 'PASS' as const, summary: 'all green', findings: [], gateResults: [{ gateId: 'unit-tests', command: 'npm test', exitCode: 0, passed: true, durationMs: 280, outputSnippet: 'ok' }], createdAt: now },
    ],
    history: { steps: [], attempts: [], verdicts: [] },
    usageRecords: [],
    events: [
      { v: 1 as const, seq: 1, runId: run.id, stepId: 's-work-1', source: 'agent_reported' as const, kind: 'thinking.delta' as const, observedAt: now, payload: { summary: 'Checking ' } },
      { v: 1 as const, seq: 2, runId: run.id, stepId: 's-work-1', source: 'agent_reported' as const, kind: 'thinking.delta' as const, observedAt: now, payload: { summary: 'the tests' } },
      { v: 1 as const, seq: 3, runId: run.id, stepId: 's-work-1', source: 'agent_reported' as const, kind: 'tool.started' as const, observedAt: now, payload: { detail: { id: 'call-1', name: 'Bash', input: { command: 'npm test' } } } },
      { v: 1 as const, seq: 4, runId: run.id, stepId: 's-work-1', source: 'agent_reported' as const, kind: 'tool.finished' as const, observedAt: now, payload: { detail: { id: 'call-1', name: 'Bash' } } },
      { v: 1 as const, seq: 5, runId: run.id, stepId: 's-gate-1', source: 'host_observed' as const, kind: 'gate.finished' as const, observedAt: now, payload: { gateId: 'unit-tests', passed: false, durationMs: 320, outputSnippet: 'Assertion failed' } },
      { v: 1 as const, seq: 6, runId: run.id, stepId: 's-gate-2', source: 'host_observed' as const, kind: 'gate.finished' as const, observedAt: now, payload: { gateId: 'unit-tests', passed: true, durationMs: 280 } },
    ],
  };

  const model = buildRunTrace(snap);
  const w1 = model.traceById.get('s-work-1')!;
  const thoughtEntry = w1.entries.find((e) => e.kind === 'thought');
  assert.equal(thoughtEntry?.kind === 'thought' ? thoughtEntry.text : '', 'Checking the tests');
  const toolEntries = w1.entries.filter((e) => e.kind === 'tool');
  assert.equal(toolEntries.length, 1, 'tool.started + tool.finished must deduplicate into one row');
  assert.equal(toolEntries[0].kind === 'tool' ? toolEntries[0].status : '', 'done');

  assert.equal(model.rounds.length, 2, 'Expected two distinct execution rounds');
  assert.equal(model.rounds[0].gate[0].gates[0].passed, false, 'Round 1 gate must stay failed');
  assert.equal(model.rounds[1].gate[0].gates[0].passed, true, 'Round 2 gate must stay passed');

  // mergeRunSnapshot must preserve newer SSE delta when an equal-version snapshot arrives without it.
  const withSse = {
    ...snap,
    events: [
      ...snap.events,
      { v: 1 as const, seq: 7, runId: run.id, stepId: 's-work-2', source: 'agent_reported' as const, kind: 'thinking.delta' as const, observedAt: now, payload: { summary: 'Live SSE thought' } },
    ],
  };
  const merged = mergeRunSnapshot(withSse, snap);
  assert.equal(merged.events.length, 7);
  assert.equal(merged.events[6].seq, 7);
  void fixture;
});

test('App synchronizes WorkflowGraph and LiveProcessCard bidirectionally and orders process before final reply', async (t) => {
  const dom = await installDomGlobals();
  const originalFetch = globalThis.fetch;
  const uncaughtErrors: unknown[] = [];

  const now = '2026-12-09T01:05:00.000Z';
  const fixture = createBootstrapFixture();
  const run = {
    id: 'run-sync',
    ticketId: 'ticket-sync',
    title: 'Sync graph and thinking',
    intent: 'Sync graph and thinking',
    baseSha: 'abc123',
    mandate: {
      hash: 'hash-sync',
      goal: 'Sync graph and thinking',
      allowedPaths: ['**/*'],
      forbiddenPaths: [],
      criteria: [],
      gateIds: ['unit-tests'],
      maxReworkRounds: 2,
    },
    state: 'succeeded' as const,
    reworkRound: 1,
    leaseEpoch: 2,
    version: 6,
    createdAt: now,
    updatedAt: now,
  };
  fixture.runs = [run];
  fixture.activeRun = {
    run,
    messages: [
      { id: 'm1', runId: run.id, role: 'user', content: 'Fix auth tests', createdAt: now },
      { id: 'm2', runId: run.id, role: 'commander', content: 'FINAL_DELIVERY_ANSWER', createdAt: now },
    ],
    steps: [
      { id: 's-plan', runId: run.id, logicalKey: 'plan', title: 'commander', description: 'plan', revision: 1, kind: 'plan', deps: [], role: 'commander', assignedProfileName: 'claude', state: 'succeeded', startedAt: now, finishedAt: now },
      { id: 's-work-1', runId: run.id, logicalKey: 'work', title: 'worker', description: 'w1', revision: 1, kind: 'work', deps: ['s-plan'], role: 'worker', assignedProfileName: 'codex', state: 'succeeded', startedAt: now, finishedAt: now },
      { id: 's-gate-1', runId: run.id, logicalKey: 'gate', title: 'Host acceptance gates', description: 'unit-tests', revision: 1, kind: 'gate', deps: ['s-work-1'], role: 'verifier', state: 'failed', startedAt: now, finishedAt: now },
      { id: 's-work-2', runId: run.id, logicalKey: 'work', title: 'worker', description: 'w2', revision: 2, kind: 'work', deps: ['s-gate-1'], role: 'worker', assignedProfileName: 'codex', state: 'succeeded', startedAt: now, finishedAt: now },
      { id: 's-gate-2', runId: run.id, logicalKey: 'gate', title: 'Host acceptance gates', description: 'unit-tests', revision: 2, kind: 'gate', deps: ['s-work-2'], role: 'verifier', state: 'succeeded', startedAt: now, finishedAt: now },
    ],
    attempts: [],
    verdicts: [],
    history: { steps: [], attempts: [], verdicts: [] },
    usageRecords: [],
    events: [
      { v: 1, seq: 1, runId: run.id, stepId: 's-gate-1', source: 'host_observed', kind: 'gate.finished', observedAt: now, payload: { gateId: 'unit-tests', passed: false, durationMs: 300, outputSnippet: 'ROUND_1_GATE_FAILURE' } },
      { v: 1, seq: 2, runId: run.id, stepId: 's-gate-2', source: 'host_observed', kind: 'gate.finished', observedAt: now, payload: { gateId: 'unit-tests', passed: true, durationMs: 250 } },
    ],
  };

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/bootstrap') {
      return new Response(JSON.stringify(fixture), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('/api/runs/')) {
      return new Response(JSON.stringify(fixture.activeRun), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | undefined;

  t.after(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
    }
    globalThis.fetch = originalFetch;
    dom.cleanup();
  });

  await act(async () => {
    root = dom.createRoot(container, {
      onUncaughtError(error) { uncaughtErrors.push(error); },
      onCaughtError(error) { uncaughtErrors.push(error); },
    });
    root.render(React.createElement(App));
  });
  await flush();

  assert.deepEqual(uncaughtErrors, []);
  const threadHtml = container.querySelector('.thread-inner')?.innerHTML ?? '';
  const userIdx = threadHtml.indexOf('Fix auth tests');
  const processIdx = threadHtml.indexOf('data-testid="live-process-card"');
  const finalIdx = threadHtml.indexOf('FINAL_DELIVERY_ANSWER');
  assert.ok(userIdx >= 0 && processIdx > userIdx && finalIdx > processIdx, 'LiveProcessCard must sit after user prompt and before final reply');

  // Round 1 gate node stays fail (red), Round 2 gate node stays pass (green)
  const gate1Node = container.querySelector('[data-flow-step-id="s-gate-1"]') as HTMLButtonElement | null;
  const gate2Node = container.querySelector('[data-flow-step-id="s-gate-2"]') as HTMLButtonElement | null;
  assert.ok(gate1Node && gate2Node, 'Both Round 1 and Round 2 gate nodes must exist in WorkflowGraph');
  assert.ok(gate1Node.className.includes('state-fail'), 'Round 1 gate node must stay failed');
  assert.ok(gate2Node.className.includes('state-pass'), 'Round 2 gate node must stay passed');

  // Clicking Round 1 gate node in WorkflowGraph highlights & expands s-gate-1 in LiveProcessCard
  await act(async () => {
    gate1Node.click();
  });
  await flush();
  const gate1StepRow = container.querySelector('[data-step-id="s-gate-1"]');
  assert.ok(gate1StepRow?.className.includes('is-selected'), 'Clicking Flow node must highlight matching step in LiveProcessCard');
  assert.match(gate1StepRow?.textContent ?? '', /ROUND_1_GATE_FAILURE/);

  // Clicking Round 2 gate node switches selection to s-gate-2
  await act(async () => {
    gate2Node.click();
  });
  await flush();
  const gate2StepRow = container.querySelector('[data-step-id="s-gate-2"]');
  assert.ok(gate2StepRow?.className.includes('is-selected'), 'Clicking Round 2 Flow node must highlight s-gate-2');
});

function sessionSnapshot(state: RunState, id = 'session-1', prompt = 'Prepare the release'): RunDetailSnapshot {
  const run = { ...createGoldenReplayFixture().runSnapshot.run, id, state, version: 1, title: prompt, intent: prompt };
  return {
    run, messages: [{ id: 'initial', runId: id, role: 'user', content: prompt, createdAt: run.createdAt }],
    steps: [], attempts: [], verdicts: [], events: [], usageRecords: [],
    history: { steps: [], attempts: [], verdicts: [] },
  };
}

async function mountSession(t: TestContext, initial: RunDetailSnapshot | undefined,
  reply: (path: string) => unknown, fixture = createBootstrapFixture()) {
  const dom = await installDomGlobals();
  const bootstrap = { ...fixture, runs: initial ? [initial.run] : [], activeRun: initial };
  const requests: { path: string; method: string; body?: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/bootstrap') return Response.json(bootstrap);
    requests.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json(await reply(path));
  });
  const root = dom.createRoot(document.body.appendChild(document.createElement('div')));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.cleanup();
  });
  await act(async () => root.render(<App />));
  return { requests, emitRunEvent: dom.emitRunEvent };
}

function button(label: string, scope: ParentNode = document.body) {
  const found = [...scope.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  assert.ok(found, `Missing button: ${label}`);
  return found;
}

async function typeInto(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  assert.ok(input);
  await act(async () => {
    // Set the native value like a user edit, bypassing React's instance value tracker.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('paused clarification collects both answers, resumes planning and orders the trace after the answer', async t => {
  const paused = sessionSnapshot('paused');
  const runId = paused.run.id;
  const createdAt = paused.run.createdAt;
  paused.pendingClarification = {
    id: 'decision-1', runId, createdAt, summary: 'Confirm the release details.',
    questions: [
      { id: 'q1', header: 'Channel', question: 'Which release channel?', allowCustom: false,
        options: [{ id: 'stable', label: 'Stable', description: 'General availability', recommended: true }] },
      { id: 'q2', header: 'Notes', question: 'What should the notes cover?', options: [] },
    ],
  };
  const planning = {
    ...paused, run: { ...paused.run, state: 'planning' as const, version: paused.run.version + 1 },
    pendingClarification: undefined, messages: [...paused.messages,
      { id: 'answers', runId, role: 'user' as const, content: 'Stable, include migration', createdAt },
      { id: 'reply', runId, role: 'commander' as const, content: 'Preparing the release plan', createdAt }],
  };
  const { requests } = await mountSession(t, paused, () => planning);
  const card = document.querySelector<HTMLElement>('.clarification-card')!;
  assert.match(card.textContent!, /1 \/ 2/);
  assert.match(card.textContent!, /Which release channel\?/);
  assert.match(card.textContent!, /Recommended/);
  assert.doesNotMatch(document.body.textContent!, /Dispatching agent|What should the notes cover/);
  assert.equal(card.querySelector('.clarification-custom'), null);
  assert.equal(button('Next').disabled, true);
  await act(async () => card.querySelector<HTMLInputElement>('input[type=radio]')!.click());
  await act(async () => button('Next').click());
  assert.match(card.textContent!, /2 \/ 2/);
  assert.match(card.textContent!, /What should the notes cover\?/);
  assert.equal(button('Confirm & continue').disabled, true);
  await typeInto('.clarification-custom', ' Include migration ');
  await act(async () => button('Back').click());
  const radio = card.querySelector<HTMLInputElement>('input[type=radio]')!;
  assert.ok(radio.checked);
  await act(async () => { radio.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const custom = card.querySelector<HTMLInputElement>('.clarification-custom')!;
  assert.equal(custom.value, ' Include migration ');
  await act(async () => {
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(enter, 'isComposing', { value: true });
    custom.dispatchEvent(enter);
  });
  assert.deepEqual(requests, []);
  await act(async () => button('Confirm & continue').click());
  assert.deepEqual(requests, [{ path: `/api/runs/${runId}/clarify`, method: 'POST', body: {
    clarificationId: 'decision-1', answers: [{ questionId: 'q1', optionId: 'stable' }, { questionId: 'q2', customText: 'Include migration' }],
  } }]);
  assert.equal(document.querySelector('.clarification-card'), null);
  assert.ok(document.querySelector('.process-card.is-running'));
  const trace = document.querySelector('.process-card')!;
  assert.match(trace.previousElementSibling!.textContent!, /Stable, include migration/);
  assert.match(trace.nextElementSibling!.textContent!, /Preparing the release plan/);
});

for (const location of ['.composer-bar', '.process-header-bar']) {
  test(`Stop in ${location} cancels the executing run and reopens the composer`, async t => {
    const executing = sessionSnapshot('executing');
    let finishCancel!: (value: RunDetailSnapshot) => void;
    const { requests } = await mountSession(t, executing, () => new Promise(resolve => { finishCancel = resolve; }));
    const composer = document.querySelector<HTMLTextAreaElement>('.composer-box textarea')!;
    assert.match(composer.placeholder, /click Stop/);
    assert.ok(button('Send').disabled);
    assert.ok(button('Stop', document.querySelector('.composer-bar')!));
    assert.ok(button('Stop', document.querySelector('.process-header-bar')!));
    await act(async () => button('Stop', document.querySelector(location)!).click());
    assert.deepEqual(requests, [{ path: '/api/runs/session-1/cancel', method: 'POST', body: undefined }]);
    assert.equal(document.querySelector('.process-header')!.getAttribute('aria-expanded'), 'true');
    await act(async () => finishCancel({
      ...executing, run: { ...executing.run, state: 'cancelled', version: executing.run.version + 1 },
    }));
    assert.match(document.querySelector('.stopped-hint')!.textContent!, /Stopped — you can continue/);
    assert.equal(document.querySelector('.stop-button, .prompt-failure, .process-card.is-running'), null);
    assert.equal(composer.readOnly, false);
    assert.match(composer.placeholder, /follow-up in this session/);
  });
}

test('decision events refresh immediately and Stop wins over a pending skip response', async t => {
  const initial = sessionSnapshot('planning');
  const runId = initial.run.id;
  const path = `/api/runs/${runId}`;
  let snapshot: RunDetailSnapshot = {
    ...initial, run: { ...initial.run, state: 'paused', version: 10 },
    pendingClarification: { id: 'd1', runId, createdAt: initial.run.createdAt,
      questions: [{ id: 'q1', question: 'Which format?', options: [] }] },
  };
  const resumed: RunDetailSnapshot = {
    ...initial, run: { ...initial.run, state: 'planning', version: 11 },
  };
  let finishSkip!: (value: RunDetailSnapshot) => void;
  const pendingSkip = new Promise<RunDetailSnapshot>(resolve => { finishSkip = resolve; });
  const { requests, emitRunEvent } = await mountSession(t, initial, url => {
    if (url === path) return snapshot;
    if (url === path + '/clarify') return pendingSkip;
    assert.equal(url, path + '/cancel');
    return { ...initial, run: { ...initial.run, state: 'cancelled', version: 12 } };
  });
  await act(async () => emitRunEvent({ runId, seq: 1, kind: 'decision.requested' }));
  await act(async () => button('Skip & proceed').click());
  assert.deepEqual(requests[1], { path: path + '/clarify', method: 'POST',
    body: { clarificationId: 'd1', answers: [], skip: true } });
  snapshot = resumed;
  await act(async () => emitRunEvent({ runId, seq: 2, kind: 'decision.resolved' }));
  assert.equal(document.querySelector('.clarification-card'), null);
  await act(async () => button('Stop', document.querySelector('.composer-bar')!).click());
  assert.ok(document.querySelector('.stopped-hint'));
  await act(async () => finishSkip(resumed));
  assert.ok(document.querySelector('.stopped-hint'));
  assert.deepEqual(requests.map(r => r.path), [path, path + '/clarify', path, path + '/cancel']);
});

test('follow-up uses the same run until New session explicitly starts a fresh conversation', async t => {
  const succeeded = sessionSnapshot('succeeded');
  const continued = sessionSnapshot('planning', succeeded.run.id, 'Add release notes');
  continued.messages = [...succeeded.messages, { ...continued.messages[0], id: 'follow-up' }];
  const fresh = sessionSnapshot('planning', 'session-2', 'Build a new project');
  const { requests } = await mountSession(t, succeeded, path => path === '/api/runs' ? fresh : continued);
  await typeInto('.composer-box textarea', 'Add release notes');
  await act(async () => button('Send').click());
  assert.deepEqual(requests, [{ path: '/api/runs/session-1/messages', method: 'POST',
    body: { message: 'Add release notes', autoApprove: false, mode: 'auto', tokenProfile: 'balanced' } }]);
  assert.deepEqual([...document.querySelectorAll('.msg-user-pill')].map(el => el.textContent),
    ['Prepare the release', 'Add release notes']);
  await act(async () => button('New session').click());
  assert.ok(document.querySelector('.empty-hero'));
  assert.equal(document.querySelector('.msg-user-pill, .process-card'), null);
  await typeInto('.composer-box textarea', 'Build a new project');
  await act(async () => button('Run').click());
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { path: '/api/runs', method: 'POST', body: {
    intent: 'Build a new project', autoApprove: false, mode: 'auto', tokenProfile: 'balanced',
  } });
  assert.equal(document.querySelector('.msg-user-pill')!.textContent, 'Build a new project');
  assert.equal(document.querySelectorAll('.task-row').length, 2);
});

async function fileOption(path: string) {
  const deadline = Date.now() + 2000;
  while (!document.querySelector('[role="option"]') && Date.now() < deadline) await flush();
  return button(path, document.querySelector('.file-picker-popover')!);
}

test('composer sends mode, profile and pins on create and follow-up, and keeps pending choices across live updates', async t => {
  const fixture = createBootstrapFixture();
  fixture.config.features.tokenProfile = 'max';
  const snapshot = sessionSnapshot('succeeded');
  Object.assign(snapshot.run, { mode: 'chat', tokenProfile: 'eco', contextFiles: ['src/auth.ts'] });
  const { requests, emitRunEvent } = await mountSession(t, undefined, path => {
    if (path.startsWith('/api/files')) return ['src/app.ts', 'src/auth.ts'];
    if (path === '/api/config') return fixture.config;
    return snapshot;
  }, fixture);
  assert.equal(button('Max').getAttribute('aria-pressed'), 'true');
  await act(async () => button('Chat').click());
  await act(async () => button('Eco').click());
  assert.equal(document.querySelector('.composer-bar input[type="checkbox"]'), null);
  assert.deepEqual(requests[0], { path: '/api/config', method: 'PUT', body: {
    ...fixture.config, features: { ...fixture.config.features, tokenProfile: 'eco' },
  } });
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Pin file context"]')!.click());
  const authFile = await fileOption('src/auth.ts');
  await act(async () => authFile.click());
  assert.match(document.querySelector('button.pinned-file-chip')!.textContent!, /src\/auth.ts/);
  assert.ok(requests.some(r => r.path === '/api/files' && r.method === 'GET'));
  const textarea = '.composer-box textarea';
  await typeInto(textarea, 'Explain auth');
  await act(async () => button('Run').click());
  const options = { autoApprove: false, mode: 'chat', tokenProfile: 'eco', contextFiles: ['src/auth.ts'] };
  assert.deepEqual(requests.at(-1), { path: '/api/runs', method: 'POST', body: { intent: 'Explain auth', ...options } });
  assert.equal(document.querySelector('button.pinned-file-chip'), null);
  assert.match(document.querySelector('.run-context-files')!.textContent!, /src\/auth.ts/);
  await act(async () => button('Build').click());
  await act(async () => button('Max').click());
  await act(async () => emitRunEvent({ runId: snapshot.run.id, seq: 1, kind: 'message.final' }));
  assert.equal(button('Build').getAttribute('aria-pressed'), 'true');
  assert.equal(button('Max').getAttribute('aria-pressed'), 'true');
  await act(async () => button('Chat').click());
  await act(async () => button('Eco').click());
  await typeInto(textarea, 'Review @src/a');
  await fileOption('src/auth.ts');
  assert.ok(requests.some(r => r.path === '/api/files?q=src%2Fa'));
  const input = document.querySelector<HTMLTextAreaElement>(textarea)!;
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowDown', 'Enter']) {
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
  }
  assert.equal(input.value.trim(), 'Review');
  assert.equal(document.querySelector('.file-picker-popover'), null);
  await act(async () => button('Send').click());
  assert.deepEqual(requests.at(-1), { path: '/api/runs/session-1/messages', method: 'POST',
    body: { message: 'Review', ...options } });
  assert.equal(document.querySelector('button.pinned-file-chip'), null);
});

test('run savings open the Usage drawer with current project totals', async t => {
  const run = sessionSnapshot('succeeded');
  run.run.tokenSavings = { savedInputTokens: 1800, skippedWorkerCalls: 1, skippedVerifierCalls: 2,
    distilledDiffChars: 4200, compactedHistoryChars: 3000, deltaResumes: 4 };
  const fixture = createBootstrapFixture();
  await mountSession(t, run, () => run, fixture);
  const badge = button('Saved ~1.8k tok');
  assert.match(badge.title, /1 worker, 2 verifier.*4200 chars.*3000 chars.*4/);
  Object.assign(fixture.usageSummary, { totalSavedTokens: 5200, skippedLlmCalls: 8 });
  await act(async () => badge.click());
  const metric = [...document.querySelectorAll('.drawer-panel .metric-card')].find(el =>
    el.querySelector('.metric-label')?.textContent === 'Tokens Saved');
  assert.equal(metric?.querySelector('.metric-value')?.textContent, '5.2k');
  assert.equal(metric?.querySelector('.metric-sub')?.textContent, '8 skipped LLM calls');
});

test('selecting Ultra persists the profile and sends it on create and follow-up', async t => {
  const fixture = createBootstrapFixture();
  const run = sessionSnapshot('succeeded');
  run.run.tokenProfile = 'ultra';
  const { requests } = await mountSession(t, undefined, path => path === '/api/config' ? fixture.config : run, fixture);
  const profiles = document.querySelector('[aria-label="Token profile"]')!;
  assert.deepEqual([...profiles.querySelectorAll('button')].map(b => b.textContent), ['Eco', 'Balanced', 'Ultra', 'Max']);
  const ultra = button('Ultra', profiles);
  await act(async () => ultra.click());
  assert.equal(ultra.getAttribute('aria-pressed'), 'true');
  assert.match(ultra.title, /zero-token repo map.*automatic quota failover/);
  await typeInto('.composer-box textarea', 'Create a plan');
  await act(async () => button('Run').click());
  await typeInto('.composer-box textarea', 'Revise the plan');
  await act(async () => button('Send').click());
  const options = { autoApprove: false, mode: 'auto', tokenProfile: 'ultra' };
  assert.deepEqual(requests, [
    { path: '/api/config', method: 'PUT', body: { ...fixture.config, features: { ...fixture.config.features, tokenProfile: 'ultra' } } },
    { path: '/api/runs', method: 'POST', body: { intent: 'Create a plan', ...options } },
    { path: '/api/runs/session-1/messages', method: 'POST', body: { message: 'Revise the plan', ...options } },
  ]);
});

test('Ultra step badges appear on the same step in both views and the savings pill explains all four counters', async t => {
  const run = sessionSnapshot('executing');
  run.steps = [{ ...createGoldenReplayFixture().runSnapshot.steps[0], id: 'relayed', kind: 'work', runId: run.run.id,
    state: 'running', failoverFrom: 'codex', escalatedEffort: 'high' }];
  run.run.tokenSavings = { savedInputTokens: 0, skippedWorkerCalls: 0, skippedVerifierCalls: 0, distilledDiffChars: 0,
    compactedHistoryChars: 0, deltaResumes: 0, quotaFailovers: 1, repoMapBriefs: 2, effortEscalations: 3, crossModelReviews: 4 };
  await mountSession(t, run, () => run);
  for (const selector of ['.process-card [data-step-id="relayed"]', '.flow-node[data-flow-step-id="relayed"]']) {
    const row = document.querySelector(selector);
    assert.ok(row, selector);
    const relay = row.querySelector<HTMLElement>('.step-relay-badge');
    assert.equal(relay?.textContent, '⚡ ← codex');
    assert.match(relay.title, /from codex.*quota/);
    const effort = row.querySelector<HTMLElement>('.step-effort-badge');
    assert.equal(effort?.textContent, '↑ high');
    assert.match(effort.title, /Adaptive escalation.*high/);
  }
  const pill = document.querySelector<HTMLButtonElement>('.savings-pill')!;
  assert.match(pill.title, /Quota failovers: 1 · Repo map briefs: 2 · Effort escalations: 3 · Cross-model reviews: 4/);
});

test('Usage shows auto-relays and counts healthy live pools once across quota windows', async t => {
  const fixture = createBootstrapFixture();
  fixture.preferences = { usagePlacement: 'header' };
  const window = { id: 'codex-daily', poolId: 'codex', provider: 'Codex', label: 'Daily', windowKind: 'daily' as const,
    unit: 'percent' as const, confidence: 'exact' as const, observedAt: new Date().toISOString(), source: 'test', remainingPct: 80 };
  let refreshed = [{ ...window, remainingPct: 5 }];
  await mountSession(t, undefined, () => refreshed, fixture);
  fixture.quotas.push(window, { ...window, id: 'codex-weekly', windowKind: 'weekly', remainingPct: 95 },
    { ...window, id: 'claude', poolId: 'claude', provider: 'Claude', remainingPct: 66 },
    { ...window, id: 'unknown', poolId: 'unknown', remainingPct: undefined },
    { ...window, id: 'stale', stale: true, remainingPct: 0 },
    { ...window, id: 'expired', resetsAt: '2000-01-01T00:00:00Z', remainingPct: 0 });
  Object.assign(fixture.usageSummary, { skippedLlmCalls: 2, totalQuotaFailovers: 1 });
  await act(async () => document.querySelector<HTMLButtonElement>('button[title="Usage"]')!.click());
  const banner = document.querySelector('.drawer-panel .relay-banner')!;
  assert.match(banner.textContent!, /Combined pool relay: 2\/2 healthy · avg 73% remaining/);
  assert.match(banner.textContent!, /healthy pool on HTTP 429 or quota exhaustion/);
  const metric = [...document.querySelectorAll('.metric-card')].find(el => el.querySelector('.metric-label')?.textContent === 'Tokens Saved');
  assert.equal(metric?.querySelector('.metric-sub')?.textContent, '2 skipped LLM calls · 1 auto-relay');
  await act(async () => button('Refresh').click());
  assert.match(banner.textContent!, /0\/1 healthy · avg 5% remaining/);
  refreshed = [];
  await act(async () => button('Refresh').click());
  assert.equal(document.querySelector('.relay-banner'), null);
});

test('Instructions opens project memory by its localized label and saves edits and clears through the file API', async t => {
  const fixture = createBootstrapFixture();
  fixture.preferences = { locale: 'zh' };
  const shared = { scope: 'project-shared' as const, id: 'project-shared', label: 'project-shared',
    path: '.drongo/agent.md', readOnly: false, exists: true, byteLength: 7 };
  const memory = { ...shared, scope: 'project-memory' as const, id: 'project-memory', label: 'project-memory', path: '.drongo/memory.md' };
  fixture.instructionsTree = [shared, memory];
  const { requests } = await mountSession(t, undefined, path => path.endsWith('project-shared')
    ? { node: shared, content: 'Shared rules' } : { node: memory, content: 'Saved context' }, fixture);
  await act(async () => button('指令规则').click());
  const label = '项目持久记忆 (.drongo/memory.md)';
  const entry = [...document.querySelectorAll<HTMLButtonElement>('.inst-rail button')].find(b => b.textContent?.includes(label));
  assert.ok(entry);
  await act(async () => entry.click());
  assert.ok(requests.some(r => r.method === 'GET' && r.path === '/api/instructions/file?scope=project-memory'));
  const editor = document.querySelector<HTMLTextAreaElement>('.inst-editor-area')!;
  assert.equal(editor.getAttribute('aria-label'), label);
  assert.match(document.querySelector('#project-memory-hint')!.textContent!, /跨会话记忆.*编辑或清空/);
  assert.equal(editor.value, 'Saved context');
  for (const content of ['Updated context', '']) {
    await typeInto('.inst-editor-area', content);
    await act(async () => button('保存').click());
    assert.deepEqual(requests.at(-1), { path: '/api/instructions/file', method: 'PUT', body: { scope: 'project-memory', content } });
  }
});

test('file picker ignores late results, preserves pins on send failure, and resets on New Task', async t => {
  let finishSlow!: (files: string[]) => void;
  const slowResult = new Promise<string[]>(resolve => { finishSlow = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  await mountSession(t, undefined, path => {
    if (path === '/api/files?q=old') { markStarted(); return slowResult; }
    if (path === '/api/files?q=new') return ['new.ts'];
    throw new Error('Run unavailable');
  });
  const textarea = '.composer-box textarea';
  await typeInto(textarea, 'Fix @old');
  await started;
  await typeInto(textarea, 'Fix @new');
  const option = await fileOption('new.ts');
  await act(async () => finishSlow(['old.ts']));
  assert.equal(document.querySelector('[role="listbox"]')!.textContent, 'new.ts');
  await act(async () => option.click());
  await act(async () => button('Run').click());
  assert.equal(document.querySelector<HTMLTextAreaElement>(textarea)!.value.trim(), 'Fix');
  assert.match(document.querySelector('button.pinned-file-chip')!.textContent!, /new\.ts/);
  await act(async () => document.querySelector<HTMLButtonElement>('[title="New Task"]')!.click());
  assert.equal(document.querySelector('button.pinned-file-chip'), null);
  assert.equal(document.querySelector<HTMLTextAreaElement>(textarea)!.value, '');
});

test('Copy on historical and latest Commander replies writes the original Markdown', async t => {
  const run = sessionSnapshot('succeeded');
  const first = '**First**\n\n- one';
  const last = '## Result\n\n`code`';
  const user = run.messages[0];
  run.messages.push({ ...user, id: 'c1', role: 'commander', content: first }, { ...user, id: 'u2' },
    { ...user, id: 'c2', role: 'commander', content: last });
  await mountSession(t, run, () => run);
  const clipboard = t.mock.method(navigator.clipboard, 'writeText', async () => {});
  const controls = [...document.querySelectorAll<HTMLButtonElement>('.msg-label .msg-copy-btn')];
  assert.equal(controls.length, 2);
  for (const control of controls) {
    await act(async () => control.click());
    assert.equal(control.textContent, 'Copied');
  }
  assert.deepEqual(clipboard.mock.calls.map(call => call.arguments[0]), [first, last]);
});

test('MarkdownContent renders GFM tables with <br>, headings, bold, code blocks, and neutralizes XSS', async t => {
  const dom = await installDomGlobals();
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | undefined;
  t.after(async () => {
    if (root) await act(async () => { root!.unmount(); });
    dom.cleanup();
  });

  const md = [
    '## 一、推荐方向',
    '',
    '下面整理了 **4 个方向** 以及 `ARM64` 方案：',
    '',
    '---',
    '',
    '| 推荐项目 | 说明 |',
    '| :--- | :--- |',
    '| **1. 冒险岛怀旧私服**<br>*(Cosmic / HeavenMS)* | 2D 横版刷图 |',
    '| **2. 仙境传说 RO** | [官网](https://example.com) / [bad](javascript:alert(1)) |',
    '',
    '```bash',
    'npm run build',
    '```',
    '',
    '<script>window.__xss = true</script>',
  ].join('\n');

  await act(async () => {
    root = dom.createRoot(container);
    root.render(React.createElement(MarkdownContent, { content: md }));
  });

  assert.equal(container.querySelector('h2')?.textContent, '一、推荐方向');
  assert.ok(container.querySelector('hr'), 'Expected horizontal rule');
  const table = container.querySelector('table.md-table');
  assert.ok(table, 'Expected GFM table');
  assert.equal(table.querySelectorAll('tbody tr').length, 2);
  assert.ok(table.querySelector('tbody td strong')?.textContent?.includes('1. 冒险岛怀旧私服'));
  assert.ok(table.querySelector('tbody td br'), 'Expected <br> inside GFM table cell');
  assert.equal(container.querySelector('pre code')?.textContent, 'npm run build');
  const links = [...container.querySelectorAll('a')];
  assert.equal(links.length, 1, 'Unsafe javascript: link must not render as <a>');
  assert.equal(links[0].getAttribute('href'), 'https://example.com');
  assert.equal(container.querySelector('script'), null, 'Raw <script> must never be injected as HTML');
  assert.match(container.textContent ?? '', /<script>window\.__xss = true<\/script>/);
});

test('Paused run with Commander Markdown overview renders formatted table AND floating ClarificationCard above composer', async t => {
  const paused = sessionSnapshot('paused');
  paused.messages = [
    ...paused.messages,
    {
      id: 'm-overview',
      runId: paused.run.id,
      role: 'commander',
      content: '## 推荐方向\n\n| 推荐项目 | 说明 |\n| :--- | :--- |\n| **1. 冒险岛** | 2D 横版 |\n| **2. RO** | 经典刷宝 |',
      createdAt: '2026-12-09T01:00:02.000Z',
    },
  ];
  paused.pendingClarification = {
    id: 'clar-md-1',
    runId: paused.run.id,
    summary: '请选择 **首选方向**',
    createdAt: '2026-12-09T01:00:02.000Z',
    questions: [
      {
        id: 'q1',
        header: '方向',
        question: '你想先从哪一个方向开始？',
        options: [
          { id: 'o1', label: '冒险岛', description: '2D 横版', recommended: true },
          { id: 'o2', label: 'RO', description: '经典刷宝' },
        ],
        allowCustom: true,
      },
    ],
  };

  await mountSession(t, paused, () => paused);
  assert.ok(document.querySelector('.msg-assistant-body table.md-table'), 'Commander overview should render as formatted GFM table');
  const card = document.querySelector('[data-testid="clarification-card"]');
  assert.ok(card, 'Floating ClarificationCard must render above the composer');
  assert.deepEqual([...card.querySelectorAll('.clarification-keycap')].map(el => el.textContent), ['1', '2']);
  assert.ok(card.querySelector('.clarification-summary strong')?.textContent === '首选方向');
});
