import type { AdapterKind, RoleKind } from './agents.js';

export type ConfidenceLevel = 'exact' | 'estimated' | 'unknown';

export interface UsageRecord {
  id: string;
  runId: string;
  stepId?: string;
  attemptId?: string;
  profileId: string;
  profileName: string;
  role: RoleKind;
  adapter: AdapterKind;
  actualModel: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  equivalentApiCostUsd?: number;
  confidence: ConfidenceLevel;
  observedAt: string;
}

export interface QuotaWindow {
  id: string;
  provider: string;
  poolId: string;
  label: string;
  windowKind: '5h' | 'daily' | 'weekly' | 'rolling' | 'credits';
  used?: number;
  limit?: number;
  remainingPct?: number;
  unit: 'percent' | 'requests' | 'tokens' | 'usd';
  resetsAt?: string;
  observedAt: string;
  source: string;
  confidence: ConfidenceLevel;
  stale?: boolean;
  cooldownUntil?: string;
}

export interface RoleUsageBucket {
  tokens: number;
  costUsd: number;
  runs: number;
}

export interface ProfileUsageBucket {
  profileId: string;
  name: string;
  adapter: AdapterKind;
  tokens: number;
  costUsd: number;
  equivalentApiCostUsd: number;
  attempts: number;
}

export interface UsageSummary {
  totalSavedTokens?: number;
  totalQuotaFailovers?: number;
  skippedLlmCalls?: number;
  totalRuns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCostUsd: number;
  estimatedSavingsUsd: number;
  byRole: Record<RoleKind, RoleUsageBucket>;
  byProfile: ProfileUsageBucket[];
}
