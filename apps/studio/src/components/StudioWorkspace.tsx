import React, { useEffect, useMemo, useRef, useState } from 'react';
import { isActiveRun } from '@drongo/protocol';
import type {
  BossChatMessage,
  ClarifyRunRequest,
  DeliverySummary,
  QuotaWindow,
  RunDetailSnapshot,
  RunMode,
  Step,
  TokenProfile,
  UsageSummary,
} from '@drongo/protocol';
import {
  ArrowUp,
  AtSign,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  FileCode2,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Square,
  Terminal,
  Users,
  Workflow,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { fmtTokens, type MessageKey } from '../i18n';
import { ClarificationCard } from './ClarificationCard';
import { LiveProcessCard, StepTraceEntries } from './LiveProcessCard';
import { MarkdownContent } from './MarkdownContent';
import { WorkflowGraph } from './WorkflowGraph';
import { buildRunTrace } from '../runTrace';

interface StudioWorkspaceProps {
  messages: BossChatMessage[];
  activeRun?: RunDetailSnapshot;
  usageSummary: UsageSummary;
  quotas: QuotaWindow[];
  showUsageInInspector: boolean;
  showContextStrip: boolean;
  inspectorOpen: boolean;
  onOpenInspector?: () => void;
  autoApprovePlan: boolean;
  onToggleAutoApprove: (next: boolean) => void;
  onOpenUsageDrawer: () => void;
  runMode: RunMode;
  tokenProfile: TokenProfile;
  onChangeRunMode: (mode: RunMode) => void;
  onChangeTokenProfile: (profile: TokenProfile) => void;
  onSearchFiles: (query: string) => Promise<string[]>;
  onOpenTeamDrawer: () => void;
  leadAgentName?: string;
  onSubmitIntent: (intent: string, opts: { mode: RunMode; tokenProfile: TokenProfile; contextFiles: string[] }) => Promise<boolean>;
  onEditLastPrompt?: (runId: string, prompt: string) => Promise<boolean>;
  onApproveRun: (runId: string) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  onClarifyRun: (runId: string, body: ClarifyRunRequest) => Promise<void>;
  onNewSession: () => void;
  onDeliverRun: (
    runId: string,
    action: 'merge' | 'keep-branch' | 'rework',
    feedback?: string
  ) => Promise<void>;
  busy: boolean;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

function formatRoutingReason(raw?: string): string {
  if (!raw) return '';
  if (!raw.includes('role=') || !raw.includes('verify=')) return raw;
  const parts = Object.fromEntries(
    raw.split(/\s+/).map((kv) => kv.split('='))
  );
  const items: string[] = [];
  if (parts.role) items.push(`Role: ${parts.role}`);
  if (parts.verify && parts.verify !== '0') items.push(`Verify +${parts.verify}`);
  if (parts.specialty && parts.specialty !== '0') items.push(`Specialty +${parts.specialty}`);
  if (parts.cost && parts.cost !== '0') items.push(`Cost priority +${parts.cost}`);
  if (parts.default && parts.default !== '0') items.push('Default binding');
  return items.length ? items.join(' · ') : raw;
}

type AuxTab = 'flow' | 'diff' | 'audit';

function dotClass(state: Step['state']) {
  if (state === 'succeeded') return 'pass';
  if (state === 'running') return 'running';
  if (state === 'failed') return 'fail';
  if (state === 'retry_wait') return 'warning';
  return '';
}

function CopyReply({ content, t }: { content: string; t: StudioWorkspaceProps['t'] }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button className="msg-copy-btn" title={t(copied ? 'copied' : 'copyCmd')} onClick={async () => {
      try {
        await navigator.clipboard.writeText(content);
        setCopied(true);
      } catch { /* Clipboard access can be disabled by the browser. */ }
    }}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {t(copied ? 'copied' : 'copyCmd')}
    </button>
  );
}

function renderDiff(diff: string) {
  return diff.split('\n').map((line, i) => {
    const cls =
      line.startsWith('+') && !line.startsWith('+++')
        ? 'diff-add'
        : line.startsWith('-') && !line.startsWith('---')
          ? 'diff-del'
          : line.startsWith('@@')
            ? 'diff-hunk'
            : '';
    return (
      <div key={i} className={cls}>
        {line || ' '}
      </div>
    );
  });
}

function DeliverySheet({
  delivery,
  historical = false,
  busy,
  onDeliver,
  onOpenDiffTab,
  t,
}: {
  delivery: DeliverySummary;
  historical?: boolean;
  busy: boolean;
  onDeliver: (action: 'merge' | 'keep-branch' | 'rework', feedback?: string) => void;
  onOpenDiffTab: () => void;
  t: StudioWorkspaceProps['t'];
}) {
  return (
    <div className="delivery-sheet">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
          <ShieldCheck size={15} color="var(--emerald)" />
          <span>{t('deliveryPassed')}</span>
        </div>
        <span className="badge pass mono">
          <GitBranch size={11} /> {delivery.resultBranch}
        </span>
      </div>

      <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
        {delivery.verdict.summary}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {delivery.verdict.gateResults.map((g) => (
          <span key={g.gateId} className={`badge ${g.passed ? 'pass' : 'fail'}`}>
            {g.passed ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
            {g.gateId} · {g.durationMs}ms
          </span>
        ))}
        <span className="badge">
          {t('filesChanged', { count: delivery.filesChanged.length })}
        </span>
      </div>

      {!historical && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7, paddingTop: 2 }}>
        <button
          className="btn btn-emerald btn-xs"
          disabled={busy || delivery.deliveredAction === 'merged'}
          onClick={() => onDeliver('merge')}
        >
          <CheckCircle2 size={13} />
          {delivery.deliveredAction === 'merged' ? t('actionMerged') : t('actionMerge')}
        </button>
        <button
          className="btn btn-xs"
          disabled={busy}
          onClick={() => onDeliver('keep-branch')}
        >
          <GitBranch size={12} /> {t('actionKeepBranch')}
        </button>
        <button
          className="btn btn-xs"
          disabled={busy}
          onClick={() => onDeliver('rework', 'Please tighten edge-case tests and re-verify.')}
        >
          <RotateCcw size={12} /> {t('actionRework')}
        </button>
        <button className="btn btn-ghost btn-xs" onClick={onOpenDiffTab}>
          <FileDiff size={12} /> {t('showDiff')}
        </button>
      </div>}
    </div>
  );
}

export const StudioWorkspace: React.FC<StudioWorkspaceProps> = ({
  messages,
  activeRun,
  usageSummary,
  quotas,
  showUsageInInspector,
  showContextStrip,
  inspectorOpen,
  onOpenInspector,
  autoApprovePlan,
  onToggleAutoApprove,
  onOpenUsageDrawer,
  runMode,
  tokenProfile,
  onChangeRunMode,
  onChangeTokenProfile,
  onSearchFiles,
  onOpenTeamDrawer,
  leadAgentName,
  onSubmitIntent,
  onEditLastPrompt,
  onApproveRun,
  onCancelRun,
  onClarifyRun,
  onNewSession,
  onDeliverRun,
  busy,
  t,
}) => {
  const [draft, setDraft] = useState('');
  const [edit, setEdit] = useState<string | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [pinnedFiles, setPinnedFiles] = useState<string[]>([]);
  const [filePickerOpen, setFilePickerOpen] = useState<'button' | 'mention' | null>(null);
  const [fileQuery, setFileQuery] = useState('');
  const [fileOptions, setFileOptions] = useState<string[] | null>(null);
  const [fileActiveIdx, setFileActiveIdx] = useState(0);
  const activeOption = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!filePickerOpen) return;
    let current = true;
    setFileOptions(null);
    setFileActiveIdx(0);
    const timer = setTimeout(() => {
      void onSearchFiles(fileQuery).then(files => {
        if (current) setFileOptions(files.filter(file => !pinnedFiles.includes(file)));
      }).catch(() => { if (current) setFileOptions([]); });
    }, 120);
    return () => { current = false; clearTimeout(timer); };
  }, [filePickerOpen, fileQuery, onSearchFiles, pinnedFiles]);
  useEffect(() => {
    activeOption.current?.scrollIntoView?.({ block: 'nearest' });
  }, [fileActiveIdx, fileOptions]);
  const pickFile = (file: string) => {
    if (!pinnedFiles.includes(file) && pinnedFiles.length < 12) setPinnedFiles([...pinnedFiles, file]);
    if (filePickerOpen === 'mention') setDraft(value => value.replace(/@\S*$/, ''));
    setFilePickerOpen(null);
    composer.current?.focus();
  };
  const pickerKey = (e: React.KeyboardEvent) => {
    if (!filePickerOpen || e.nativeEvent.isComposing) return false;
    const count = fileOptions?.length ?? 0;
    if (e.key === 'Escape') {
      setFilePickerOpen(null);
      composer.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (count) setFileActiveIdx(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + count) % count);
    } else if (e.key === 'Enter') {
      const file = fileOptions?.[fileActiveIdx];
      if (file) pickFile(file);
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  const editor = useRef<HTMLTextAreaElement>(null);
  const lastUser = onEditLastPrompt && [...messages].reverse().find(m => m.role === 'user');
  const failedRun = activeRun?.run.state === 'failed' ? activeRun : undefined;
  const failedAttempt = failedRun && [...failedRun.attempts].reverse().find(a => a.outcome === 'failed');
  const failure = failedRun?.run.error || failedAttempt?.errorMessage || failedAttempt?.summary
    || failedRun?.events.filter(e => e.kind === 'error').at(-1)?.payload.summary;
  const openEditor = () => {
    if (edit !== null) editor.current?.focus();
    else if (lastUser) setEdit(lastUser.content);
  };
  const closeEditor = () => {
    setEdit(null);
    composer.current?.focus();
  };
  const resend = async (prompt: string) => {
    if (!activeRun || !onEditLastPrompt || busy || !prompt.trim()) return;
    if (await onEditLastPrompt(activeRun.run.id, prompt.trim())) closeEditor();
  };
  const [auxTab, setAuxTab] = useState<AuxTab>('flow');
  const [manualStepId, setManualStepId] = useState<string | undefined>(undefined);
  const [followLive, setFollowLive] = useState(true);
  const [selectionNonce, setSelectionNonce] = useState(0);

  const traceModel = useMemo(
    () => (activeRun ? buildRunTrace(activeRun) : undefined),
    [activeRun]
  );
  const isInFlight = traceModel?.isRunning;
  const isStoppable = activeRun && isActiveRun(activeRun.run.state);

  const steps = activeRun?.steps ?? [];
  const effectiveSelectedStepId = followLive
    ? traceModel?.defaultSelectedStepId
    : manualStepId ?? traceModel?.defaultSelectedStepId;

  const selectedTrace = useMemo(() => {
    if (!traceModel) return undefined;
    if (effectiveSelectedStepId && traceModel.traceById.has(effectiveSelectedStepId)) {
      return traceModel.traceById.get(effectiveSelectedStepId);
    }
    return traceModel.traces[traceModel.traces.length - 1];
  }, [traceModel, effectiveSelectedStepId]);

  const selectedStep = selectedTrace?.step;
  const stepAttempts = selectedTrace?.attempts ?? [];
  const stepVerdicts = selectedTrace?.verdicts ?? [];

  const handleSelectStep = (
    stepId: string,
    opts?: { openInspector?: boolean; fromGraph?: boolean }
  ) => {
    setManualStepId(stepId);
    setFollowLive(false);
    if (opts?.fromGraph) {
      setSelectionNonce((n) => n + 1);
    }
    if (opts?.openInspector) {
      setAuxTab('flow');
      onOpenInspector?.();
    }
  };

  // Split messages chronologically around the initiating user prompt so LiveProcessCard
  // renders right beneath the user prompt and ABOVE the final commander response/delivery.
  const lastUserIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return i;
    }
    return -1;
  }, [messages]);

  const preProcessMessages = lastUserIndex >= 0 ? messages.slice(0, lastUserIndex + 1) : messages;
  const postProcessMessages = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || busy || isInFlight) return;
    if (await onSubmitIntent(trimmed, { mode: runMode, tokenProfile, contextFiles: pinnedFiles })) {
      setDraft('');
      setPinnedFiles([]);
      setFilePickerOpen(null);
    }
  };
  const savings = activeRun?.run.tokenSavings;
  const skipped = (savings?.skippedWorkerCalls ?? 0) + (savings?.skippedVerifierCalls ?? 0);
  const ultraStats = (['quotaFailovers', 'repoMapBriefs', 'effortEscalations', 'crossModelReviews'] as const)
    .flatMap(key => {
      const count = savings?.[key] ?? 0;
      return count > 0 ? [t(key, { count })] : [];
    });

  return (
    <div className={`workspace-split ${inspectorOpen ? '' : 'inspector-hidden'}`}>
      {/* Center Thread Column */}
      <section className="thread-column">
        {/* Active Agent Context Window Strip (toggleable) */}
        {showContextStrip && steps.length > 0 && (
          <div className="context-strip">
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--ink-muted)',
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                flexShrink: 0,
              }}
            >
              <Cpu size={12} /> {t('contextUsageLabel')}
            </span>
            {steps.map((s) => {
              const used = s.contextUsedTokens ?? 0;
              const limit = s.contextLimitTokens ?? 200_000;
              const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
              const fillCls = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
              return (
                <button
                  key={s.id}
                  className={`agent-ctx-pill ${selectedStep?.id === s.id ? 'active' : ''}`}
                  onClick={() => {
                    handleSelectStep(s.id, { openInspector: true, fromGraph: true });
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, fontWeight: 550 }}>
                      <span className={`dot ${dotClass(s.state)}`} />
                      {s.assignedAdapter ?? s.role}
                      {s.specialty ? ` · ${s.specialty}` : ''}
                    </span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                      {pct}%
                    </span>
                  </div>
                  <div className="ctx-bar-track">
                    <div className={`ctx-bar-fill ${fillCls}`} style={{ width: `${Math.max(used > 0 ? 4 : 0, pct)}%` }} />
                  </div>
                  <div className="mono" style={{ fontSize: 10, color: 'var(--ink-muted)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>{fmtTokens(used)} / {fmtTokens(limit)}</span>
                    {s.revision > 1 && <span style={{ color: 'var(--amber)' }}>v{s.revision}</span>}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        <div className="thread-scroll">
          <div className="thread-inner">
            {messages.length === 0 && !activeRun ? (
              <div className="empty-hero">
                <div className="brand-glyph" style={{ width: 38, height: 38, fontSize: 18, borderRadius: 11 }}>
                  D
                </div>
                <h2>{t('emptyTitle')}</h2>
                <p>{t('emptyDesc')}</p>
              </div>
            ) : (
              <>
                {preProcessMessages.map((msg) => (
                  <div key={msg.id} className={`msg-row ${msg.role}`}>
                    <div className="msg-label">
                      {msg.id === lastUser?.id && edit === null && (
                        <button className="icon-btn prompt-pencil" disabled={busy} title={t('editPrompt')}
                          aria-label={t('editPrompt')} onClick={openEditor}>
                          <Pencil size={13} />
                        </button>
                      )}
                      <span>
                        {msg.role === 'user'
                          ? t('roleUser')
                          : msg.role === 'commander'
                            ? t('roleCommander')
                            : t('roleSystem')}
                      </span>
                      <span className="mono">
                        {new Date(msg.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      {msg.role === 'commander' && <CopyReply content={msg.content} t={t} />}
                    </div>

                    {msg.id === lastUser?.id && edit !== null ? (
                      <form className="prompt-editor" onSubmit={e => { e.preventDefault(); void resend(edit); }}>
                        <textarea ref={editor} autoFocus aria-label={t('editPrompt')} value={edit} readOnly={busy}
                          rows={Math.min(10, Math.max(3, edit.split('\n').length))}
                          onChange={e => setEdit(e.target.value)}
                          onKeyDown={e => {
                            if (e.nativeEvent.isComposing || busy) return;
                            if (e.key === 'Escape') { e.preventDefault(); closeEditor(); }
                            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                              e.preventDefault();
                              void resend(edit);
                            }
                          }}
                        />
                        <div className="prompt-actions">
                          <button type="button" className="btn btn-xs" disabled={busy} onClick={closeEditor}>{t('cancel')}</button>
                          <button className="btn btn-cta btn-xs" disabled={busy || !edit.trim()}>{t('saveResend')}</button>
                        </div>
                      </form>
                    ) : msg.role === 'user' ? (
                      <div className="msg-user-pill">{msg.content}</div>
                    ) : (
                      <div className="msg-assistant-body">
                        <MarkdownContent content={msg.content} />
                        {msg.deliverySummary && activeRun && (
                          <DeliverySheet
                            delivery={msg.deliverySummary}
                            historical={lastUserIndex >= 0}
                            busy={busy}
                            onDeliver={(action, feedback) =>
                              void onDeliverRun(activeRun.run.id, action, feedback)
                            }
                            onOpenDiffTab={() => {
                              setAuxTab('diff');
                              onOpenInspector?.();
                            }}
                            t={t}
                          />
                        )}
                      </div>
                    )}
                  </div>
                ))}

                {activeRun && traceModel && (
                  <LiveProcessCard
                    runId={activeRun.run.id}
                    runState={activeRun.run.state}
                    model={traceModel}
                    selectedStepId={selectedStep?.id}
                    selectionNonce={selectionNonce}
                    onSelectStep={handleSelectStep}
                    onStop={() => void onCancelRun(activeRun.run.id)}
                    t={t}
                  />
                )}

                {activeRun?.run.state === 'awaiting_approval' && (
                  <div className="sheet" style={{ borderColor: 'var(--border-focus)' }}>
                    <div style={{ fontWeight: 600 }}>{t('planReadyTitle')}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginTop: 4 }}>
                      {t('planReadyDesc', { count: activeRun.steps.length })}
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                      <button
                        className="btn btn-cta btn-xs"
                        disabled={busy}
                        onClick={() => void onApproveRun(activeRun.run.id)}
                      >
                        <Play size={12} /> {t('approveAndRun')}
                      </button>
                      <button
                        className="btn btn-xs"
                        onClick={() => void onCancelRun(activeRun.run.id)}
                      >
                        {t('cancelRun')}
                      </button>
                    </div>
                  </div>
                )}

                {failedRun && (
                  <div className="sheet prompt-failure" role="status">
                    <strong><XCircle size={15} /> {t('runFailed')}</strong>
                    {!(traceModel && (traceModel.traces.some((tr) => tr.errors.length > 0) || traceModel.looseErrors.length > 0)) && (
                      <p>{typeof failure === 'string' && failure.trim()
                        ? failure.trim().split(/\r?\n/, 1)[0].slice(0, 300) : t('failureUnknown')}</p>
                    )}
                    {lastUser && (
                      <div className="prompt-actions">
                        <button className="btn btn-xs" disabled={busy} onClick={openEditor}>
                          <Pencil size={12} /> {t('editPrompt')}
                        </button>
                        <button className="btn btn-xs" disabled={busy} onClick={() => void resend(lastUser.content)}>
                          <RotateCcw size={12} /> {t('retryPrompt')}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {postProcessMessages.map((msg) => (
                  <div key={msg.id} className={`msg-row ${msg.role}`}>
                    <div className="msg-label">
                      <span>
                        {msg.role === 'commander' ? t('roleCommander') : t('roleSystem')}
                      </span>
                      <span className="mono">
                        {new Date(msg.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      {msg.role === 'commander' && <CopyReply content={msg.content} t={t} />}
                    </div>
                    <div className="msg-assistant-body">
                      <MarkdownContent content={msg.content} />
                      {msg.deliverySummary && activeRun && (
                        <DeliverySheet
                          delivery={msg.deliverySummary}
                          busy={busy}
                          onDeliver={(action, feedback) =>
                            void onDeliverRun(activeRun.run.id, action, feedback)
                          }
                          onOpenDiffTab={() => {
                            setAuxTab('diff');
                            onOpenInspector?.();
                          }}
                          t={t}
                        />
                      )}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>

        {/* Floating Centered Composer */}
        <div className="composer-dock">
          {activeRun?.run.state === 'cancelled' && (
            <div className="stopped-hint" role="status"><Square size={12} />{t('stoppedHint')}</div>
          )}
          {activeRun?.run.state === 'paused' && activeRun.pendingClarification && (
            <ClarificationCard key={activeRun.pendingClarification.id} pending={activeRun.pendingClarification}
              busy={busy} onClarify={body => void onClarifyRun(activeRun.run.id, body)}
              onStop={() => void onCancelRun(activeRun.run.id)} t={t} />
          )}
          <div className="composer-box" onBlur={e => {
            if (!e.currentTarget.contains(e.relatedTarget)) setFilePickerOpen(null);
          }}>
            {filePickerOpen && (
              <div className="file-picker-popover">
                {filePickerOpen === 'button' && (
                  <input autoFocus aria-label={t('searchFiles')} placeholder={t('searchFiles')} value={fileQuery}
                    role="combobox" aria-expanded="true" aria-controls="composer-files" aria-autocomplete="list"
                    aria-activedescendant={fileOptions?.length ? 'file-option-' + fileActiveIdx : undefined}
                    onChange={e => setFileQuery(e.target.value)} onKeyDown={pickerKey} />
                )}
                <div id="composer-files" role="listbox" aria-label={t('pinFiles')}>
                  {fileOptions?.map((file, i) => (
                    <button key={file} id={'file-option-' + i} role="option" aria-selected={fileActiveIdx === i}
                      ref={i === fileActiveIdx ? activeOption : undefined} tabIndex={-1}
                      onMouseDown={e => e.preventDefault()} onClick={() => pickFile(file)}>
                      <FileCode2 size={13} /><span>{file}</span>
                    </button>
                  ))}
                </div>
                {!fileOptions?.length && <div className="file-picker-status" role="status">
                  {t(fileOptions ? 'noMatchingFiles' : 'searchingFiles')}
                </div>}
              </div>
            )}
            {pinnedFiles.length > 0 && <div className="pinned-files-bar" aria-label={t('pinnedFiles')}>
              {pinnedFiles.map(file => (
                <button key={file} className="pinned-file-chip" title={t('unpinFile', { file })}
                  aria-label={t('unpinFile', { file })} onClick={() => setPinnedFiles(pinnedFiles.filter(f => f !== file))}>
                  <FileCode2 size={12} /><span>{file}</span><X size={11} />
                </button>
              ))}
            </div>}
            <textarea
              ref={composer}
              value={draft}
              aria-controls={filePickerOpen === 'mention' ? 'composer-files' : undefined}
              aria-activedescendant={filePickerOpen === 'mention' && fileOptions?.length ? 'file-option-' + fileActiveIdx : undefined}
              onChange={e => {
                const value = e.target.value;
                setDraft(value);
                const mention = /(?:^|\s)@(\S*)$/.exec(value);
                if (mention && pinnedFiles.length < 12 && e.target.selectionEnd === value.length) {
                  setFileQuery(mention[1]);
                  setFilePickerOpen('mention');
                } else setFilePickerOpen(null);
              }}
              readOnly={busy || isInFlight}
              placeholder={t(isInFlight ? 'composerRunning' : activeRun ? 'composerFollowUp' : 'composerPlaceholder')}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || pickerKey(e)) return;
                if (e.key === 'ArrowUp' && draft === '' && lastUser && !busy) {
                  e.preventDefault();
                  openEditor();
                }
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="composer-bar">
              <div className="composer-controls">
                <div className="mode-pill" role="group" aria-label={t('runMode')}>
                  {(['auto', 'chat', 'build'] as const).map(mode => (
                    <button key={mode} aria-pressed={mode === runMode} title={t(`hint_${mode}`)}
                      onClick={() => onChangeRunMode(mode)}>{t(`mode_${mode}`)}</button>
                  ))}
                </div>
                <div className="mode-pill" role="group" aria-label={t('tokenProfile')}>
                  {(['eco', 'balanced', 'ultra', 'max'] as const).map(profile => (
                    <button key={profile} aria-pressed={profile === tokenProfile} title={t(`hint_${profile}`)}
                      className={`profile-${profile}${profile === tokenProfile ? ' active' : ''}`}
                      onClick={() => onChangeTokenProfile(profile)}>{t(`profile_${profile}`)}</button>
                  ))}
                </div>
                <button className="btn btn-ghost btn-xs" aria-label={t('pinFiles')} title={t('pinFiles')}
                  aria-haspopup="listbox" aria-expanded={!!filePickerOpen} disabled={pinnedFiles.length >= 12 || busy || isInFlight}
                  onClick={() => {
                    if (filePickerOpen) setFilePickerOpen(null);
                    else { setFileQuery(''); setFilePickerOpen('button'); }
                  }}><AtSign size={14} /></button>
                {runMode !== 'chat' && <label className="composer-auto-approve">
                  <input type="checkbox" checked={autoApprovePlan} onChange={e => onToggleAutoApprove(e.target.checked)} />
                  {t('autoApprove')}
                </label>}
              </div>

              <div className="composer-actions">
                <button className="btn btn-ghost btn-xs lead-agent-chip" title={t('openTeam')} onClick={onOpenTeamDrawer}>
                  <Users size={12} /><span>{leadAgentName ? t('leadAgent', { name: leadAgentName }) : t('hudAgents')}</span>
                </button>
                {activeRun && <button className="btn btn-ghost btn-xs" onClick={onNewSession}>
                  <Plus size={13} />{t('newSession')}
                </button>}
                {isStoppable && <button className="btn btn-xs stop-button" onClick={() => void onCancelRun(activeRun.run.id)}>
                  <Square size={12} />{t('stopRun')}
                </button>}
                <button className="btn btn-cta btn-xs" disabled={busy || isInFlight || !draft.trim()}
                  onClick={() => void handleSend()}>
                  <ArrowUp size={13} /> {t(activeRun ? 'sendFollowUp' : 'sendTask')}
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Right Auxiliary Inspector Pane */}
      {inspectorOpen && (
        <aside className="aux-pane">
          <div className="aux-tabs">
            <div className="aux-tab-list">
              <button
                className={`aux-tab ${auxTab === 'flow' ? 'active' : ''}`}
                onClick={() => setAuxTab('flow')}
              >
                <Workflow size={13} /> {t('tabFlow')}
              </button>
              <button
                className={`aux-tab ${auxTab === 'diff' ? 'active' : ''}`}
                onClick={() => setAuxTab('diff')}
              >
                <FileDiff size={13} /> {t('tabDiff')}
              </button>
              <button
                className={`aux-tab ${auxTab === 'audit' ? 'active' : ''}`}
                onClick={() => setAuxTab('audit')}
              >
                <Terminal size={13} /> {t('tabAudit')}
              </button>
            </div>
            {activeRun && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                {activeRun.run.mandate.hash.slice(0, 10)}
              </span>
            )}
          </div>

          <div className="aux-body">
            {savings && (savings.savedInputTokens > 0 || skipped > 0 || ultraStats.length > 0) && (
              <button className="savings-pill" onClick={onOpenUsageDrawer}
                title={[t('savingsBreakdown', { workers: savings.skippedWorkerCalls, verifiers: savings.skippedVerifierCalls,
                  diff: savings.distilledDiffChars, history: savings.compactedHistoryChars, resumes: savings.deltaResumes }), ...ultraStats].join(' · ')}>
                <Zap size={12} />{savings.savedInputTokens > 0
                  ? t('savedTokens', { tokens: fmtTokens(savings.savedInputTokens) })
                  : skipped > 0 ? t('skippedCalls', { count: skipped }) : ultraStats[0]}
              </button>
            )}
            {!!activeRun?.run.contextFiles?.length && <div className="pinned-files-bar run-context-files">
              <span>{t('pinnedFiles')}</span>
              {activeRun.run.contextFiles.map(file => (
                <span key={file} className="pinned-file-chip" title={file}><FileCode2 size={12} /><span>{file}</span></span>
              ))}
            </div>}
            {/* Compact Inline Usage & Quota Card (only when user docks Usage in Inspector) */}
            {showUsageInInspector && (
              <div
                className="sheet"
                style={{ padding: '10px 12px', cursor: 'pointer', flexShrink: 0 }}
                onClick={onOpenUsageDrawer}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600 }}>{t('hudUsage')}</span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                    {fmtTokens(usageSummary.totalInputTokens + usageSummary.totalOutputTokens)} tok · $
                    {usageSummary.totalCostUsd.toFixed(4)}
                  </span>
                </div>
                {quotas.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                    {quotas.slice(0, 3).map((q) => (
                      <span key={q.id} className="badge" style={{ fontSize: 10.5 }}>
                        <span
                          className={`dot ${
                            typeof q.remainingPct === 'number'
                              ? q.remainingPct < 25
                                ? 'warning'
                                : 'pass'
                              : ''
                          }`}
                        />
                        {q.provider.split(' ')[0]}{' '}
                        {typeof q.remainingPct === 'number' ? `${q.remainingPct}%` : q.windowKind}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {!activeRun ? (
              <div style={{ color: 'var(--ink-muted)', fontSize: 12.5, padding: 12 }}>
                {t('noActiveRun')}
              </div>
            ) : auxTab === 'flow' && traceModel ? (
              <>
                <WorkflowGraph
                  model={traceModel}
                  delivery={activeRun.delivery}
                  reworkRound={activeRun.run.reworkRound}
                  selectedStepId={selectedStep?.id}
                  followLive={followLive}
                  onToggleFollowLive={() => {
                    setFollowLive((v) => !v);
                    setManualStepId(undefined);
                  }}
                  onSelectStep={(id) => handleSelectStep(id, { fromGraph: true })}
                  onSelectDeliver={() => setAuxTab('diff')}
                  t={t}
                />

                {selectedStep && selectedTrace && (
                  <div className="sheet" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 13.5 }}>{selectedStep.title}</div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 2 }}>
                          {selectedStep.kind === 'gate'
                            ? selectedStep.description || t('stageGate')
                            : [selectedStep.assignedProfileName ?? selectedStep.assignedAdapter, selectedStep.assignedModel]
                                .filter(Boolean)
                                .join(' · ')}
                        </div>
                      </div>
                      <span className={`badge ${selectedStep.role}`}>{selectedStep.role}</span>
                    </div>

                    {/* Step's own live thinking, tools, gates & errors inside Inspector too */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                        {t('stepActivityTitle')}
                      </div>
                      <StepTraceEntries trace={selectedTrace} t={t} compact />
                    </div>

                    {selectedStep.contextLimitTokens && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5 }}>
                          <span style={{ color: 'var(--ink-muted)' }}>{t('contextUsageLabel')}</span>
                          <span className="mono">
                            {fmtTokens(selectedStep.contextUsedTokens)} / {fmtTokens(selectedStep.contextLimitTokens)} (
                            {Math.min(
                              100,
                              Math.round(
                                ((selectedStep.contextUsedTokens ?? 0) /
                                  Math.max(1, selectedStep.contextLimitTokens)) *
                                  100
                              )
                            )}
                            %)
                          </span>
                        </div>
                        <div className="ctx-bar-track">
                          <div
                            className="ctx-bar-fill"
                            style={{
                              width: `${Math.min(
                                100,
                                Math.round(
                                  ((selectedStep.contextUsedTokens ?? 0) /
                                    Math.max(1, selectedStep.contextLimitTokens)) *
                                    100
                                )
                              )}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {selectedStep.routingReason && (
                      <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                        <strong style={{ color: 'var(--ink-muted)', fontWeight: 500 }}>
                          {t('routingReason')}:
                        </strong>{' '}
                        {formatRoutingReason(selectedStep.routingReason)}
                      </div>
                    )}

                    {stepAttempts.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                          {t('attemptsTitle')}
                        </div>
                        {stepAttempts.map((att) => (
                          <div
                            key={att.id}
                            style={{
                              padding: '8px 10px',
                              borderRadius: 8,
                              border: '1px solid var(--border)',
                              background: 'var(--bg-elevated)',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5 }}>
                              <span className="mono" style={{ color: 'var(--ink-muted)' }}>
                                #{att.ordinal} · epoch {att.leaseEpoch}
                              </span>
                              <span className={`badge ${att.outcome === 'succeeded' ? 'pass' : 'fail'}`}>
                                {att.outcome}
                              </span>
                            </div>
                            {att.summary && (
                              <div style={{ marginTop: 5, fontSize: 12.5 }}>{att.summary}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {stepVerdicts.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                          {t('verdictsTitle')}
                        </div>
                        {stepVerdicts.map((v) => (
                          <div
                            key={v.id}
                            style={{
                              padding: '9px 10px',
                              borderRadius: 8,
                              border: `1px solid ${v.decision === 'PASS' ? 'var(--emerald-border)' : 'var(--rose-border)'}`,
                              background: v.decision === 'PASS' ? 'var(--emerald-bg)' : 'var(--rose-bg)',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span className={`badge ${v.decision === 'PASS' ? 'pass' : 'reject'}`}>
                                {v.decision}
                              </span>
                              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                                <GitCommitHorizontal size={11} style={{ verticalAlign: 'middle' }} /> {v.candidateSha}
                              </span>
                            </div>
                            <div style={{ marginTop: 6, fontSize: 12.5 }}>{v.summary}</div>
                            {v.findings.map((f, idx) => (
                              <div key={idx} style={{ marginTop: 5, fontSize: 12, color: 'var(--ink-secondary)' }}>
                                <strong className="mono">[{f.criterionId}]</strong> {f.message}
                                {f.evidence && (
                                  <div className="mono" style={{ marginTop: 2, fontSize: 11, color: 'var(--amber)' }}>
                                    {t('evidencePrefix')}: {f.evidence}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : auxTab === 'diff' ? (
              activeRun.delivery ? (
                <>
                  <div className="sheet" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                        {activeRun.delivery.resultBranch}
                      </span>
                      <span className="badge pass">
                        {t('filesChanged', { count: activeRun.delivery.filesChanged.length })}
                      </span>
                    </div>
                    {activeRun.delivery.filesChanged.map((f) => (
                      <div
                        key={f.path}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 12,
                          padding: '4px 0',
                          borderBottom: '1px solid var(--border)',
                        }}
                      >
                        <span className="mono">{f.path}</span>
                        <span className="mono">
                          <span style={{ color: 'var(--emerald)' }}>+{f.additions}</span>{' '}
                          <span style={{ color: 'var(--rose)' }}>-{f.deletions}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="code-surface">{renderDiff(activeRun.delivery.diffPreview)}</div>
                </>
              ) : (
                <div style={{ color: 'var(--ink-muted)', fontSize: 12.5, padding: 12 }}>
                  {t('noDiffYet')}
                </div>
              )
            ) : (
              <div className="code-surface" style={{ flex: 1 }}>
                {activeRun.events.length === 0 ? (
                  <span style={{ color: 'var(--ink-muted)' }}>{t('noEventsYet')}</span>
                ) : (
                  activeRun.events.map((ev) => (
                    <div key={ev.seq} style={{ marginBottom: 4 }}>
                      <span style={{ color: 'var(--ink-muted)' }}>
                        #{String(ev.seq).padStart(2, '0')}{' '}
                      </span>
                      <span style={{ color: 'var(--sky)' }}>[{ev.kind}] </span>
                      <span style={{ color: 'var(--ink-secondary)' }}>
                        {JSON.stringify(ev.payload)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
};
