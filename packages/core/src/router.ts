import type { AgentProfile, DrongoConfig, QuotaWindow, RoleKind, SpecialtyTag, TaskComplexity, TokenProfile } from '@drongo/protocol';
export const profilePool = (profile: AgentProfile) => profile.poolId || 'sub-' + profile.adapter;
export const differentModel = (a: AgentProfile, b: AgentProfile) => a.id !== b.id && (a.adapter !== b.adapter || a.model !== b.model);
export function route(config: DrongoConfig, role: RoleKind, specialty?: SpecialtyTag, worker?: AgentProfile,
  opts?: { quotas?: QuotaWindow[]; complexity?: TaskComplexity; tokenProfile?: TokenProfile;
    excludeProfileIds?: Iterable<string>; cooledPools?: ReadonlySet<string>; preferDifferentFrom?: AgentProfile; forceCrossModel?: boolean }) {
  const preferred = role === 'commander' ? config.defaultCommanderId : role === 'verifier' ? config.defaultVerifierId : undefined;
  const excluded = new Set(opts?.excludeProfileIds);
  let eligible = config.profiles.filter(p =>
    p.enabled && !excluded.has(p.id) && p.roles.includes(role) && p.lastVerify?.[role]?.grade !== 'fail'
  );
  if (role === 'verifier' && worker && (config.features.crossModelReview || opts?.forceCrossModel)) {
    const distinct = eligible.filter(p => differentModel(p, worker));
    if (distinct.length || config.features.crossModelReview) eligible = distinct;
  }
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
    const pool = profilePool(profile);
    const remaining = Math.min(...(opts?.quotas ?? []).filter(w => w.poolId === pool && !w.stale &&
      (!w.resetsAt || Date.parse(w.resetsAt) > Date.now())).map(w => w.remainingPct ?? Infinity));
    const ultra = opts?.tokenProfile === 'ultra';
    const quota = remaining <= 5 ? -18 : remaining < 20 ? -6 : ultra && Number.isFinite(remaining) && remaining >= 70 ? 4 : 0;
    const cooling = opts?.cooledPools?.has(pool) ? -25 : 0;
    const other = opts?.preferDifferentFrom;
    const spread = ultra && remaining >= 20 && other && pool !== profilePool(other) && profile.adapter !== other.adapter ? 4 : 0;
    const economical = opts?.tokenProfile === 'eco' || (opts?.complexity === 'trivial' && opts.tokenProfile !== 'max');
    const boost = economical ? { 'free-local': 4, low: 3, subscription: 2, medium: 0, high: 0 }[profile.costTier] : 0;
    return {
      profile,
      cooling,
      score: tag + cost + grade + binding + quota + boost + cooling + spread,
      reason: 'role=' + role + ' specialty=' + tag + ' cost=' + cost + ' verify=' + grade + ' default=' + binding +
        (quota ? ' quota=' + quota : '') + (boost ? ' economy=' + boost : '') +
        (cooling ? ' cooldown=' + cooling : '') + (spread ? ' spread=' + spread : '')
    };
  }).sort((a, b) => b.cooling - a.cooling || b.score - a.score || a.profile.id.localeCompare(b.profile.id));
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
