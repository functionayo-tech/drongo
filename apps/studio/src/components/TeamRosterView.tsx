import React, { useState } from 'react';
import type {
  AdapterKind,
  AgentProfile,
  CostTier,
  DiscoveredModels,
  DiscoveredTool,
  DoctorReport,
  DrongoConfig,
  ModelOption,
  ReasoningEffort,
  RoleKind,
  SpecialtyTag,
} from '@drongo/protocol';
import {
  Check,
  CheckCircle2,
  Copy,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { MessageKey } from '../i18n';

interface TeamRosterViewProps {
  config: DrongoConfig;
  doctor: DoctorReport;
  models?: DiscoveredModels | null;
  loadingModels?: boolean;
  verifyingKey: string | null;
  onRefreshDoctor: () => Promise<void>;
  onSaveConfig: (next: DrongoConfig) => Promise<void>;
  onVerifyAgent: (profileId: string, role: RoleKind, live: boolean) => Promise<void>;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const ALL_ROLES: RoleKind[] = ['commander', 'worker', 'verifier'];
const ALL_EFFORTS: ReasoningEffort[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_SUGGESTIONS: Record<AdapterKind, string[]> = {
  codex: ['default', 'gpt-5.4', 'gpt-5.3-codex', 'o3'],
  claude: ['default', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  antigravity: ['default', 'gemini-3.1-pro', 'gemini-2.5-pro'],
  gemini: ['default', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  opencode: ['default', 'anthropic/claude-sonnet-4-6', 'openai/gpt-5.4'],
  pi: ['default', 'anthropic/claude-sonnet-4-6', 'openai/gpt-5.4'],
  'openai-http': ['deepseek-chat', 'deepseek-reasoner', 'gpt-5.4', 'qwen2.5-coder:32b'],
};
const ALL_SPECIALTIES: SpecialtyTag[] = [
  'backend',
  'frontend',
  'docs',
  'tests',
  'trivial',
  'security',
  'architecture',
];

const CUSTOM_MODEL_VALUE = '__drongo_custom_model__';

export const TeamRosterView: React.FC<TeamRosterViewProps> = ({
  config,
  doctor,
  models,
  loadingModels = false,
  verifyingKey,
  onRefreshDoctor,
  onSaveConfig,
  onVerifyAgent,
  t,
}) => {
  const [liveVerify, setLiveVerify] = useState(false);
  const [adding, setAdding] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newAdapter, setNewAdapter] = useState<AdapterKind>('openai-http');
  const [newModel, setNewModel] = useState('default');
  const [newCustomModel, setNewCustomModel] = useState(false);
  const [newRoles, setNewRoles] = useState<RoleKind[]>([...ALL_ROLES]);
  const [newEffort, setNewEffort] = useState<ReasoningEffort>('default');
  const [newEndpoint, setNewEndpoint] = useState('http://127.0.0.1:3425/v1');
  const [newCostTier, setNewCostTier] = useState<CostTier>('low');
  const [modelDrafts, setModelDrafts] = useState<Record<string, string>>({});
  const [customModelMode, setCustomModelMode] = useState<Record<string, boolean>>({});

  const optionsForAdapter = (adapter: AdapterKind, currentModel?: string): ModelOption[] => {
    const discovered = models?.[adapter] ?? [];
    const fallback = MODEL_SUGGESTIONS[adapter].map((id) => ({ id }));
    const seen = new Map<string, ModelOption>();
    seen.set('default', { id: 'default', label: 'default' });
    for (const item of discovered.length > 1 ? discovered : [...discovered, ...fallback]) {
      if (!seen.has(item.id)) seen.set(item.id, item);
    }
    if (currentModel && !seen.has(currentModel)) {
      seen.set(currentModel, { id: currentModel });
    }
    return [...seen.values()];
  };

  const setDefaultBinding = (profile: AgentProfile, binding: 'commander' | 'verifier') => {
    const needsRole = !profile.roles.includes(binding);
    const nextProfiles = needsRole
      ? config.profiles.map((p) =>
          p.id === profile.id ? { ...p, roles: [...p.roles, binding] } : p
        )
      : config.profiles;
    void onSaveConfig({
      ...config,
      profiles: nextProfiles,
      ...(binding === 'commander'
        ? { defaultCommanderId: profile.id }
        : { defaultVerifierId: profile.id }),
    });
  };

  const handleRemoveProfile = (profileId: string) => {
    if (config.profiles.length <= 1) return;
    const nextProfiles = config.profiles.filter((p) => p.id !== profileId);
    const nextCommander =
      config.defaultCommanderId === profileId ? nextProfiles[0]?.id : config.defaultCommanderId;
    const nextVerifier =
      config.defaultVerifierId === profileId
        ? (nextProfiles.find((p) => p.id !== nextCommander)?.id ?? nextProfiles[0]?.id)
        : config.defaultVerifierId;
    void onSaveConfig({
      ...config,
      profiles: nextProfiles,
      defaultCommanderId: nextCommander,
      defaultVerifierId: nextVerifier,
    });
  };

  const effortLabel = (effort: ReasoningEffort): string => {
    switch (effort) {
      case 'low': return t('effortLow');
      case 'medium': return t('effortMedium');
      case 'high': return t('effortHigh');
      case 'xhigh': return t('effortXHigh');
      case 'max': return t('effortMax');
      default: return t('effortDefault');
    }
  };

  const commitModel = (profile: AgentProfile) => {
    const raw = modelDrafts[profile.id];
    setCustomModelMode((prev) => ({ ...prev, [profile.id]: false }));
    if (raw === undefined) return;
    const nextModel = raw.trim() || 'default';
    setModelDrafts((prev) => {
      const next = { ...prev };
      delete next[profile.id];
      return next;
    });
    if (nextModel === profile.model) return;
    const nextProfiles = config.profiles.map((p) =>
      p.id === profile.id ? { ...p, model: nextModel } : p
    );
    void onSaveConfig({ ...config, profiles: nextProfiles });
  };

  const selectModel = (profile: AgentProfile, value: string) => {
    if (value === CUSTOM_MODEL_VALUE) {
      setCustomModelMode((prev) => ({ ...prev, [profile.id]: true }));
      setModelDrafts((prev) => ({ ...prev, [profile.id]: profile.model === 'default' ? '' : profile.model }));
      return;
    }
    if (value === profile.model) return;
    const nextProfiles = config.profiles.map((p) =>
      p.id === profile.id ? { ...p, model: value } : p
    );
    void onSaveConfig({ ...config, profiles: nextProfiles });
  };

  const changeEffort = (profile: AgentProfile, effort: ReasoningEffort) => {
    const nextEffort = effort === 'default' ? undefined : effort;
    if (profile.reasoningEffort === nextEffort) return;
    const nextProfiles = config.profiles.map((p) =>
      p.id === profile.id ? { ...p, reasoningEffort: nextEffort } : p
    );
    void onSaveConfig({ ...config, profiles: nextProfiles });
  };

  const handleQuickAddRuntime = (tool: DiscoveredTool) => {
    const baseId = tool.adapter;
    const existingIds = new Set(config.profiles.map((p) => p.id));
    const id = existingIds.has(baseId) ? `${baseId}-${Date.now().toString(36)}` : baseId;
    const profile: AgentProfile = {
      id,
      name: tool.label,
      adapter: tool.adapter,
      model: 'default',
      roles: [...ALL_ROLES],
      specialties: [],
      ...(tool.adapter === 'openai-http'
        ? { endpoint: tool.executablePath }
        : { command: tool.executablePath }),
      costTier: tool.adapter === 'openai-http' ? 'low' : 'subscription',
      enabled: true,
    };
    void onSaveConfig({ ...config, profiles: [...config.profiles, profile] });
  };

  const copyCommand = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  const toggleRole = (profile: AgentProfile, role: RoleKind) => {
    const has = profile.roles.includes(role);
    const nextRoles = has
      ? profile.roles.filter((r) => r !== role)
      : [...profile.roles, role];
    if (nextRoles.length === 0) return;
    const nextProfiles = config.profiles.map((p) =>
      p.id === profile.id ? { ...p, roles: nextRoles } : p
    );
    void onSaveConfig({ ...config, profiles: nextProfiles });
  };

  const toggleSpecialty = (profile: AgentProfile, tag: SpecialtyTag) => {
    const has = profile.specialties.includes(tag);
    const nextTags = has
      ? profile.specialties.filter((x) => x !== tag)
      : [...profile.specialties, tag];
    const nextProfiles = config.profiles.map((p) =>
      p.id === profile.id ? { ...p, specialties: nextTags } : p
    );
    void onSaveConfig({ ...config, profiles: nextProfiles });
  };

  const handleAddProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const modelValue = newModel.trim() || 'default';
    if (!newName.trim()) return;
    const id = `agent-${Date.now().toString(36)}`;
    const profile: AgentProfile = {
      id,
      name: newName.trim(),
      adapter: newAdapter,
      model: modelValue,
      ...(newEffort !== 'default' ? { reasoningEffort: newEffort } : {}),
      endpoint: newAdapter === 'openai-http' ? newEndpoint.trim() : undefined,
      roles: newRoles.length > 0 ? [...newRoles] : [...ALL_ROLES],
      specialties:
        newCostTier === 'low' || newCostTier === 'free-local'
          ? ['docs', 'trivial']
          : ['backend'],
      costTier: newCostTier,
      enabled: true,
    };
    await onSaveConfig({ ...config, profiles: [...config.profiles, profile] });
    setNewName('');
    setNewModel('default');
    setNewCustomModel(false);
    setNewRoles([...ALL_ROLES]);
    setAdding(false);
  };

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-head">
          <div>
            <h1>{t('teamTitle')}</h1>
            <p>{t('teamSubtitle')}</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: 'var(--ink-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={liveVerify}
                onChange={(e) => setLiveVerify(e.target.checked)}
              />
              {t('liveSmokeLabel')}
            </label>
            <button className="btn btn-cta" onClick={() => setAdding((v) => !v)}>
              <Plus size={14} /> {t('addAgent')}
            </button>
          </div>
        </div>

        {/* Local Runtime Discovery */}
        <div className="sheet">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <div>
              <div style={{ fontWeight: 600 }}>{t('envTitle')}</div>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                {t('envSubtitle')} · Node {doctor.nodeVersion} · SQLite{' '}
                {doctor.sqliteReady ? 'ready' : 'unavailable'}
              </div>
            </div>
            <button className="btn btn-xs" onClick={() => void onRefreshDoctor()}>
              <RefreshCw size={12} /> {t('refreshDoctor')}
            </button>
          </div>

          <table>
            <tbody>
              {doctor.tools.map((tool) => (
                <tr key={tool.adapter}>
                  <td style={{ fontWeight: 550, width: 190 }}>{tool.label}</td>
                  <td style={{ width: 160 }}>
                    <span className={`badge ${tool.detected ? 'pass' : ''}`}>
                      <span className={`dot ${tool.detected ? 'pass' : ''}`} />
                      {tool.detected ? tool.version || t('detected') : t('unavailable')}
                    </span>
                  </td>
                  <td>
                    {!tool.detected && tool.installHint ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <code className="mono" style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                          {tool.installHint}
                        </code>
                        <button
                          className="btn btn-ghost btn-xs"
                          onClick={() => void copyCommand(tool.adapter, tool.installHint!)}
                        >
                          {copiedId === tool.adapter ? (
                            <>
                              <Check size={11} /> {t('copied')}
                            </>
                          ) : (
                            <>
                              <Copy size={11} /> {t('copyCmd')}
                            </>
                          )}
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                          {tool.resolvedEntry || tool.executablePath || '—'}
                        </span>
                        {tool.detected && !config.profiles.some((p) => p.adapter === tool.adapter) && (
                          <button
                            className="btn btn-xs"
                            onClick={() => handleQuickAddRuntime(tool)}
                          >
                            <Plus size={11} /> {t('addRuntimeBtn')}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Add Agent Form */}
        {adding && (
          <form className="sheet" onSubmit={(e) => void handleAddProfile(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontWeight: 600 }}>{t('addAgentTitle')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 8 }}>
              <input
                className="input"
                placeholder={t('namePlaceholder')}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <select
                className="input"
                value={newAdapter}
                onChange={(e) => {
                  const next = e.target.value as AdapterKind;
                  setNewAdapter(next);
                  setNewModel('default');
                  setNewCustomModel(false);
                }}
              >
                <option value="codex">Codex CLI</option>
                <option value="claude">Claude Code CLI</option>
                <option value="antigravity">Antigravity CLI (agy)</option>
                <option value="gemini">Gemini CLI</option>
                <option value="opencode">OpenCode CLI</option>
                <option value="pi">Pi CLI (pi-coding-agent)</option>
                <option value="openai-http">OpenAI / Magpie / Ollama HTTP</option>
              </select>
              {newCustomModel ? (
                <div style={{ display: 'flex', gap: 4 }}>
                  <input
                    className="input mono"
                    style={{ flex: 1 }}
                    placeholder={t('modelPlaceholder')}
                    value={newModel}
                    autoFocus
                    onChange={(e) => setNewModel(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      setNewCustomModel(false);
                      setNewModel('default');
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              ) : (
                <select
                  className="input mono"
                  value={newModel}
                  onChange={(e) => {
                    if (e.target.value === CUSTOM_MODEL_VALUE) {
                      setNewCustomModel(true);
                      setNewModel('');
                    } else {
                      setNewModel(e.target.value);
                    }
                  }}
                >
                  {optionsForAdapter(newAdapter, newModel).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label && m.label !== m.id ? `${m.id} — ${m.label}` : m.id}
                    </option>
                  ))}
                  <option value={CUSTOM_MODEL_VALUE}>{t('customModelOption')}</option>
                </select>
              )}
              {newAdapter === 'openai-http' && (
                <input
                  className="input"
                  placeholder={t('endpointPlaceholder')}
                  value={newEndpoint}
                  onChange={(e) => setNewEndpoint(e.target.value)}
                />
              )}
              <select
                className="input"
                value={newEffort}
                onChange={(e) => setNewEffort(e.target.value as ReasoningEffort)}
                aria-label={t('effortLabel')}
              >
                {ALL_EFFORTS.map((level) => (
                  <option key={level} value={level}>
                    {t('effortLabel')}: {effortLabel(level)}
                  </option>
                ))}
              </select>
              <select
                className="input"
                value={newCostTier}
                onChange={(e) => setNewCostTier(e.target.value as CostTier)}
              >
                <option value="subscription">subscription</option>
                <option value="free-local">free-local</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>{t('rolesLabel')}:</span>
              {ALL_ROLES.map((r) => {
                const on = newRoles.includes(r);
                return (
                  <button
                    key={r}
                    type="button"
                    className={`badge ${on ? r : ''}`}
                    style={{ cursor: 'pointer', opacity: on ? 1 : 0.4 }}
                    onClick={() =>
                      setNewRoles((prev) => {
                        if (prev.includes(r)) {
                          return prev.length > 1 ? prev.filter((x) => x !== r) : prev;
                        }
                        return [...prev, r];
                      })
                    }
                  >
                    {r}
                  </button>
                );
              })}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="submit" className="btn btn-cta btn-xs">
                {t('saveAgent')}
              </button>
              <button type="button" className="btn btn-xs" onClick={() => setAdding(false)}>
                {t('cancel')}
              </button>
            </div>
          </form>
        )}

        {/* Agent Cards */}
        <div className="sheet-grid">
          {config.profiles.map((profile) => {
            const isDefaultBoss = config.defaultCommanderId === profile.id;
            const isDefaultVerifier = config.defaultVerifierId === profile.id;
            return (
              <div
                key={profile.id}
                className="sheet"
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{profile.name}</div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                      {profile.adapter} · {profile.model}
                      {profile.reasoningEffort && profile.reasoningEffort !== 'default'
                        ? ` · ${profile.reasoningEffort}`
                        : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="badge mono">{profile.costTier}</span>
                    {config.profiles.length > 1 && (
                      <button
                        className="icon-btn"
                        style={{ width: 22, height: 22 }}
                        title={t('removeAgent')}
                        onClick={() => handleRemoveProfile(profile.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Model & Reasoning Effort */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 126px', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4, display: 'flex', justifyContent: 'space-between' }}>
                      <span>{t('modelLabel')}</span>
                      {loadingModels && <span style={{ fontSize: 10 }}>{t('loadingModels')}</span>}
                    </div>
                    {customModelMode[profile.id] ? (
                      <div style={{ display: 'flex', gap: 4 }}>
                        <input
                          className="input mono"
                          style={{ height: 28, fontSize: 12, padding: '0 8px', flex: 1, minWidth: 0 }}
                          value={modelDrafts[profile.id] ?? ''}
                          placeholder="default"
                          autoFocus
                          onChange={(e) =>
                            setModelDrafts((prev) => ({ ...prev, [profile.id]: e.target.value }))
                          }
                          onBlur={() => commitModel(profile)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              (e.currentTarget as HTMLInputElement).blur();
                            }
                            if (e.key === 'Escape') {
                              setCustomModelMode((prev) => ({ ...prev, [profile.id]: false }));
                              setModelDrafts((prev) => {
                                const next = { ...prev };
                                delete next[profile.id];
                                return next;
                              });
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ height: 28, padding: '0 6px' }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setCustomModelMode((prev) => ({ ...prev, [profile.id]: false }));
                            setModelDrafts((prev) => {
                              const next = { ...prev };
                              delete next[profile.id];
                              return next;
                            });
                          }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ) : (
                      <select
                        className="input mono"
                        style={{ height: 28, fontSize: 12, padding: '0 6px', width: '100%' }}
                        value={profile.model}
                        onChange={(e) => selectModel(profile, e.target.value)}
                      >
                        {optionsForAdapter(profile.adapter, profile.model).map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label && m.label !== m.id ? `${m.id} (${m.label})` : m.id}
                          </option>
                        ))}
                        <option value={CUSTOM_MODEL_VALUE}>{t('customModelOption')}</option>
                      </select>
                    )}
                  </div>
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>
                      {t('effortLabel')}
                    </div>
                    <select
                      className="input"
                      style={{ height: 28, fontSize: 12, padding: '0 6px', width: '100%' }}
                      value={profile.reasoningEffort ?? 'default'}
                      disabled={profile.adapter === 'gemini'}
                      title={profile.adapter === 'gemini' ? t('effortUnsupported') : undefined}
                      onChange={(e) =>
                        changeEffort(profile, e.target.value as ReasoningEffort)
                      }
                    >
                      {ALL_EFFORTS.map((level) => (
                        <option key={level} value={level}>
                          {effortLabel(level)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Roles */}
                <div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 5 }}>
                    {t('rolesLabel')}
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                    {ALL_ROLES.map((r) => {
                      const on = profile.roles.includes(r);
                      return (
                        <button
                          key={r}
                          className={`badge ${on ? r : ''}`}
                          style={{ cursor: 'pointer', opacity: on ? 1 : 0.4 }}
                          onClick={() => toggleRole(profile, r)}
                        >
                          {r}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Default bindings — always accessible; auto-enables role if needed */}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    className={`btn btn-xs ${isDefaultBoss ? 'btn-cta' : ''}`}
                    onClick={() => setDefaultBinding(profile, 'commander')}
                  >
                    <Sparkles size={11} />{' '}
                    {isDefaultBoss ? t('defaultBoss') : t('setDefaultBoss')}
                  </button>
                  <button
                    className={`btn btn-xs ${isDefaultVerifier ? 'btn-emerald' : ''}`}
                    onClick={() => setDefaultBinding(profile, 'verifier')}
                  >
                    <ShieldCheck size={11} />{' '}
                    {isDefaultVerifier ? t('defaultVerifier') : t('setDefaultVerifier')}
                  </button>
                </div>

                {/* Specialties */}
                <div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 5 }}>
                    {t('specialtiesLabel')}
                  </div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {ALL_SPECIALTIES.map((tag) => {
                      const on = profile.specialties.includes(tag);
                      return (
                        <button
                          key={tag}
                          className={`badge ${on ? 'info' : ''}`}
                          style={{ cursor: 'pointer', opacity: on ? 1 : 0.35, fontSize: 11 }}
                          onClick={() => toggleSpecialty(profile, tag)}
                        >
                          #{tag}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Verify list */}
                <div
                  style={{
                    borderTop: '1px solid var(--border)',
                    paddingTop: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  {profile.roles.map((role) => {
                    const report = profile.lastVerify?.[role];
                    const key = `${profile.id}:${role}`;
                    const running = verifyingKey === key;
                    const isDryRunOnly =
                      report?.grade === 'degraded' &&
                      report.checks.length > 0 &&
                      report.checks.every((c) => c.status === 'pass' || c.id === 'live');
                    const failDetail =
                      report?.grade === 'fail'
                        ? report.checks.find((c) => c.status === 'fail')?.message
                        : undefined;
                    const badgeClass = !report
                      ? ''
                      : isDryRunOnly
                        ? 'info'
                        : report.grade;
                    const statusLabel = !report
                      ? t('verifyUnverified')
                      : report.grade === 'pass'
                        ? t('verifyPass')
                        : isDryRunOnly
                          ? t('verifyDryRun')
                          : report.grade === 'fail'
                            ? t('verifyFail')
                            : t('verifyDegraded');
                    const tooltip = report
                      ? report.checks.map((c) => `${c.id}: ${c.status} — ${c.message}`).join('\n')
                      : undefined;
                    return (
                      <div key={role} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div
                          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}
                        >
                          <span className={`badge ${badgeClass}`} title={tooltip}>
                            {report?.grade === 'pass' || isDryRunOnly ? (
                              <CheckCircle2 size={11} />
                            ) : report?.grade === 'fail' ? (
                              <ShieldAlert size={11} />
                            ) : null}
                            {role} · {statusLabel}
                          </span>
                          <button
                            className="btn btn-xs"
                            disabled={running}
                            onClick={() => void onVerifyAgent(profile.id, role, liveVerify)}
                          >
                            {running ? t('verifyingBtn') : `${t('verifyBtn')} ${role}`}
                          </button>
                        </div>
                        {isDryRunOnly && (
                          <div style={{ fontSize: 11, color: 'var(--ink-muted)', paddingLeft: 2 }}>
                            {t('verifyDryRunHint')}
                          </div>
                        )}
                        {failDetail && (
                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--rose)',
                              paddingLeft: 2,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={failDetail}
                          >
                            {failDetail}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
