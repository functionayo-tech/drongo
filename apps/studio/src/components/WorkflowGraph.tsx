import React, { useState } from 'react';
import type { DeliverySummary, Step } from '@drongo/protocol';
import {
  CheckCircle2,
  Cpu,
  GitBranch,
  Maximize2,
  Minimize2,
  Radio,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { MessageKey } from '../i18n';
import { StepRoutingBadges } from './LiveProcessCard';
import {
  formatDuration,
  type RunTraceViewModel,
  type StepTraceModel,
} from '../runTrace';

interface WorkflowGraphProps {
  model: RunTraceViewModel;
  delivery?: DeliverySummary;
  reworkRound?: number;
  selectedStepId?: string;
  followLive: boolean;
  onToggleFollowLive: () => void;
  onSelectStep: (stepId: string) => void;
  onSelectDeliver?: () => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

function fmtTokens(n?: number): string {
  if (!n) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k';
  return String(n);
}

function stateClass(state: Step['state']) {
  if (state === 'succeeded') return 'pass';
  if (state === 'running') return 'running';
  if (state === 'failed') return 'fail';
  if (state === 'retry_wait') return 'warning';
  return '';
}

function KindGlyph({ kind }: { kind: Step['kind'] }) {
  if (kind === 'plan') return <Sparkles size={13} color="var(--violet)" />;
  if (kind === 'gate') return <Terminal size={13} color="var(--amber)" />;
  if (kind === 'verify') return <ShieldCheck size={13} color="var(--emerald)" />;
  if (kind === 'integrate') return <GitBranch size={13} color="var(--emerald)" />;
  return <Wrench size={13} color="var(--sky)" />;
}

/** Draw real SVG edges ONLY for actual `step.deps` links (or 1-to-1 when showing upcoming placeholders). */
function DependencyConnector({
  fromSteps,
  toSteps,
  dashed = false,
}: {
  fromSteps: StepTraceModel[];
  toSteps: StepTraceModel[];
  dashed?: boolean;
}) {
  const fromN = Math.max(1, fromSteps.length);
  const toN = Math.max(1, toSteps.length);
  const edges: { x1: number; x2: number; active: boolean; failed: boolean }[] = [];

  if (fromSteps.length > 0 && toSteps.length > 0) {
    for (let i = 0; i < fromSteps.length; i++) {
      const from = fromSteps[i];
      for (let j = 0; j < toSteps.length; j++) {
        const to = toSteps[j];
        if (to.step.deps.includes(from.step.id)) {
          edges.push({
            x1: ((i + 0.5) / fromN) * 100,
            x2: ((j + 0.5) / toN) * 100,
            active: to.step.state === 'running' || to.step.state === 'succeeded',
            failed: to.step.state === 'failed' || from.step.state === 'failed',
          });
        }
      }
    }
  }

  // Fallback for sequential rounds / upcoming stage placeholders when deps point across a stage boundary
  if (edges.length === 0) {
    const active = toSteps.some((s) => s.step.state === 'running' || s.step.state === 'succeeded');
    const failed = toSteps.some((s) => s.step.state === 'failed');
    edges.push({ x1: 50, x2: 50, active, failed });
  }

  return (
    <svg
      className="flow-connector"
      viewBox="0 0 100 28"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {edges.map((e, idx) => (
        <path
          key={idx}
          d={`M ${e.x1} 0 C ${e.x1} 14, ${e.x2} 14, ${e.x2} 28`}
          fill="none"
          stroke={
            e.failed
              ? 'var(--rose)'
              : e.active
                ? 'var(--border-focus)'
                : 'var(--border-strong)'
          }
          strokeDasharray={dashed ? '3 3' : undefined}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

function FlowNodeCard({
  trace,
  selected,
  onSelect,
  t,
}: {
  trace: StepTraceModel;
  selected: boolean;
  onSelect: () => void;
  t: WorkflowGraphProps['t'];
}) {
  const { step } = trace;
  const used = step.contextUsedTokens ?? 0;
  const limit = step.contextLimitTokens ?? 200_000;
  const pct = used > 0 ? Math.min(100, Math.round((used / Math.max(1, limit)) * 100)) : 0;
  const fillCls = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
  const st = stateClass(step.state);
  const dur = formatDuration(trace.durationMs);
  const lastVerdict = trace.verdicts[trace.verdicts.length - 1];

  const kindLabel =
    step.kind === 'plan'
      ? t('stagePlan')
      : step.kind === 'gate'
        ? t('stageGate')
        : step.kind === 'verify'
          ? t('stageVerify')
          : t('stageWork');

  const subtitle =
    step.kind === 'gate'
      ? step.description || t('stageGate')
      : [step.assignedProfileName ?? step.assignedAdapter ?? step.role, step.assignedModel && step.assignedModel !== 'default' ? step.assignedModel : '']
          .filter(Boolean)
          .join(' · ');

  return (
    <button
      type="button"
      className={`flow-node ${selected ? 'selected' : ''} state-${st || 'idle'}`}
      data-flow-step-id={step.id}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <div className="flow-node-top">
        <span className="flow-node-role">
          <KindGlyph kind={step.kind} />
          <span>
            {kindLabel}
            {step.specialty && step.kind !== 'gate' ? ` · ${step.specialty}` : ''}
          </span>
        </span>
        <span className="flow-node-right">
          {dur && (
            <span className="mono" style={{ fontSize: 10, color: 'var(--ink-muted)' }}>
              {dur}
            </span>
          )}
          {step.revision > 1 && (
            <span className="flow-rework-tag">
              <RotateCcw size={10} /> v{step.revision}
            </span>
          )}
          <span className={`dot ${st}`} />
        </span>
      </div>

      <div className="flow-node-meta mono">
        <span>{subtitle}</span>
        <StepRoutingBadges step={step} t={t} />
        {trace.toolCount > 0 && (
          <span style={{ marginLeft: 'auto', color: 'var(--ink-muted)' }}>
            {t('stepToolCount', { count: trace.toolCount })}
          </span>
        )}
      </div>

      {used > 0 && (
        <div className="flow-node-ctx">
          <div className="ctx-bar-track" style={{ flex: 1 }}>
            <div className={`ctx-bar-fill ${fillCls}`} style={{ width: `${Math.max(4, pct)}%` }} />
          </div>
          <span className="mono" style={{ fontSize: 10, color: 'var(--ink-muted)' }}>
            <Cpu size={9} style={{ verticalAlign: 'middle', marginRight: 2 }} />
            {fmtTokens(used)}/{fmtTokens(limit)}
          </span>
        </div>
      )}

      {/* Gate chips strictly scoped to THIS gate step */}
      {step.kind === 'gate' && trace.gates.length > 0 && (
        <div className="flow-node-gates">
          {trace.gates.map((g) => (
            <span key={g.seq} className={`flow-gate-chip ${g.passed ? 'pass' : 'fail'}`}>
              {g.passed ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
              {g.gateId}
            </span>
          ))}
        </div>
      )}

      {/* Verdict chip strictly scoped to THIS verify step */}
      {step.kind === 'verify' && lastVerdict && (
        <div className="flow-node-gates">
          <span className={`flow-gate-chip ${lastVerdict.decision === 'PASS' ? 'pass' : 'fail'}`}>
            {lastVerdict.decision === 'PASS' ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
            {lastVerdict.decision}
          </span>
        </div>
      )}
    </button>
  );
}

function UpcomingNode({
  kind,
  label,
  t,
}: {
  kind: Step['kind'];
  label: string;
  t: WorkflowGraphProps['t'];
}) {
  return (
    <div className="flow-node flow-node-upcoming" aria-disabled="true">
      <div className="flow-node-top">
        <span className="flow-node-role">
          <KindGlyph kind={kind} />
          <span>{label}</span>
        </span>
        <span className="mono" style={{ fontSize: 10, color: 'var(--ink-muted)' }}>
          {t('upcomingStage')}
        </span>
      </div>
    </div>
  );
}

export const WorkflowGraph: React.FC<WorkflowGraphProps> = ({
  model,
  delivery,
  reworkRound = 0,
  selectedStepId,
  followLive,
  onToggleFollowLive,
  onSelectStep,
  onSelectDeliver,
  t,
}) => {
  const [expanded, setExpanded] = useState(false);

  const { planSteps, rounds, deliverState, isRunning } = model;

  // Build ordered stage rows: Plan -> (Round 1: Work -> Gate -> Verify) -> (Round 2: ...) -> Deliver
  const content = (
    <div className={`flow-canvas ${expanded ? 'expanded' : ''}`} data-testid="workflow-graph">
      <div className="flow-canvas-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="flow-canvas-title">{t('tabFlow')}</span>
          {reworkRound > 0 && (
            <span className="badge warning" style={{ height: 20, fontSize: 10.5 }}>
              <RotateCcw size={10} /> {t('reworkRound', { n: reworkRound })}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {isRunning && (
            <button
              type="button"
              className={`flow-follow-btn ${followLive ? 'active' : ''}`}
              onClick={onToggleFollowLive}
              title={followLive ? t('followingLive') : t('followLive')}
            >
              <Radio size={11} />
              <span>{followLive ? t('followingLive') : t('followLive')}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? 'Exit full canvas' : 'Expand workflow canvas'}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        </div>
      </div>

      <div className="flow-stages">
        {/* Stage 1: Plan */}
        <div className="flow-stage">
          <div className="flow-stage-label">
            <span className="flow-stage-num">1</span>
            <span>{t('stagePlan')}</span>
          </div>
          {planSteps.length > 0 ? (
            <div className={`flow-stage-grid ${planSteps.length > 1 ? 'cols-2' : 'cols-1'}`}>
              {planSteps.map((tr) => (
                <FlowNodeCard
                  key={tr.step.id}
                  trace={tr}
                  selected={tr.step.id === selectedStepId}
                  onSelect={() => onSelectStep(tr.step.id)}
                  t={t}
                />
              ))}
            </div>
          ) : (
            <UpcomingNode kind="plan" label={t('stagePlan')} t={t} />
          )}
        </div>

        {/* Execution Rounds: Work -> Host Gate -> Verify */}
        {rounds.length === 0 ? (
          <>
            <DependencyConnector fromSteps={planSteps} toSteps={[]} dashed />
            <div className="flow-stage">
              <div className="flow-stage-label">
                <span className="flow-stage-num">2</span>
                <span>{t('stageWork')}</span>
              </div>
              <UpcomingNode kind="work" label={t('stageWork')} t={t} />
            </div>
            <DependencyConnector fromSteps={[]} toSteps={[]} dashed />
            <div className="flow-stage">
              <div className="flow-stage-label">
                <span className="flow-stage-num">3</span>
                <span>{t('stageGate')}</span>
              </div>
              <UpcomingNode kind="gate" label={t('stageGate')} t={t} />
            </div>
            <DependencyConnector fromSteps={[]} toSteps={[]} dashed />
            <div className="flow-stage">
              <div className="flow-stage-label">
                <span className="flow-stage-num">4</span>
                <span>{t('stageVerify')}</span>
              </div>
              <UpcomingNode kind="verify" label={t('stageVerify')} t={t} />
            </div>
          </>
        ) : (
          rounds.map((r, rIdx) => {
            const isLastRound = rIdx === rounds.length - 1;
            const prevSources =
              rIdx === 0
                ? planSteps
                : rounds[rIdx - 1].verify.length > 0
                  ? rounds[rIdx - 1].verify
                  : rounds[rIdx - 1].gate.length > 0
                    ? rounds[rIdx - 1].gate
                    : rounds[rIdx - 1].work;

            return (
              <React.Fragment key={r.round}>
                {rIdx > 0 && (
                  <div className="flow-rework-divider">
                    <RotateCcw size={11} />
                    <span>{t('reworkRoundTitle', { n: r.round })}</span>
                  </div>
                )}

                <DependencyConnector fromSteps={prevSources} toSteps={r.work} />

                <div
                  className={`flow-round-group ${rounds.length > 1 ? 'multi' : ''}`}
                  data-flow-round={r.round}
                >
                  {rounds.length > 1 && (
                    <div className="flow-round-header mono">
                      <span>{t('roundLabel', { n: r.round })}</span>
                      {r.verdictDecision && (
                        <span
                          className={`badge ${r.verdictDecision === 'PASS' ? 'pass' : 'fail'}`}
                          style={{ height: 18, fontSize: 10 }}
                        >
                          {r.verdictDecision}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Execute / Work */}
                  <div className="flow-stage">
                    <div className="flow-stage-label">
                      <span className="flow-stage-num">2</span>
                      <span>{t('stageWork')}</span>
                    </div>
                    {r.work.length > 0 ? (
                      <div
                        className={`flow-stage-grid ${
                          r.work.length > 1 ? (expanded ? 'cols-3' : 'cols-2') : 'cols-1'
                        }`}
                      >
                        {r.work.map((tr) => (
                          <FlowNodeCard
                            key={tr.step.id}
                            trace={tr}
                            selected={tr.step.id === selectedStepId}
                            onSelect={() => onSelectStep(tr.step.id)}
                            t={t}
                          />
                        ))}
                      </div>
                    ) : (
                      <UpcomingNode kind="work" label={t('stageWork')} t={t} />
                    )}
                  </div>

                  {/* Host Gate */}
                  {(r.gate.length > 0 || isLastRound) && (
                    <>
                      <DependencyConnector
                        fromSteps={r.work}
                        toSteps={r.gate}
                        dashed={r.gate.length === 0}
                      />
                      <div className="flow-stage">
                        <div className="flow-stage-label">
                          <span className="flow-stage-num">3</span>
                          <span>{t('stageGate')}</span>
                        </div>
                        {r.gate.length > 0 ? (
                          <div className="flow-stage-grid cols-1">
                            {r.gate.map((tr) => (
                              <FlowNodeCard
                                key={tr.step.id}
                                trace={tr}
                                selected={tr.step.id === selectedStepId}
                                onSelect={() => onSelectStep(tr.step.id)}
                                t={t}
                              />
                            ))}
                          </div>
                        ) : (
                          <UpcomingNode kind="gate" label={t('stageGate')} t={t} />
                        )}
                      </div>
                    </>
                  )}

                  {/* Verify */}
                  {(r.verify.length > 0 || isLastRound) && (
                    <>
                      <DependencyConnector
                        fromSteps={r.gate.length > 0 ? r.gate : r.work}
                        toSteps={r.verify}
                        dashed={r.verify.length === 0}
                      />
                      <div className="flow-stage">
                        <div className="flow-stage-label">
                          <span className="flow-stage-num">4</span>
                          <span>{t('stageVerify')}</span>
                        </div>
                        {r.verify.length > 0 ? (
                          <div className="flow-stage-grid cols-1">
                            {r.verify.map((tr) => (
                              <FlowNodeCard
                                key={tr.step.id}
                                trace={tr}
                                selected={tr.step.id === selectedStepId}
                                onSelect={() => onSelectStep(tr.step.id)}
                                t={t}
                              />
                            ))}
                          </div>
                        ) : (
                          <UpcomingNode kind="verify" label={t('stageVerify')} t={t} />
                        )}
                      </div>
                    </>
                  )}
                </div>
              </React.Fragment>
            );
          })
        )}

        {/* Terminal Stage: Deliver */}
        <DependencyConnector
          fromSteps={rounds[rounds.length - 1]?.verify ?? []}
          toSteps={[]}
          dashed={deliverState === 'upcoming'}
        />
        <div className="flow-stage">
          <div className="flow-stage-label">
            <span className="flow-stage-num">5</span>
            <span>{t('stageDeliver')}</span>
          </div>
          {delivery ? (
            <button
              type="button"
              className="flow-node state-pass"
              onClick={onSelectDeliver}
            >
              <div className="flow-node-top">
                <span className="flow-node-role">
                  <GitBranch size={13} color="var(--emerald)" />
                  <span>{delivery.resultBranch}</span>
                </span>
                <span className="dot pass" />
              </div>
              <div className="flow-node-meta mono">
                <span>{t('filesChanged', { count: delivery.filesChanged.length })}</span>
                <span style={{ marginLeft: 'auto', color: 'var(--emerald)' }}>
                  {delivery.deliveredAction === 'merged' ? t('actionMerged') : t('showDiff')}
                </span>
              </div>
            </button>
          ) : (
            <UpcomingNode kind="integrate" label={t('stageDeliver')} t={t} />
          )}
        </div>
      </div>
    </div>
  );

  if (expanded) {
    return (
      <div
        className="drawer-backdrop"
        style={{ alignItems: 'center', justifyContent: 'center', padding: 28 }}
        onClick={(e) => {
          if (e.target === e.currentTarget) setExpanded(false);
        }}
      >
        <div
          style={{
            width: 'min(920px, 94vw)',
            maxHeight: '88vh',
            overflowY: 'auto',
            borderRadius: 16,
            boxShadow: 'var(--shadow-float)',
          }}
        >
          {content}
        </div>
      </div>
    );
  }

  return content;
};
