import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import type { BootstrapResponse, DiscoveredModels } from '@drongo/protocol';
import App from './App';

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

function installDomGlobals() {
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
  setGlobal(
    'EventSource',
    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      close() {}
    }
  );

  return {
    win,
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
  const dom = installDomGlobals();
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
    root = createRoot(container, {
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
  const dom = installDomGlobals();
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
    root = createRoot(container, {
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
  const dom = installDomGlobals();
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
    root = createRoot(container, {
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
  assert.match(text, /Bash · npm test/);
  assert.match(text, /TypeScript error in LoginForm\.tsx/);
  assert.doesNotMatch(text, /OLD_ROUND_ERROR_SHOULD_NOT_APPEAR/);
});
