import type {
  AgentEvent,
  Attempt,
  GateCommandResult,
  RunDetailSnapshot,
  Step,
  StepKind,
  Verdict,
} from '@drongo/protocol';

export const ACTIVE_RUN_STATES = new Set([
  'queued',
  'planning',
  'executing',
  'verifying',
  'integrating',
]);

export type StepTimelineEntry =
  | {
      id: string;
      seq: number;
      kind: 'thought';
      text: string;
    }
  | {
      id: string;
      seq: number;
      kind: 'tool';
      callId?: string;
      name: string;
      target?: string;
      status: 'running' | 'done';
      finishedSeq?: number;
    }
  | {
      id: string;
      seq: number;
      kind: 'gate';
      gateId: string;
      passed: boolean;
      durationMs?: number;
      snippet?: string;
    }
  | {
      id: string;
      seq: number;
      kind: 'verdict';
      decision: string;
      summary: string;
      candidateSha?: string;
    }
  | {
      id: string;
      seq: number;
      kind: 'error';
      text: string;
    };

export interface StepTraceModel {
  step: Step;
  entries: StepTimelineEntry[];
  attempts: Attempt[];
  verdicts: Verdict[];
  gates: {
    seq: number;
    gateId: string;
    passed: boolean;
    durationMs?: number;
    snippet?: string;
  }[];
  errors: { seq: number; text: string }[];
  streamingText: string;
  thoughtCount: number;
  toolCount: number;
  runningTool?: string;
  durationMs?: number;
  hasIssue: boolean;
}

export interface WorkflowRoundModel {
  round: number;
  work: StepTraceModel[];
  gate: StepTraceModel[];
  verify: StepTraceModel[];
  hasFailedGate: boolean;
  verdictDecision?: string;
}

export interface RunTraceViewModel {
  isRunning: boolean;
  hasIssues: boolean;
  traces: StepTraceModel[];
  traceById: Map<string, StepTraceModel>;
  planSteps: StepTraceModel[];
  rounds: WorkflowRoundModel[];
  looseGates: {
    seq: number;
    gateId: string;
    passed: boolean;
    durationMs?: number;
    snippet?: string;
  }[];
  looseErrors: { seq: number; text: string }[];
  totalTools: number;
  runningStepId?: string;
  defaultSelectedStepId?: string;
  deliverState: 'upcoming' | 'running' | 'succeeded' | 'failed';
  headline: {
    stage?: StepKind;
    agent?: string;
    detail?: string;
    failedGates?: number;
    totalGates?: number;
    firstFailedGate?: string;
  };
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asTrimmedStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asRawStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseToolEvent(event: AgentEvent): {
  callId?: string;
  name: string;
  target?: string;
} {
  const payload = asObj(event.payload);
  const detail = asObj(payload.detail);
  const input = asObj(
    detail.input ?? detail.args ?? detail.arguments ?? asObj(detail.state).input
  );
  const callId =
    asTrimmedStr(detail.id) ??
    asTrimmedStr(detail.call_id) ??
    asTrimmedStr(detail.tool_use_id) ??
    asTrimmedStr(detail.toolUseId) ??
    asTrimmedStr(payload.callId);
  const name =
    asTrimmedStr(detail.name) ??
    asTrimmedStr(detail.tool) ??
    asTrimmedStr(detail.toolName) ??
    asTrimmedStr(detail.tool_name) ??
    asTrimmedStr(detail.type) ??
    asTrimmedStr(payload.summary) ??
    'tool';
  const rawArg =
    asTrimmedStr(input.command) ??
    asTrimmedStr(detail.command) ??
    asTrimmedStr(input.file_path) ??
    asTrimmedStr(input.path) ??
    asTrimmedStr(detail.path) ??
    asTrimmedStr(input.pattern) ??
    asTrimmedStr(input.query) ??
    asTrimmedStr(input.url);
  const target = rawArg ? rawArg.replace(/\s+/g, ' ').slice(0, 96) : undefined;
  return { callId, name, target };
}

function extractErrorText(event: AgentEvent): string {
  const payload = asObj(event.payload);
  const text =
    asTrimmedStr(payload.summary) ??
    asTrimmedStr(payload.error) ??
    asTrimmedStr(payload.message) ??
    asTrimmedStr(payload.reason);
  if (!text) return 'Execution error';
  return text.split(/\r?\n/).slice(0, 3).join(' ').slice(0, 260);
}

function computeDurationMs(step: Step): number | undefined {
  if (!step.startedAt) return undefined;
  const start = Date.parse(step.startedAt);
  if (!Number.isFinite(start)) return undefined;
  const end = step.finishedAt ? Date.parse(step.finishedAt) : undefined;
  if (end !== undefined && Number.isFinite(end)) {
    return Math.max(0, end - start);
  }
  return undefined;
}

export function formatDuration(ms?: number): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

/** Merge an incoming snapshot with any higher-seq SSE events already buffered locally. */
export function mergeRunSnapshot(
  prev: RunDetailSnapshot | undefined,
  incoming: RunDetailSnapshot
): RunDetailSnapshot {
  if (!prev || prev.run.id !== incoming.run.id) return incoming;
  if (prev.run.version > incoming.run.version) return prev;

  const bySeq = new Map<number, AgentEvent>();
  for (const ev of prev.events) bySeq.set(ev.seq, ev);
  for (const ev of incoming.events) bySeq.set(ev.seq, ev);
  const mergedEvents = [...bySeq.values()].sort((a, b) => a.seq - b.seq);

  return {
    ...incoming,
    events: mergedEvents,
  };
}

/** Decide whether a raw streaming preview is human-readable prose vs raw JSON protocol output. */
export function isReadableStreamPreview(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('```json') || trimmed.startsWith('~~~json')) {
    return false;
  }
  return true;
}

export function buildRunTrace(activeRun: RunDetailSnapshot): RunTraceViewModel {
  const isRunning = ACTIVE_RUN_STATES.has(activeRun.run.state);
  const traceById = new Map<string, StepTraceModel>();

  for (const step of activeRun.steps) {
    traceById.set(step.id, {
      step,
      entries: [],
      attempts: [],
      verdicts: [],
      gates: [],
      errors: [],
      streamingText: '',
      thoughtCount: 0,
      toolCount: 0,
      durationMs: computeDurationMs(step),
      hasIssue: step.state === 'failed',
    });
  }

  for (const att of activeRun.attempts) {
    const tr = traceById.get(att.stepId);
    if (tr) tr.attempts.push(att);
  }

  for (const v of activeRun.verdicts) {
    const tr = traceById.get(v.stepId);
    if (tr) {
      tr.verdicts.push(v);
      if (v.decision === 'REJECT') tr.hasIssue = true;
    }
  }

  const currentStepIds = new Set(activeRun.steps.map((s) => s.id));
  const currentAttemptEpochs = activeRun.attempts.map((a) => a.leaseEpoch);
  const minEpoch = currentAttemptEpochs.length
    ? Math.min(...currentAttemptEpochs)
    : (activeRun.steps[0]?.sessionStartEpoch ?? activeRun.run.leaseEpoch);

  const sortedEvents = [...activeRun.events].sort((a, b) => a.seq - b.seq);

  let roundStartSeq = 0;
  for (const ev of sortedEvents) {
    if (
      ev.kind === 'state.changed' &&
      (ev.payload.state === 'planning' || ev.payload.state === 'queued')
    ) {
      roundStartSeq = ev.seq;
    }
  }
  const firstStepSeq = sortedEvents.find(
    (ev) => ev.stepId && currentStepIds.has(ev.stepId)
  )?.seq;
  if (firstStepSeq !== undefined && firstStepSeq < roundStartSeq) {
    roundStartSeq = firstStepSeq;
  }

  const scopedEvents = sortedEvents.filter((ev) => {
    if (ev.stepId) return currentStepIds.has(ev.stepId);
    if (ev.seq < roundStartSeq) return false;
    if (ev.epoch !== undefined) return ev.epoch >= minEpoch;
    return true;
  });

  const looseGates: RunTraceViewModel['looseGates'] = [];
  const looseErrors: RunTraceViewModel['looseErrors'] = [];
  let totalTools = 0;
  let hasIssues = activeRun.run.state === 'failed';

  // Helper for legacy runs where gate.finished was emitted without stepId:
  // match the gate step whose window contains this event, without ever mixing rounds.
  const gateSteps = activeRun.steps.filter((s) => s.kind === 'gate');
  const findLegacyGateTrace = (ev: AgentEvent): StepTraceModel | undefined => {
    if (gateSteps.length === 0) return undefined;
    const evTime = Date.parse(ev.observedAt);
    if (Number.isFinite(evTime)) {
      let best: Step | undefined;
      for (const gs of gateSteps) {
        const start = gs.startedAt ? Date.parse(gs.startedAt) : NaN;
        if (Number.isFinite(start) && start <= evTime + 2000) {
          best = gs;
        }
      }
      if (best) return traceById.get(best.id);
    }
    if (gateSteps.length === 1) return traceById.get(gateSteps[0].id);
    return undefined;
  };

  for (const ev of scopedEvents) {
    const trace = ev.stepId ? traceById.get(ev.stepId) : undefined;

    if (ev.kind === 'thinking.delta') {
      const chunk = asRawStr(ev.payload.summary ?? ev.payload.text);
      if (trace && chunk.length > 0) {
        const last = trace.entries[trace.entries.length - 1];
        if (last && last.kind === 'thought') {
          if (last.text.length < 16000) {
            last.text += chunk;
          }
        } else {
          trace.thoughtCount += 1;
          trace.entries.push({
            id: `thought-${ev.seq}`,
            seq: ev.seq,
            kind: 'thought',
            text: chunk,
          });
        }
      }
    } else if (ev.kind === 'message.delta') {
      const chunk = asRawStr(ev.payload.summary ?? ev.payload.text);
      if (trace && chunk.length > 0) {
        trace.streamingText = (trace.streamingText + chunk).slice(-2000);
      }
    } else if (ev.kind === 'tool.started') {
      totalTools += 1;
      if (trace) {
        const parsed = parseToolEvent(ev);
        trace.toolCount += 1;
        trace.entries.push({
          id: `tool-${ev.seq}`,
          seq: ev.seq,
          kind: 'tool',
          callId: parsed.callId,
          name: parsed.name,
          target: parsed.target,
          status: 'running',
        });
      }
    } else if (ev.kind === 'tool.finished') {
      if (trace) {
        const parsed = parseToolEvent(ev);
        let matched: Extract<StepTimelineEntry, { kind: 'tool' }> | undefined;
        for (let idx = trace.entries.length - 1; idx >= 0; idx--) {
          const entry = trace.entries[idx];
          if (entry.kind !== 'tool' || entry.status !== 'running') continue;
          if (parsed.callId && entry.callId && parsed.callId === entry.callId) {
            matched = entry;
            break;
          }
          if (!parsed.callId && entry.name === parsed.name) {
            matched = entry;
            break;
          }
        }
        if (!matched) {
          for (let idx = trace.entries.length - 1; idx >= 0; idx--) {
            const entry = trace.entries[idx];
            if (entry.kind === 'tool' && entry.status === 'running') {
              matched = entry;
              break;
            }
          }
        }
        if (matched) {
          matched.status = 'done';
          matched.finishedSeq = ev.seq;
          if (!matched.target && parsed.target) matched.target = parsed.target;
        } else {
          totalTools += 1;
          trace.toolCount += 1;
          trace.entries.push({
            id: `tool-${ev.seq}`,
            seq: ev.seq,
            kind: 'tool',
            callId: parsed.callId,
            name: parsed.name,
            target: parsed.target,
            status: 'done',
            finishedSeq: ev.seq,
          });
        }
      }
    } else if (ev.kind === 'gate.finished') {
      const passed = Boolean(ev.payload.passed);
      if (!passed) hasIssues = true;
      const gateItem = {
        seq: ev.seq,
        gateId: asTrimmedStr(ev.payload.gateId) ?? 'gate',
        passed,
        durationMs: typeof ev.payload.durationMs === 'number' ? ev.payload.durationMs : undefined,
        snippet: !passed ? asTrimmedStr(ev.payload.outputSnippet)?.slice(0, 220) : undefined,
      };
      const targetTrace = trace ?? findLegacyGateTrace(ev);
      if (targetTrace) {
        if (!passed) targetTrace.hasIssue = true;
        targetTrace.gates.push(gateItem);
        targetTrace.entries.push({
          id: `gate-${ev.seq}`,
          seq: ev.seq,
          kind: 'gate',
          gateId: gateItem.gateId,
          passed: gateItem.passed,
          durationMs: gateItem.durationMs,
          snippet: gateItem.snippet,
        });
      } else {
        looseGates.push(gateItem);
      }
    } else if (ev.kind === 'verdict.recorded') {
      const decision = asTrimmedStr(ev.payload.decision) ?? 'UNKNOWN';
      if (decision === 'REJECT') hasIssues = true;
      if (trace) {
        if (decision === 'REJECT') trace.hasIssue = true;
        trace.entries.push({
          id: `verdict-${ev.seq}`,
          seq: ev.seq,
          kind: 'verdict',
          decision,
          summary: asTrimmedStr(ev.payload.summary) ?? '',
          candidateSha: asTrimmedStr(ev.payload.candidateSha),
        });
      }
    } else if (ev.kind === 'error') {
      hasIssues = true;
      const text = extractErrorText(ev);
      if (trace) {
        trace.hasIssue = true;
        if (!trace.errors.some((e) => e.text === text)) {
          trace.errors.push({ seq: ev.seq, text });
          trace.entries.push({
            id: `err-${ev.seq}`,
            seq: ev.seq,
            kind: 'error',
            text,
          });
        }
      } else if (!looseErrors.some((e) => e.text === text)) {
        looseErrors.push({ seq: ev.seq, text });
      }
    } else if (
      ev.kind === 'state.changed' &&
      asTrimmedStr(ev.payload.state) === 'failed' &&
      activeRun.run.state === 'failed'
    ) {
      const reason = asTrimmedStr(ev.payload.error) ?? asTrimmedStr(ev.payload.reason);
      if (reason && !looseErrors.some((e) => e.text === reason)) {
        hasIssues = true;
        looseErrors.push({ seq: ev.seq, text: reason.slice(0, 260) });
      }
    }
  }

  // Augment failed attempts and recorded verdicts if missing from event stream (e.g. fixture/older runs).
  for (const trace of traceById.values()) {
    for (const att of trace.attempts) {
      if (att.outcome === 'failed' && (att.errorMessage?.trim() || att.summary?.trim())) {
        hasIssues = true;
        trace.hasIssue = true;
        const text = (att.errorMessage || att.summary || '')
          .trim()
          .split(/\r?\n/)
          .slice(0, 2)
          .join(' ')
          .slice(0, 260);
        if (text && !trace.errors.some((e) => e.text === text)) {
          trace.errors.push({ seq: Number.MAX_SAFE_INTEGER, text });
          trace.entries.push({
            id: `att-err-${att.id}`,
            seq: Number.MAX_SAFE_INTEGER,
            kind: 'error',
            text,
          });
        }
      }
    }

    if (
      trace.verdicts.length > 0 &&
      !trace.entries.some((e) => e.kind === 'verdict')
    ) {
      for (const v of trace.verdicts) {
        if (v.decision === 'REJECT') {
          hasIssues = true;
          trace.hasIssue = true;
        }
        trace.entries.push({
          id: `verdict-rec-${v.id}`,
          seq: Number.MAX_SAFE_INTEGER - 1,
          kind: 'verdict',
          decision: v.decision,
          summary: v.summary,
          candidateSha: v.candidateSha,
        });
      }
    }

    // If a gate step has no gate.finished events (e.g. historical run), try matching verdict's gateResults
    // ONLY from a verify step that depends on this gate step or shares its revision.
    if (trace.step.kind === 'gate' && trace.gates.length === 0) {
      const matchingVerify = activeRun.steps.find(
        (s) =>
          s.kind === 'verify' &&
          (s.deps.includes(trace.step.id) || s.revision === trace.step.revision)
      );
      const v = matchingVerify
        ? activeRun.verdicts.find((vd) => vd.stepId === matchingVerify.id)
        : undefined;
      if (v && v.gateResults.length > 0) {
        v.gateResults.forEach((g: GateCommandResult, idx: number) => {
          if (!g.passed) {
            hasIssues = true;
            trace.hasIssue = true;
          }
          trace.gates.push({
            seq: idx,
            gateId: g.gateId,
            passed: g.passed,
            durationMs: g.durationMs,
            snippet: !g.passed ? g.outputSnippet?.slice(0, 220) : undefined,
          });
          trace.entries.push({
            id: `gate-fallback-${trace.step.id}-${idx}`,
            seq: idx,
            kind: 'gate',
            gateId: g.gateId,
            passed: g.passed,
            durationMs: g.durationMs,
            snippet: !g.passed ? g.outputSnippet?.slice(0, 220) : undefined,
          });
        });
      }
    }

    // Resolve any lingering 'running' tools once step is no longer active.
    if (trace.step.state !== 'running') {
      for (const entry of trace.entries) {
        if (entry.kind === 'tool' && entry.status === 'running') {
          entry.status = 'done';
        }
      }
    } else {
      const activeTool = [...trace.entries]
        .reverse()
        .find((e) => e.kind === 'tool' && e.status === 'running');
      if (activeTool && activeTool.kind === 'tool') {
        trace.runningTool = activeTool.target
          ? `${activeTool.name} · ${activeTool.target}`
          : activeTool.name;
      }
    }
  }

  const traces = [...traceById.values()];
  const planSteps = traces.filter((tr) => tr.step.kind === 'plan');

  // Group work -> gate -> verify into real execution rounds using revision + deps.
  const roundMap = new Map<number, WorkflowRoundModel>();
  const ensureRound = (round: number): WorkflowRoundModel => {
    let model = roundMap.get(round);
    if (!model) {
      model = {
        round,
        work: [],
        gate: [],
        verify: [],
        hasFailedGate: false,
      };
      roundMap.set(round, model);
    }
    return model;
  };

  // Track which round each step landed in so gate/verify steps follow their upstream dep's round.
  const stepRound = new Map<string, number>();
  for (const tr of traces) {
    if (tr.step.kind === 'plan' || tr.step.kind === 'integrate') continue;
    let round = Math.max(1, tr.step.revision || 1);
    if (tr.step.kind === 'gate' || tr.step.kind === 'verify') {
      for (const depId of tr.step.deps) {
        const depRound = stepRound.get(depId);
        if (depRound !== undefined) {
          round = Math.max(round, depRound);
        }
      }
    }
    stepRound.set(tr.step.id, round);
    const bucket = ensureRound(round);
    if (tr.step.kind === 'work') bucket.work.push(tr);
    else if (tr.step.kind === 'gate') {
      bucket.gate.push(tr);
      if (tr.step.state === 'failed' || tr.gates.some((g) => !g.passed)) {
        bucket.hasFailedGate = true;
      }
    } else if (tr.step.kind === 'verify') {
      bucket.verify.push(tr);
      const lastVerdict = tr.verdicts[tr.verdicts.length - 1];
      if (lastVerdict) bucket.verdictDecision = lastVerdict.decision;
    }
  }

  const rounds = [...roundMap.values()].sort((a, b) => a.round - b.round);

  const runningTrace = [...traces].reverse().find((tr) => tr.step.state === 'running');
  const failedTrace = [...traces].reverse().find((tr) => tr.step.state === 'failed' || tr.hasIssue);
  const runningStepId = runningTrace?.step.id;
  const defaultSelectedStepId =
    runningStepId ?? failedTrace?.step.id ?? traces[traces.length - 1]?.step.id;

  const deliverState: RunTraceViewModel['deliverState'] =
    activeRun.delivery || activeRun.run.state === 'succeeded'
      ? 'succeeded'
      : activeRun.run.state === 'integrating'
        ? 'running'
        : activeRun.run.state === 'failed'
          ? 'failed'
          : 'upcoming';

  // Build crisp 1-line headline answering what is happening right now.
  const headline: RunTraceViewModel['headline'] = {};
  const focusTrace = runningTrace ?? failedTrace ?? traces[traces.length - 1];
  if (focusTrace) {
    headline.stage = focusTrace.step.kind;
    headline.agent =
      focusTrace.step.assignedProfileName ??
      focusTrace.step.assignedAdapter ??
      focusTrace.step.role;
    if (focusTrace.step.kind === 'gate' && focusTrace.gates.length > 0) {
      const failed = focusTrace.gates.filter((g) => !g.passed);
      headline.totalGates = focusTrace.gates.length;
      headline.failedGates = failed.length;
      headline.firstFailedGate = failed[0]?.gateId;
    } else if (focusTrace.runningTool) {
      headline.detail = focusTrace.runningTool;
    } else if (focusTrace.errors.length > 0) {
      headline.detail = focusTrace.errors[focusTrace.errors.length - 1].text.slice(0, 96);
    } else if (focusTrace.verdicts.length > 0) {
      const v = focusTrace.verdicts[focusTrace.verdicts.length - 1];
      headline.detail = `${v.decision}${v.summary ? ` · ${v.summary.slice(0, 72)}` : ''}`;
    }
  }

  return {
    isRunning,
    hasIssues,
    traces,
    traceById,
    planSteps,
    rounds,
    looseGates,
    looseErrors,
    totalTools,
    runningStepId,
    defaultSelectedStepId,
    deliverState,
    headline,
  };
}
