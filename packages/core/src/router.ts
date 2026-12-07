import type { AgentProfile, DrongoConfig, RoleKind, SpecialtyTag } from '@drongo/protocol';
export function route(config: DrongoConfig, role: RoleKind, specialty?: SpecialtyTag, worker?: AgentProfile) {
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
    return {
      profile,
      score: tag + cost + grade + binding,
      reason: 'role=' + role + ' specialty=' + tag + ' cost=' + cost + ' verify=' + grade + ' default=' + binding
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
