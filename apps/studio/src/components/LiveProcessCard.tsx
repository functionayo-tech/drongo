import React, { useEffect, useMemo, useState } from 'react';
import type { AgentEvent, RunDetailSnapshot, Step } from '@drongo/protocol';
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  ShieldCheck,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { MessageKey } from '../i18n';

interface LiveProcessCardProps {
  activeRun: RunDetailSnapshot;
  onSelectStep?: (stepId: string) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const ACTIVE_STATES = new Set(['queued', 'planning', 'executing', 'verifying', 'integrating']);

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function summarizeToolEvent(event: AgentEvent): string {
  const payload = asObj(event.payload);
  const detail = asObj(payload.detail);
  const input = asObj(detail.input ?? detail.args ?? detail.arguments ?? asObj(detail.state).input);
  const name =
    asStr(detail.name) ??
    asStr(detail.tool) ??
    asStr(detail.toolName) ??
    asStr(detail.tool_name) ??
    asStr(detail.type) ??
    asStr(payload.summary) ??
    'tool';
  const arg =
    asStr(input.command) ??
    asStr(detail.command) ??
    asStr(input.file_path) ??
    asStr(input.path) ??
    asStr(detail.path) ??
    asStr(input.pattern) ??
    asStr(input.query) ??
    asStr(input.url);
  if (arg) {
    const cleanArg = arg.replace(/\s+/g, ' ').slice(0, 96);
    return `${name} · ${cleanArg}`;
  }
  return name;
}

function extractErrorText(event: AgentEvent): string {
  const payload = asObj(event.payload);
  const text =
    asStr(payload.summary) ??
    asStr(payload.error) ??
    asStr(payload.message) ??
    asStr(payload.reason);
  if (!text) return 'Execution error';
  return text.split(/\r?\n/).slice(0, 3).join(' ').slice(0, 260);
}

interface StepTrace {
  step: Step;
  thinking: string;
  streamingText: string;
  tools: { seq: number; kind: 'tool.started' | 'tool.finished'; label: string }[];
  errors: { seq: number; text: string }[];
  gates: { seq: number; gateId: string; passed: boolean; durationMs?: number; snippet?: string }[];
  verdicts: { seq: number; decision: string; summary: string }[];
}

export const LiveProcessCard: React.FC<LiveProcessCardProps> = ({
  activeRun,
  onSelectStep,
  t,
}) => {
  const isRunning = ACTIVE_STATES.has(activeRun.run.state);

  const { traces, looseErrors, totalTools, hasIssues } = useMemo(() => {
    const stepMap = new Map<string, StepTrace>();
    for (const step of activeRun.steps) {
      stepMap.set(step.id, {
        step,
        thinking: '',
        streamingText: '',
        tools: [],
        errors: [],
        gates: [],
        verdicts: [],
      });
    }

    const currentStepIds = new Set(activeRun.steps.map((s) => s.id));
    const currentAttemptEpochs = activeRun.attempts.map((a) => a.leaseEpoch);
    const minEpoch = currentAttemptEpochs.length
      ? Math.min(...currentAttemptEpochs)
      : (activeRun.steps[0]?.sessionStartEpoch ?? activeRun.run.leaseEpoch);

    // Find the start boundary of the current round so stale run-level errors from earlier
    // retried/edited rounds (including legacy events lacking epoch) never leak into this round.
    let roundStartSeq = 0;
    for (const ev of activeRun.events) {
      if (
        ev.kind === 'state.changed' &&
        (ev.payload.state === 'planning' || ev.payload.state === 'queued')
      ) {
        roundStartSeq = ev.seq;
      }
    }
    const firstStepSeq = activeRun.events.find((ev) => ev.stepId && currentStepIds.has(ev.stepId))?.seq;
    if (firstStepSeq !== undefined && firstStepSeq < roundStartSeq) {
      roundStartSeq = firstStepSeq;
    }

    const scopedEvents = activeRun.events.filter((ev) => {
      if (ev.stepId) return currentStepIds.has(ev.stepId);
      if (ev.seq < roundStartSeq) return false;
      if (ev.epoch !== undefined) return ev.epoch >= minEpoch;
      return true;
    });

    const loose: { seq: number; text: string }[] = [];
    let toolsCount = 0;
    let issues = activeRun.run.state === 'failed';

    for (const ev of scopedEvents) {
      const trace = ev.stepId ? stepMap.get(ev.stepId) : undefined;
      if (ev.kind === 'thinking.delta') {
        const chunk = asStr(ev.payload.summary);
        if (trace && chunk) {
          trace.thinking = (trace.thinking + (trace.thinking && !trace.thinking.endsWith('\n') ? '' : '') + chunk).slice(-2400);
        }
      } else if (ev.kind === 'message.delta') {
        const chunk = typeof ev.payload.summary === 'string' ? ev.payload.summary : '';
        if (trace && chunk) {
          trace.streamingText = (trace.streamingText + chunk).slice(-1200);
        }
      } else if (ev.kind === 'tool.started' || ev.kind === 'tool.finished') {
        if (ev.kind === 'tool.started') toolsCount++;
        if (trace) {
          trace.tools.push({
            seq: ev.seq,
            kind: ev.kind,
            label: summarizeToolEvent(ev),
          });
        }
      } else if (ev.kind === 'gate.finished') {
        const passed = Boolean(ev.payload.passed);
        if (!passed) issues = true;
        if (trace) {
          trace.gates.push({
            seq: ev.seq,
            gateId: asStr(ev.payload.gateId) ?? 'gate',
            passed,
            durationMs: typeof ev.payload.durationMs === 'number' ? ev.payload.durationMs : undefined,
            snippet: !passed ? asStr(ev.payload.outputSnippet)?.slice(0, 180) : undefined,
          });
        }
      } else if (ev.kind === 'verdict.recorded') {
        const decision = asStr(ev.payload.decision) ?? 'UNKNOWN';
        if (decision === 'REJECT') issues = true;
        if (trace) {
          trace.verdicts.push({
            seq: ev.seq,
            decision,
            summary: asStr(ev.payload.summary) ?? '',
          });
        }
      } else if (ev.kind === 'error') {
        issues = true;
        const text = extractErrorText(ev);
        if (trace) {
          if (!trace.errors.some((e) => e.text === text)) {
            trace.errors.push({ seq: ev.seq, text });
          }
        } else if (!loose.some((e) => e.text === text)) {
          loose.push({ seq: ev.seq, text });
        }
      } else if (
        ev.kind === 'state.changed' &&
        asStr(ev.payload.state) === 'failed' &&
        activeRun.run.state === 'failed'
      ) {
        const reason = asStr(ev.payload.error) ?? asStr(ev.payload.reason);
        if (reason && !loose.some((e) => e.text === reason)) {
          issues = true;
          loose.push({ seq: ev.seq, text: reason.slice(0, 260) });
        }
      }
    }

    // Include failed attempt summaries if no error event was recorded yet (e.g. older runs).
    for (const att of activeRun.attempts) {
      if (att.outcome === 'failed' && att.summary?.trim()) {
        issues = true;
        const trace = stepMap.get(att.stepId);
        const text = att.summary.trim().split(/\r?\n/).slice(0, 2).join(' ').slice(0, 260);
        if (trace && !trace.errors.some((e) => e.text === text)) {
          trace.errors.push({ seq: Number.MAX_SAFE_INTEGER, text });
        }
      }
    }

    return {
      traces: [...stepMap.values()],
      looseErrors: loose,
      totalTools: toolsCount,
      hasIssues: issues,
    };
  }, [activeRun]);

  const shouldDefaultOpen = isRunning || hasIssues;
  const [manualToggle, setManualToggle] = useState<boolean | null>(null);

  useEffect(() => {
    setManualToggle(null);
  }, [activeRun.run.id]);

  const expanded = manualToggle ?? shouldDefaultOpen;

  if (traces.length === 0 && looseErrors.length === 0 && !isRunning) {
    return null;
  }

  const runningStep = [...traces].reverse().find((tr) => tr.step.state === 'running')?.step;
  const headerStatus = isRunning
    ? runningStep
      ? t('processWorkingStep', {
          role: runningStep.role,
          agent: runningStep.assignedProfileName ?? runningStep.assignedAdapter ?? runningStep.role,
        })
      : t('processWorking')
    : hasIssues
      ? t('processWithIssues')
      : t('processCompleted');

  return (
    <div className={`process-card ${isRunning ? 'is-running' : hasIssues ? 'has-issue' : ''}`}>
      <button
        type="button"
        className="process-header"
        onClick={() => setManualToggle(!expanded)}
        aria-expanded={expanded}
      >
        <div className="process-header-left">
          {isRunning ? (
            <Loader2 size={14} className="spin" color="var(--indigo)" />
          ) : hasIssues ? (
            <AlertCircle size={14} color="var(--rose)" />
          ) : (
            <CheckCircle2 size={14} color="var(--emerald)" />
          )}
          <span className="process-title">{headerStatus}</span>
          <span className="mono process-meta">
            {t('processSummary', { steps: traces.length, tools: totalTools })}
          </span>
        </div>
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>

      {expanded && (
        <div className="process-body">
          {traces.length === 0 && isRunning && (
            <div className="process-step-row">
              <Loader2 size={12} className="spin" color="var(--ink-muted)" />
              <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{t('processPreparing')}</span>
            </div>
          )}

          {traces.map((tr) => {
            const { step } = tr;
            const stepActive = step.state === 'running';
            const stepFailed = step.state === 'failed';
            const recentTools = tr.tools.slice(-6);
            return (
              <div key={step.id} className="process-step">
                <button
                  type="button"
                  className="process-step-head"
                  onClick={() => onSelectStep?.(step.id)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {stepActive ? (
                      <Loader2 size={12} className="spin" color="var(--indigo)" />
                    ) : stepFailed ? (
                      <XCircle size={12} color="var(--rose)" />
                    ) : (
                      <CheckCircle2 size={12} color="var(--emerald)" />
                    )}
                    <span style={{ fontWeight: 600, fontSize: 12 }}>
                      {step.kind === 'plan'
                        ? t('stagePlan')
                        : step.kind === 'work'
                          ? t('stageWork')
                          : step.kind === 'gate'
                            ? t('stageGate')
                            : t('stageVerify')}
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                      {step.assignedProfileName ?? step.assignedAdapter ?? step.role}
                      {step.assignedModel && step.assignedModel !== 'default' ? ` · ${step.assignedModel}` : ''}
                      {step.revision > 1 ? ` · v${step.revision}` : ''}
                    </span>
                  </span>
                  <span className={`badge ${step.state === 'succeeded' ? 'pass' : step.state === 'failed' ? 'fail' : stepActive ? 'info' : ''}`}>
                    {step.state}
                  </span>
                </button>

                {/* Thinking / Reasoning stream */}
                {tr.thinking && (
                  <div className="process-thinking">
                    <div className="process-thinking-label">
                      <Brain size={11} /> {t('thinkingLabel')}
                    </div>
                    <div className="process-thinking-text">{tr.thinking}</div>
                  </div>
                )}

                {/* Tool activity */}
                {recentTools.length > 0 && (
                  <div className="process-tools">
                    {tr.tools.length > recentTools.length && (
                      <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                        +{tr.tools.length - recentTools.length} {t('moreToolEvents')}
                      </div>
                    )}
                    {recentTools.map((tool) => (
                      <div key={tool.seq} className="process-tool-line mono">
                        <Wrench size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
                        <span>{tool.label}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Live streaming text preview while step is active */}
                {stepActive && tr.streamingText && (
                  <div className="process-stream-preview">
                    {tr.streamingText.slice(-360)}
                  </div>
                )}

                {/* Host Gate results */}
                {tr.gates.length > 0 && (
                  <div className="process-gates">
                    {tr.gates.map((g) => (
                      <div key={g.seq} className={`process-gate-line ${g.passed ? 'pass' : 'fail'}`}>
                        <Terminal size={11} style={{ flexShrink: 0 }} />
                        <span className="mono">
                          {g.gateId} {g.passed ? 'PASS' : 'FAIL'}
                          {g.durationMs !== undefined ? ` (${g.durationMs}ms)` : ''}
                        </span>
                        {g.snippet && <span className="process-gate-err">{g.snippet}</span>}
                      </div>
                    ))}
                  </div>
                )}

                {/* Verifier verdicts */}
                {tr.verdicts.length > 0 && (
                  <div className="process-verdicts">
                    {tr.verdicts.map((v) => (
                      <div key={v.seq} className={`process-verdict-line ${v.decision === 'PASS' ? 'pass' : 'fail'}`}>
                        <ShieldCheck size={11} style={{ flexShrink: 0 }} />
                        <span>
                          <strong>{v.decision}</strong>
                          {v.summary ? ` — ${v.summary}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Step errors */}
                {tr.errors.length > 0 && (
                  <div className="process-errors">
                    {tr.errors.map((err) => (
                      <div key={err.seq} className="process-error-line">
                        <AlertCircle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                        <span className="mono">{err.text}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {looseErrors.length > 0 && (
            <div className="process-errors">
              {looseErrors.map((err) => (
                <div key={err.seq} className="process-error-line">
                  <AlertCircle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span className="mono">{err.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
