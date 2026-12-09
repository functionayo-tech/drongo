import type { TokenProfile } from './workflow.js';

export type RoleKind = 'commander' | 'worker' | 'verifier';

export type AdapterKind =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'gemini'
  | 'opencode'
  | 'pi'
  | 'openai-http';

export type SpecialtyTag =
  | 'backend'
  | 'frontend'
  | 'docs'
  | 'tests'
  | 'trivial'
  | 'security'
  | 'architecture';

export type CostTier = 'subscription' | 'free-local' | 'low' | 'medium' | 'high';

export type ReasoningEffort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelOption {
  id: string;
  label?: string;
  source?: string;
}

export type DiscoveredModels = Record<AdapterKind, ModelOption[]>;

export type VerifyGrade = 'pass' | 'degraded' | 'fail' | 'unverified';

export interface VerifyCheckItem {
  id: string;
  name: string;
  required: boolean;
  status: 'pass' | 'degraded' | 'fail';
  message: string;
  latencyMs?: number;
}

export interface VerifyReport {
  profileId: string;
  role: RoleKind;
  grade: VerifyGrade;
  checks: VerifyCheckItem[];
  verifiedAt: string;
  expiresAt?: string;
  summary: string;
}

export interface AgentProfile {
  id: string;
  name: string;
  adapter: AdapterKind;
  model: string;
  reasoningEffort?: ReasoningEffort;
  endpoint?: string;
  command?: string;
  credentialRef?: string;
  roles: RoleKind[];
  specialties: SpecialtyTag[];
  costTier: CostTier;
  enabled: boolean;
  maxConcurrency?: number;
  poolId?: string;
  notes?: string;
  lastVerify?: Partial<Record<RoleKind, VerifyReport>>;
}

export interface DiscoveredTool {
  adapter: AdapterKind;
  label: string;
  detected: boolean;
  executablePath?: string;
  resolvedEntry?: string;
  version?: string;
  authHint: 'authenticated' | 'unauthenticated' | 'unknown';
  notes?: string;
  installHint?: string;
}

export interface DoctorReport {
  checkedAt: string;
  platform: string;
  nodeVersion: string;
  gitVersion?: string;
  sqliteReady: boolean;
  tools: DiscoveredTool[];
  warnings: string[];
}

export interface DrongoFeatureFlags {
  tokenProfile?: TokenProfile;
  fastFailOnGate?: boolean;
  quotaCockpit: boolean;
  autoApprovePlan: boolean;
  crossModelReview: boolean;
  magpieBridge: boolean;
}

export interface DrongoConfig {
  version: 1;
  projectName: string;
  defaultCommanderId?: string;
  defaultVerifierId?: string;
  features: DrongoFeatureFlags;
  profiles: AgentProfile[];
}
