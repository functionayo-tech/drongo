import type { AgentProfile, DrongoConfig, QuotaWindow, RoleKind, SpecialtyTag, TaskComplexity, TokenProfile } from '@drongo/protocol';
export function route(config: DrongoConfig, role: RoleKind, specialty?: SpecialtyTag, worker?: AgentProfile,
  opts?: { quotas?: QuotaWindow[]; complexity?: TaskComplexity; tokenProfile?: TokenProfile }) {
  const preferred = role === 'commander' ? config.defaultCommanderId : role === 'verifier' ? config.defaultVerifierId : undefined;
  const independent = role === 'verifier' && worker && config.features.crossModelReview;
  const eligible = config.profiles.filter(p =>
    p.enabled && p.roles.includes(role) && p.lastVerify?.[role]?.grade !== 'fail' &&
    !(independent && (p.id === worker.id || (p.adapter === worker.adapter && p.model === worker.model)))
  );
  const ranked = eligible.map(profile => {
    const tag = specialty && profile.specialties.includes(specialty) ? 8 : 0;
    const cost = {
      'free-local': 4,
      subscription: 3,
      low: 2,
      medium: 1,
      high: 0
    }[profile.costTier];
    const verified = profile.lastVerify?.[role]?.grade;
    const grade = verified === 'pass' ? 5 : verified === 'degraded' ? 1 : 0;
    const binding = preferred === profile.id ? 20 : 0;
    const pool = profile.poolId || 'sub-' + profile.adapter;
    const remaining = Math.min(...(opts?.quotas ?? []).filter(w => w.poolId === pool && !w.stale &&
      (!w.resetsAt || Date.parse(w.resetsAt) > Date.now())).map(w => w.remainingPct ?? Infinity));
    const quota = remaining <= 5 ? -12 : remaining < 20 ? -4 : 0;
    const economical = opts?.tokenProfile === 'eco' || (opts?.complexity === 'trivial' && opts.tokenProfile !== 'max');
    const boost = economical ? { 'free-local': 4, low: 3, subscription: 2, medium: 0, high: 0 }[profile.costTier] : 0;
    return {
      profile,
      score: tag + cost + grade + binding + quota + boost,
      reason: 'role=' + role + ' specialty=' + tag + ' cost=' + cost + ' verify=' + grade + ' default=' + binding +
        (quota ? ' quota=' + quota : '') + (boost ? ' economy=' + boost : '')
    };
  }).sort((a, b) => b.score - a.score || a.profile.id.localeCompare(b.profile.id));
  if (!ranked.length) throw new Error('No eligible ' + role + ' profile');
  const {
    profile,
    reason
  } = ranked[0];
  return {
    profile,
    reason
  };
}
