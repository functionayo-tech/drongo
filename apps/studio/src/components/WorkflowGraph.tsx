import React, { useState } from 'react';
import type { GateCommandResult, Step } from '@drongo/protocol';
import {
  CheckCircle2,
  Cpu,
  Maximize2,
  Minimize2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { MessageKey } from '../i18n';

interface WorkflowGraphProps {
  steps: Step[];
  gateResults?: GateCommandResult[];
  reworkRound?: number;
  selectedStepId?: string;
  onSelectStep: (stepId: string) => void;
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

function RoleGlyph({ role }: { role: Step['role'] }) {
  if (role === 'commander') return <Sparkles size={13} color="var(--violet)" />;
  if (role === 'verifier') return <ShieldCheck size={13} color="var(--emerald)" />;
  return <Wrench size={13} color="var(--sky)" />;
}

/** Crisp SVG fan-out / fan-in bezier connector between two vertical stages */
function StageConnector({
  fromCount,
  toCount,
  active,
}: {
  fromCount: number;
  toCount: number;
  active: boolean;
}) {
  const fromN = Math.max(1, fromCount);
  const toN = Math.max(1, toCount);
  const paths: string[] = [];

  for (let i = 0; i < fromN; i++) {
    const x1 = ((i + 0.5) / fromN) * 100;
    for (let j = 0; j < toN; j++) {
      const x2 = ((j + 0.5) / toN) * 100;
      paths.push(`M ${x1} 0 C ${x1} 16, ${x2} 16, ${x2} 32`);
    }
  }

  return (
    <svg
      className="flow-connector"
      viewBox="0 0 100 32"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {paths.map((d, idx) => (
        <path
          key={idx}
          d={d}
          fill="none"
          stroke={active ? 'var(--border-focus)' : 'var(--border-strong)'}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

function FlowNodeCard({
  step,
  selected,
  gates,
  onSelect,
}: {
  step: Step;
  selected: boolean;
  gates?: GateCommandResult[];
  onSelect: () => void;
}) {
  const used = step.contextUsedTokens ?? 0;
  const limit = step.contextLimitTokens ?? 200_000;
  const pct = used > 0 ? Math.min(100, Math.round((used / Math.max(1, limit)) * 100)) : 0;
  const fillCls = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
  const st = stateClass(step.state);

  return (
    <button
      type="button"
      className={`flow-node ${selected ? 'selected' : ''} state-${st || 'idle'}`}
      onClick={onSelect}
    >
      <div className="flow-node-top">
        <span className="flow-node-role">
          <RoleGlyph role={step.role} />
          <span>{step.specialty ? `${step.role} · ${step.specialty}` : step.role}</span>
        </span>
        <span className="flow-node-right">
          {step.revision > 1 && (
            <span className="flow-rework-tag">
              <RotateCcw size={10} /> v{step.revision}
            </span>
          )}
          <span className={`dot ${st}`} />
        </span>
      </div>

      <div className="flow-node-title">{step.title}</div>

      <div className="flow-node-meta mono">
        <span>{step.assignedAdapter || step.assignedProfileName || 'engine'}</span>
        {step.assignedModel && <span>· {step.assignedModel}</span>}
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

      {gates && gates.length > 0 && (
        <div className="flow-node-gates">
          {gates.map((g) => (
            <span key={g.gateId} className={`flow-gate-chip ${g.passed ? 'pass' : 'fail'}`}>
              {g.passed ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
              {g.gateId}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

export const WorkflowGraph: React.FC<WorkflowGraphProps> = ({
  steps,
  gateResults,
  reworkRound = 0,
  selectedStepId,
  onSelectStep,
  t,
}) => {
  const [expanded, setExpanded] = useState(false);

  const commanders = steps.filter((s) => s.role === 'commander');
  const workers = steps.filter((s) => s.role === 'worker');
  const verifiers = steps.filter((s) => s.role === 'verifier');

  const stages = [
    { key: 'plan', label: t('stagePlan'), items: commanders },
    { key: 'work', label: t('stageWork'), items: workers },
    { key: 'verify', label: t('stageVerify'), items: verifiers },
  ].filter((st) => st.items.length > 0);

  const content = (
    <div className={`flow-canvas ${expanded ? 'expanded' : ''}`}>
      <div className="flow-canvas-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="flow-canvas-title">{t('tabFlow')}</span>
          {reworkRound > 0 && (
            <span className="badge warning" style={{ height: 20, fontSize: 10.5 }}>
              <RotateCcw size={10} /> {t('reworkRound', { n: reworkRound })}
            </span>
          )}
        </div>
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

      <div className="flow-stages">
        {stages.map((stage, idx) => {
          const next = stages[idx + 1];
          const isParallel = stage.items.length > 1;
          return (
            <React.Fragment key={stage.key}>
              <div className="flow-stage">
                <div className="flow-stage-label">
                  <span className="flow-stage-num">{idx + 1}</span>
                  <span>{stage.label}</span>
                </div>
                <div
                  className={`flow-stage-grid ${
                    isParallel ? (expanded ? 'cols-3' : 'cols-2') : 'cols-1'
                  }`}
                >
                  {stage.items.map((step) => (
                    <FlowNodeCard
                      key={step.id}
                      step={step}
                      selected={step.id === selectedStepId}
                      gates={stage.key === 'verify' ? gateResults : undefined}
                      onSelect={() => onSelectStep(step.id)}
                    />
                  ))}
                </div>
              </div>

              {next && (
                <StageConnector
                  fromCount={stage.items.length}
                  toCount={next.items.length}
                  active={next.items.some(
                    (s) => s.state === 'running' || s.state === 'succeeded'
                  )}
                />
              )}
            </React.Fragment>
          );
        })}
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
