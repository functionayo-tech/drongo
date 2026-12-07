import React, { useState } from 'react';
import type {
  AdapterKind,
  AgentProfile,
  CostTier,
  DoctorReport,
  DrongoConfig,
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
} from 'lucide-react';
import type { MessageKey } from '../i18n';

interface TeamRosterViewProps {
  config: DrongoConfig;
  doctor: DoctorReport;
  verifyingKey: string | null;
  onRefreshDoctor: () => Promise<void>;
  onSaveConfig: (next: DrongoConfig) => Promise<void>;
  onVerifyAgent: (profileId: string, role: RoleKind, live: boolean) => Promise<void>;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const ALL_ROLES: RoleKind[] = ['commander', 'worker', 'verifier'];
const ALL_SPECIALTIES: SpecialtyTag[] = [
  'backend',
  'frontend',
  'docs',
  'tests',
  'trivial',
  'security',
  'architecture',
];

export const TeamRosterView: React.FC<TeamRosterViewProps> = ({
  config,
  doctor,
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
  const [newModel, setNewModel] = useState('deepseek-chat');
  const [newEndpoint, setNewEndpoint] = useState('http://127.0.0.1:8787/v1');
  const [newCostTier, setNewCostTier] = useState<CostTier>('low');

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
    if (!newName.trim() || !newModel.trim()) return;
    const id = `agent-${Date.now().toString(36)}`;
    const profile: AgentProfile = {
      id,
      name: newName.trim(),
      adapter: newAdapter,
      model: newModel.trim(),
      endpoint: newAdapter === 'openai-http' ? newEndpoint.trim() : undefined,
      roles: ['worker'],
      specialties:
        newCostTier === 'low' || newCostTier === 'free-local'
          ? ['docs', 'trivial']
          : ['backend'],
      costTier: newCostTier,
      enabled: true,
    };
    await onSaveConfig({ ...config, profiles: [...config.profiles, profile] });
    setNewName('');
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
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                        {tool.resolvedEntry || tool.executablePath || '—'}
                      </span>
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
                onChange={(e) => setNewAdapter(e.target.value as AdapterKind)}
              >
                <option value="codex">Codex CLI</option>
                <option value="claude">Claude Code CLI</option>
                <option value="antigravity">Antigravity CLI (agy)</option>
                <option value="gemini">Gemini CLI</option>
                <option value="opencode">OpenCode CLI</option>
                <option value="pi">Pi CLI (pi-coding-agent)</option>
                <option value="openai-http">OpenAI / Magpie / Ollama HTTP</option>
              </select>
              <input
                className="input"
                placeholder={t('modelPlaceholder')}
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
              />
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
                    </div>
                  </div>
                  <span className="badge mono">{profile.costTier}</span>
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

                {/* Default bindings */}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {profile.roles.includes('commander') && (
                    <button
                      className={`btn btn-xs ${isDefaultBoss ? 'btn-cta' : ''}`}
                      onClick={() =>
                        void onSaveConfig({ ...config, defaultCommanderId: profile.id })
                      }
                    >
                      <Sparkles size={11} />{' '}
                      {isDefaultBoss ? t('defaultBoss') : t('setDefaultBoss')}
                    </button>
                  )}
                  {profile.roles.includes('verifier') && (
                    <button
                      className={`btn btn-xs ${isDefaultVerifier ? 'btn-emerald' : ''}`}
                      onClick={() =>
                        void onSaveConfig({ ...config, defaultVerifierId: profile.id })
                      }
                    >
                      <ShieldCheck size={11} />{' '}
                      {isDefaultVerifier ? t('defaultVerifier') : t('setDefaultVerifier')}
                    </button>
                  )}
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
