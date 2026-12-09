import React, { useState } from 'react';
import type { QuotaWindow, UsageSummary } from '@drongo/protocol';
import { RefreshCw } from 'lucide-react';
import { fmtTokens, type MessageKey } from '../i18n';

interface UsageQuotaViewProps {
  usage: UsageSummary;
  quotas: QuotaWindow[];
  onRefreshQuotas?: () => Promise<void>;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

export const UsageQuotaView: React.FC<UsageQuotaViewProps> = ({
  usage,
  quotas,
  onRefreshQuotas,
  t,
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const remainingByPool = new Map<string, number>();
  const now = Date.now();
  for (const q of quotas) {
    if (q.remainingPct === undefined || q.stale || (q.resetsAt && Date.parse(q.resetsAt) <= now)) continue;
    // The tightest live window limits a pool, even when another window has capacity.
    remainingByPool.set(q.poolId, Math.min(q.remainingPct, remainingByPool.get(q.poolId) ?? q.remainingPct));
  }
  const remaining = [...remainingByPool.values()];
  const relays = usage.totalQuotaFailovers ?? 0;

  const totalTokens = usage.totalInputTokens + usage.totalOutputTokens;
  const cacheRate =
    usage.totalInputTokens > 0
      ? Math.round((usage.totalCacheReadTokens / usage.totalInputTokens) * 100)
      : 0;

  const formatReset = (iso?: string) => {
    if (!iso) return t('resetUnknown');
    const diffMs = new Date(iso).getTime() - Date.now();
    if (Number.isNaN(diffMs)) return iso;
    if (diffMs <= 0) return t('resetSoon');
    const mins = Math.round(diffMs / 60000);
    if (mins < 60) return t('resetInMin', { m: mins });
    return t('resetInHr', { h: Math.floor(mins / 60), m: mins % 60 });
  };

  const confidenceBadge = (c: QuotaWindow['confidence']) => {
    if (c === 'exact') return { label: t('confExact'), cls: 'pass' };
    if (c === 'estimated') return { label: t('confEstimated'), cls: 'warning' };
    return { label: t('confUnknown'), cls: '' };
  };

  const handleRefresh = async () => {
    if (!onRefreshQuotas || refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshQuotas();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-head">
          <div>
            <h1>{t('usageTitle')}</h1>
            <p>{t('usageSubtitle')}</p>
          </div>
        </div>

        {/* KPI Strip */}
        <div className="metric-strip">
          <div className="metric-card">
            <div className="metric-label">{t('kpiTokens')}</div>
            <div className="metric-value mono">{totalTokens.toLocaleString()}</div>
            <div className="metric-sub">{t('kpiCacheHit', { pct: cacheRate })}</div>
          </div>
          <div className="metric-card">
            <div className="metric-label">{t('tokensSaved')}</div>
            <div className="metric-value mono" style={{ color: 'var(--emerald)' }}>{fmtTokens(usage.totalSavedTokens ?? 0)}</div>
            <div className="metric-sub">
              {t('skippedCalls', { count: usage.skippedLlmCalls ?? 0 })}
              {relays > 0 && ` · ${t(relays === 1 ? 'autoRelay' : 'autoRelays', { count: relays })}`}
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-label">{t('kpiApiSpend')}</div>
            <div className="metric-value mono">${usage.totalCostUsd.toFixed(4)}</div>
            <div className="metric-sub">{t('kpiSubNote')}</div>
          </div>
          <div className="metric-card">
            <div className="metric-label">{t('kpiSavings')}</div>
            <div className="metric-value mono" style={{ color: 'var(--emerald)' }}>
              ${usage.estimatedSavingsUsd.toFixed(2)}
            </div>
            <div className="metric-sub">{t('kpiSavingsNote')}</div>
          </div>
          <div className="metric-card">
            <div className="metric-label">{t('kpiRuns')}</div>
            <div className="metric-value mono">{usage.totalRuns}</div>
            <div className="metric-sub">{t('kpiRunsNote')}</div>
          </div>
        </div>

        {/* Quota Windows */}
        <div className="sheet" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <div style={{ fontWeight: 600 }}>{t('quotaSectionTitle')}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="badge info">{t('quotaTag')}</span>
              {onRefreshQuotas && (
                <button
                  className="btn btn-xs"
                  disabled={refreshing}
                  onClick={() => void handleRefresh()}
                >
                  <RefreshCw size={11} /> {t('refreshQuotas')}
                </button>
              )}
            </div>
          </div>

          {remaining.length > 0 && (
            <div className="relay-banner" role="status">
              <strong>{t('relayStatus', {
                healthy: remaining.filter(pct => pct > 5).length,
                total: remaining.length,
                avg: Math.round(remaining.reduce((sum, pct) => sum + pct, 0) / remaining.length),
              })}</strong>
              <span>{t('relayNote')}</span>
            </div>
          )}
          <div className="sheet-grid">
            {quotas.map((q) => {
              const conf = confidenceBadge(q.confidence);
              const isResetFresh = Boolean(q.stale && q.confidence === 'exact' && typeof q.remainingPct !== 'number');
              const pct = isResetFresh ? 100 : q.remainingPct;
              const hasLocalCount = typeof q.used === 'number' && typeof pct !== 'number';
              return (
                <div
                  key={q.id}
                  style={{
                    padding: 13,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-elevated)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{q.provider}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                        {q.label} · {q.source}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                      {q.stale && <span className="badge pass">{t('staleBadge')}</span>}
                      <span className={`badge ${conf.cls}`}>{conf.label}</span>
                    </div>
                  </div>

                  {typeof pct === 'number' ? (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                        <span style={{ color: 'var(--ink-secondary)' }}>
                          {isResetFresh ? t('windowResetReady') : t('remainingQuota')}
                        </span>
                        <strong className="mono">{pct}%</strong>
                      </div>
                      <div className="bar-track">
                        <div
                          className={`bar-fill ${pct < 25 ? 'low' : ''}`}
                          style={{
                            width: `${Math.max(0, Math.min(100, pct))}%`,
                            ...(isResetFresh ? { background: 'var(--emerald)' } : {}),
                          }}
                        />
                      </div>
                    </>
                  ) : hasLocalCount ? (
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 12 }}>
                      <span style={{ color: 'var(--ink-secondary)' }}>
                        {t('localActivityLabel', { kind: q.windowKind })}
                      </span>
                      <strong className="mono" style={{ fontSize: 14 }}>
                        {t('localActivityVal', { used: q.used!, unit: q.unit })}
                      </strong>
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                      {t('quotaUnknownDesc')}
                    </div>
                  )}

                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--ink-muted)' }}>
                    <span>{isResetFresh ? t('staleBadge') : formatReset(q.resetsAt)}</span>
                    <span className="mono">{q.poolId}</span>
                  </div>

                  {q.poolId.includes('antigravity') && q.confidence !== 'exact' && (
                    <div
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        color: 'var(--ink-secondary)',
                        paddingTop: 6,
                        borderTop: '1px solid var(--border)',
                      }}
                    >
                      {t('agyExactHint')}
                    </div>
                  )}
                  {q.poolId.includes('gemini') && q.confidence !== 'exact' && (
                    <div
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        color: 'var(--ink-muted)',
                        paddingTop: 6,
                        borderTop: '1px solid var(--border)',
                      }}
                    >
                      {t('geminiExactHint')}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Ledger Table */}
        <div className="sheet">
          <div style={{ fontWeight: 600, marginBottom: 10 }}>{t('ledgerTitle')}</div>
          <table>
            <thead>
              <tr>
                <th>{t('colAgent')}</th>
                <th>{t('colAdapter')}</th>
                <th>{t('colAttempts')}</th>
                <th>{t('colTokens')}</th>
                <th>{t('colApiCost')}</th>
                <th>{t('colSubEq')}</th>
              </tr>
            </thead>
            <tbody>
              {usage.byProfile.map((row) => (
                <tr key={row.profileId}>
                  <td style={{ fontWeight: 550 }}>{row.name}</td>
                  <td className="mono">{row.adapter}</td>
                  <td className="mono">{row.attempts}</td>
                  <td className="mono">{row.tokens.toLocaleString()}</td>
                  <td className="mono">${row.costUsd.toFixed(4)}</td>
                  <td className="mono" style={{ color: 'var(--ink-muted)' }}>
                    ${row.equivalentApiCostUsd.toFixed(3)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
