import type { AdapterKind, RoleKind, SpecialtyTag } from './agents.js';

export type TicketStatus =
  | 'open'
  | 'active'
  | 'waiting'
  | 'delivered'
  | 'failed'
  | 'cancelled';

export type RunState =
  | 'queued'
  | 'planning'
  | 'awaiting_approval'
  | 'executing'
  | 'verifying'
  | 'integrating'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export function isActiveRun(state: RunState) {
  return !['succeeded', 'failed', 'cancelled'].includes(state);
}

export function countRuns(runs: Pick<Run, 'state'>[]) {
  return { taskCount: runs.length, activeRunCount: runs.filter(r => isActiveRun(r.state)).length };
}

export type StepKind = 'plan' | 'work' | 'gate' | 'verify' | 'integrate';

export type StepState =
  | 'blocked'
  | 'ready'
  | 'running'
  | 'retry_wait'
  | 'held'
  | 'succeeded'
  | 'failed'
  | 'superseded'
  | 'cancelled';

export type AttemptOutcome =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'lost';

export type VerdictDecision = 'PASS' | 'REJECT';

export type RunMode = 'auto' | 'chat' | 'build';
export type TokenProfile = 'eco' | 'balanced' | 'ultra' | 'max';
export type TaskComplexity = 'trivial' | 'standard' | 'complex';

export interface TokenSavingsBreakdown {
  savedInputTokens: number;
  skippedVerifierCalls: number;
  skippedWorkerCalls: number;
  deltaResumes: number;
  distilledDiffChars: number;
  compactedHistoryChars: number;
  quotaFailovers?: number;
  repoMapBriefs?: number;
  effortEscalations?: number;
  crossModelReviews?: number;
}

export interface AcceptanceCriterion {
  id: string;
  description: string;
  required: boolean;
}

export interface Mandate {
  hash: string;
  goal: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  criteria: AcceptanceCriterion[];
  gateIds: string[];
  maxReworkRounds: number;
  maxBudgetUsd?: number;
}

export interface Ticket {
  id: string;
  intent: string;
  desiredTarget: string;
  activeRunId?: string;
  status: TicketStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Run {
  mode?: RunMode;
  tokenProfile?: TokenProfile;
  contextFiles?: string[];
  tokenSavings?: TokenSavingsBreakdown;
  id: string;
  ticketId: string;
  title: string;
  intent: string;
  baseSha: string;
  mandate: Mandate;
  state: RunState;
  error?: string;
  pendingCancellation?: 'cancel' | 'edit-prompt';
  archived?: boolean;
  reworkRound: number;
  leaseEpoch: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Step {
  id: string;
  runId: string;
  sessionStartEpoch?: number;
  logicalKey: string;
  title: string;
  description: string;
  revision: number;
  kind: StepKind;
  deps: string[];
  role: RoleKind;
  specialty?: SpecialtyTag;
  assignedProfileId?: string;
  assignedProfileName?: string;
  assignedAdapter?: AdapterKind;
  assignedModel?: string;
  escalatedEffort?: string;
  failoverFrom?: string;
  routingReason?: string;
  contextUsedTokens?: number;
  contextLimitTokens?: number;
  state: StepState;
  startedAt?: string;
  finishedAt?: string;
}

export interface Attempt {
  id: string;
  runId: string;
  stepId: string;
  ordinal: number;
  profileId: string;
  adapter: AdapterKind;
  model: string;
  sessionRef?: string;
  workspacePath?: string;
  leaseEpoch: number;
  contextUsedTokens?: number;
  contextLimitTokens?: number;
  outcome: AttemptOutcome;
  summary?: string;
  errorMessage?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface GateCommandResult {
  gateId: string;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  outputSnippet: string;
}

export interface VerdictFinding {
  criterionId: string;
  severity: 'blocker' | 'warning' | 'info';
  file?: string;
  line?: number;
  message: string;
  evidence?: string;
}

export interface Verdict {
  id: string;
  runId: string;
  stepId: string;
  attemptId: string;
  reviewerProfileId: string;
  candidateSha: string;
  baseSha: string;
  mandateHash: string;
  decision: VerdictDecision;
  summary: string;
  findings: VerdictFinding[];
  gateResults: GateCommandResult[];
  createdAt: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export type ClarificationOption = DecisionOption;

export interface ClarificationQuestion {
  id: string;
  header?: string;
  question: string;
  options: ClarificationOption[];
  allowCustom?: boolean;
}

export interface PendingClarification {
  id: string;
  runId: string;
  summary?: string;
  questions: ClarificationQuestion[];
  createdAt: string;
}

export interface ClarificationAnswer {
  questionId: string;
  optionId?: string;
  label?: string;
  customText?: string;
}

export interface DecisionPrompt {
  id: string;
  runId: string;
  title: string;
  question: string;
  evidenceSummary: string;
  options: DecisionOption[];
  createdAt: string;
  resolvedOptionId?: string;
}

export interface FileDiffStat {
  path: string;
  additions: number;
  deletions: number;
  status: 'added' | 'modified' | 'deleted';
}

export interface DeliverySummary {
  runId: string;
  resultBranch: string;
  baseSha: string;
  candidateSha: string;
  filesChanged: FileDiffStat[];
  gatePassed: boolean;
  verdict: Verdict;
  diffPreview: string;
  deliveredAction?: 'merged' | 'kept-branch' | 'rework-requested';
}

export interface BossChatMessage {
  id: string;
  runId?: string;
  role: 'user' | 'commander' | 'system';
  content: string;
  createdAt: string;
  decisionPrompt?: DecisionPrompt;
  deliverySummary?: DeliverySummary;
}
