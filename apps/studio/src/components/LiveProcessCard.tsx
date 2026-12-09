import React, { useEffect, useRef, useState } from 'react';
import type { Step, StepKind } from '@drongo/protocol';
import {
  AlertCircle,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  PauseCircle,
  RotateCcw,
  ShieldCheck,
  Square,
  Terminal,
  Workflow,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { MessageKey } from '../i18n';
import { MarkdownContent } from './MarkdownContent';
import {
  formatDuration,
  isReadableStreamPreview,
  type RunTraceViewModel,
  type StepTraceModel,
} from '../runTrace';

interface LiveProcessCardProps {
  runId: string;
  runState: string;
  model: RunTraceViewModel;
  selectedStepId?: string;
  selectionNonce?: number;
  onStop?: () => void;
  onSelectStep: (stepId: string, opts?: { openInspector?: boolean; fromGraph?: boolean }) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

export function stageLabel(kind: StepKind, t: LiveProcessCardProps['t']): string {
  switch (kind) {
    case 'plan':
      return t('stagePlan');
    case 'work':
      return t('stageWork');
    case 'gate':
      return t('stageGate');
    case 'verify':
      return t('stageVerify');
    case 'integrate':
      return t('stageDeliver');
  }
}

export function stepStateLabel(state: Step['state'], t: LiveProcessCardProps['t']): string {
  switch (state) {
    case 'succeeded':
      return t('statusSucceeded');
    case 'running':
      return t('statusRunning');
    case 'failed':
      return t('statusFailed');
    case 'retry_wait':
      return t('statusRetry');
    case 'blocked':
      return t('statusBlocked');
    case 'ready':
      return t('statusReady');
    case 'cancelled':
      return t('statusCancelled');
    case 'held':
      return t('statusHeld');
    default:
      return state;
  }
}

export function StepStatusIcon({ state, size = 13 }: { state: Step['state']; size?: number }) {
  switch (state) {
    case 'running':
      return <Loader2 size={size} className="spin" color="var(--indigo)" />;
    case 'succeeded':
      return <CheckCircle2 size={size} color="var(--emerald)" />;
    case 'failed':
      return <XCircle size={size} color="var(--rose)" />;
    case 'retry_wait':
      return <RotateCcw size={size} color="var(--amber)" />;
    case 'held':
      return <PauseCircle size={size} color="var(--amber)" />;
    case 'cancelled':
      return <XCircle size={size} color="var(--ink-muted)" />;
    default:
      return <Clock size={size} color="var(--ink-muted)" />;
  }
}

export function StepRoutingBadges({ step, t }: { step: Step; t: LiveProcessCardProps['t'] }) {
  return <>
    {step.failoverFrom && (
      <span className="step-relay-badge" title={t('relayHint', { provider: step.failoverFrom })}>
        {t('relayBadge', { provider: step.failoverFrom })}
      </span>
    )}
    {step.escalatedEffort && (
      <span className="step-effort-badge" title={t('effortHint', { effort: step.escalatedEffort })}>
        {t('effortBadge', { effort: step.escalatedEffort })}
      </span>
    )}
  </>;
}

function ThoughtDisclosure({
  text,
  defaultOpen,
  t,
}: {
  text: string;
  defaultOpen: boolean;
  t: LiveProcessCardProps['t'];
}) {
  const [open, setOpen] = useState(defaultOpen);
  const cleaned = text.replace(/^\n+|\n+$/g, '');
  if (!cleaned) return null;
  const firstLine = cleaned.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
  const preview = firstLine.length > 88 ? `${firstLine.slice(0, 88)}…` : firstLine;

  return (
    <div className={`process-thought ${open ? 'open' : ''}`}>
      <button
        type="button"
        className="process-thought-toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <Brain size={11} style={{ flexShrink: 0, color: 'var(--violet)' }} />
        <span className="process-thought-label">{t('thinkingLabel')}</span>
        {!open && <span className="process-thought-preview">{preview}</span>}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', opacity: 0.7 }}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>
      {open && (
        <div className="process-thinking-text">
          <MarkdownContent content={cleaned} compact />
        </div>
      )}
    </div>
  );
}

export const StepTraceEntries: React.FC<{
  trace: StepTraceModel;
  t: LiveProcessCardProps['t'];
  compact?: boolean;
}> = ({ trace, t, compact = false }) => {
  const stepActive = trace.step.state === 'running';
  const lastThoughtIdx = (() => {
    for (let i = trace.entries.length - 1; i >= 0; i--) {
      if (trace.entries[i].kind === 'thought') return i;
    }
    return -1;
  })();

  const hasContent =
    trace.entries.length > 0 ||
    (stepActive && isReadableStreamPreview(trace.streamingText));

  if (!hasContent) {
    return compact ? (
      <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{t('noStepActivity')}</div>
    ) : null;
  }

  return (
    <div className="process-timeline">
      {trace.entries.map((entry, idx) => {
        if (entry.kind === 'thought') {
          const isLatestActiveThought = stepActive && idx === lastThoughtIdx;
          return (
            <ThoughtDisclosure
              key={entry.id}
              text={entry.text}
              defaultOpen={isLatestActiveThought || (!compact && idx === lastThoughtIdx && trace.entries.length <= 4)}
              t={t}
            />
          );
        }
        if (entry.kind === 'tool') {
          return (
            <div key={entry.id} className={`process-tool-row ${entry.status}`}>
              {entry.status === 'running' ? (
                <Loader2 size={11} className="spin" color="var(--indigo)" style={{ flexShrink: 0 }} />
              ) : (
                <Check size={11} color="var(--emerald)" style={{ flexShrink: 0 }} />
              )}
              <span className="process-tool-name mono">{entry.name}</span>
              {entry.target && (
                <span className="process-tool-target mono" title={entry.target}>
                  {entry.target}
                </span>
              )}
            </div>
          );
        }
        if (entry.kind === 'gate') {
          return (
            <div key={entry.id} className={`process-gate-line ${entry.passed ? 'pass' : 'fail'}`}>
              <Terminal size={11} style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <span className="mono" style={{ fontWeight: 550 }}>
                  {entry.gateId} · {entry.passed ? 'PASS' : 'FAIL'}
                  {entry.durationMs !== undefined ? ` (${entry.durationMs}ms)` : ''}
                </span>
                {entry.snippet && <div className="process-gate-err mono">{entry.snippet}</div>}
              </div>
            </div>
          );
        }
        if (entry.kind === 'verdict') {
          return (
            <div
              key={entry.id}
              className={`process-verdict-line ${entry.decision === 'PASS' ? 'pass' : 'fail'}`}
            >
              <ShieldCheck size={12} style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong>{entry.decision}</strong>
                {entry.summary && <MarkdownContent content={entry.summary} compact />}
              </div>
            </div>
          );
        }
        return (
          <div key={entry.id} className="process-error-line">
            <AlertCircle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
            <span className="mono">{entry.text}</span>
          </div>
        );
      })}

      {stepActive && isReadableStreamPreview(trace.streamingText) && (
        <div className="process-stream-preview">
          <MarkdownContent content={trace.streamingText.trim().slice(-600)} compact />
        </div>
      )}
    </div>
  );
};

export const LiveProcessCard: React.FC<LiveProcessCardProps> = ({
  runId,
  runState,
  model,
  selectedStepId,
  selectionNonce = 0,
  onStop,
  onSelectStep,
  t,
}) => {
  const { isRunning, traces, looseGates, looseErrors, totalTools, headline } = model;
  const stopped = runState === 'cancelled';
  const hasIssues = !stopped && model.hasIssues;

  const shouldDefaultOpen = isRunning || hasIssues || runState === 'awaiting_approval';
  const [manualCardOpen, setManualCardOpen] = useState<boolean | null>(null);
  const [stepOpenMap, setStepOpenMap] = useState<Record<string, boolean>>({});
  const stepRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    setManualCardOpen(null);
    setStepOpenMap({});
  }, [runId]);

  // When a step is explicitly selected from the Workflow Graph, reveal & scroll to it cleanly.
  useEffect(() => {
    if (!selectionNonce || !selectedStepId) return;
    setManualCardOpen(true);
    setStepOpenMap((prev) => ({ ...prev, [selectedStepId]: true }));
    const el = stepRefs.current[selectedStepId];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [selectionNonce, selectedStepId]);

  const cardExpanded = manualCardOpen ?? shouldDefaultOpen;

  if (
    traces.length === 0 &&
    looseGates.length === 0 &&
    looseErrors.length === 0 &&
    !isRunning
  ) {
    return null;
  }

  // Build crisp 1-line summary headline.
  let headerText = isRunning
    ? t('processWorking')
    : hasIssues
      ? t('processWithIssues')
      : t('processCompleted');

  if (stopped) {
    headerText = t('processStopped');
  } else if (headline.stage) {
    const stName = stageLabel(headline.stage, t);
    if (headline.failedGates && headline.totalGates) {
      headerText = `${stName} · ${t('gateSummaryFailed', {
        failed: headline.failedGates,
        total: headline.totalGates,
        name: headline.firstFailedGate ?? 'check',
      })}`;
    } else if (isRunning) {
      const parts = [stName];
      if (headline.agent && headline.stage !== 'gate') parts.push(headline.agent);
      if (headline.detail) parts.push(headline.detail);
      headerText = parts.join(' · ');
    } else if (hasIssues && headline.detail) {
      headerText = `${stName} · ${headline.detail}`;
    }
  }

  return (
    <div
      className={`process-card ${isRunning ? 'is-running' : hasIssues ? 'has-issue' : ''}`}
      data-testid="live-process-card"
    >
      <div className="process-header-bar">
        <button
          type="button"
          className="process-header"
          onClick={() => setManualCardOpen(!cardExpanded)}
          aria-expanded={cardExpanded}
        >
          <span className="process-header-left">
            {isRunning ? (
              <Loader2 size={14} className="spin" color="var(--indigo)" style={{ flexShrink: 0 }} />
            ) : stopped ? (
              <Square size={13} color="var(--ink-muted)" />
            ) : hasIssues ? (
              <AlertCircle size={14} color="var(--rose)" style={{ flexShrink: 0 }} />
            ) : (
              <CheckCircle2 size={14} color="var(--emerald)" style={{ flexShrink: 0 }} />
            )}
            <span className="process-title">{headerText}</span>
            <span className="mono process-meta">
              {t('processSummary', { steps: traces.length, tools: totalTools })}
            </span>
          </span>
          {cardExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {isRunning && onStop && (
          <button className="btn btn-xs stop-button" type="button" onClick={e => {
            e.stopPropagation();
            onStop();
          }}><Square size={11} />{t('stopRun')}</button>
        )}
      </div>

      {cardExpanded && (
        <div className="process-body">
          {traces.length === 0 && isRunning && (
            <div className="process-step-row">
              <Loader2 size={12} className="spin" color="var(--ink-muted)" />
              <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{t('processPreparing')}</span>
            </div>
          )}

          {traces.map((tr) => {
            const { step } = tr;
            const isSelected = step.id === selectedStepId;
            const defaultStepOpen =
              step.state === 'running' ||
              step.state === 'failed' ||
              tr.hasIssue ||
              (isSelected && selectionNonce > 0);
            const stepOpen = stepOpenMap[step.id] ?? defaultStepOpen;
            const dur = formatDuration(tr.durationMs);
            const agentLabel =
              step.kind === 'gate'
                ? step.description || t('stageGate')
                : step.assignedProfileName ?? step.assignedAdapter ?? step.role;
            const badgeCls =
              step.state === 'succeeded'
                ? 'pass'
                : step.state === 'failed'
                  ? 'fail'
                  : step.state === 'running'
                    ? 'info'
                    : step.state === 'retry_wait'
                      ? 'warning'
                      : '';

            return (
              <div
                key={step.id}
                ref={(node) => {
                  stepRefs.current[step.id] = node;
                }}
                className={`process-step ${isSelected ? 'is-selected' : ''} ${step.state === 'failed' || tr.hasIssue ? 'is-failed' : ''}`}
                data-step-id={step.id}
              >
                <div className="process-step-bar">
                  <button
                    type="button"
                    className="process-step-head"
                    onClick={() => {
                      const nextOpen = !stepOpen;
                      setStepOpenMap((prev) => ({ ...prev, [step.id]: nextOpen }));
                      onSelectStep(step.id);
                    }}
                    aria-expanded={stepOpen}
                  >
                    <span className="process-step-lead">
                      <span className="process-step-caret">
                        {stepOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </span>
                      <StepStatusIcon state={step.state} size={13} />
                      <span className="process-step-stage">{stageLabel(step.kind, t)}</span>
                      {step.revision > 1 && (
                        <span className="process-step-rev mono">v{step.revision}</span>
                      )}
                      <span className="mono process-step-agent">{agentLabel}</span>
                    </span>

                    <span className="process-step-tail">
                      <StepRoutingBadges step={step} t={t} />
                      {tr.toolCount > 0 && (
                        <span className="process-mini-chip mono">
                          <Wrench size={10} /> {tr.toolCount}
                        </span>
                      )}
                      {tr.gates.length > 0 && (
                        <span
                          className={`process-mini-chip mono ${
                            tr.gates.some((g) => !g.passed) ? 'fail' : 'pass'
                          }`}
                        >
                          {tr.gates.filter((g) => g.passed).length}/{tr.gates.length}
                        </span>
                      )}
                      {dur && <span className="process-mini-chip mono">{dur}</span>}
                      <span className={`badge ${badgeCls}`}>{stepStateLabel(step.state, t)}</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    className="icon-btn process-locate-btn"
                    title={t('inspectInFlow')}
                    aria-label={t('inspectInFlow')}
                    onClick={() => onSelectStep(step.id, { openInspector: true })}
                  >
                    <Workflow size={12} />
                  </button>
                </div>

                {stepOpen && (
                  <div className="process-step-content">
                    <StepTraceEntries trace={tr} t={t} />
                  </div>
                )}
              </div>
            );
          })}

          {looseGates.length > 0 && (
            <div className="process-gates">
              {looseGates.map((g) => (
                <div key={g.seq} className={`process-gate-line ${g.passed ? 'pass' : 'fail'}`}>
                  <Terminal size={11} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span className="mono">
                    {g.gateId} · {g.passed ? 'PASS' : 'FAIL'}
                    {g.durationMs !== undefined ? ` (${g.durationMs}ms)` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          {looseErrors.length > 0 && (
            <div className="process-errors">
              {looseErrors.map((err) => (
                <div key={err.seq} className="process-error-line">
                  <AlertCircle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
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
