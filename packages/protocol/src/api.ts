import type {
  DoctorReport,
  DrongoConfig,
  RoleKind,
  VerifyReport,
} from './agents.js';
import type { AgentEvent } from './events.js';
import type {
  CompiledInstructionsManifest,
  InstructionScope,
  InstructionTreeNode,
} from './instructions.js';
import type { QuotaWindow, UsageRecord, UsageSummary } from './telemetry.js';
import type {
  Attempt,
  BossChatMessage,
  ClarificationAnswer,
  DeliverySummary,
  PendingClarification,
  Run,
  RunMode,
  TokenProfile,
  Step,
  Verdict,
} from './workflow.js';

export interface RunExecutionRecords {
  steps: Step[];
  attempts: Attempt[];
  verdicts: Verdict[];
}

/** Execution records are scoped to the current round. Events and usage span the whole run. */
export interface RunDetailSnapshot extends RunExecutionRecords {
  run: Run;
  messages: BossChatMessage[];
  history: RunExecutionRecords; // Execution records from earlier rounds.
  events: AgentEvent[];
  usageRecords: UsageRecord[];
  delivery?: DeliverySummary;
  pendingClarification?: PendingClarification;
}

export interface ProjectSummary {
  id: string;
  name: string;
  rootPath: string;
  active: boolean;
  taskCount: number | null;
  activeRunCount: number | null;
}

export interface RegisterProjectRequest {
  rootPath: string;
  name?: string;
}

export interface RenameProjectRequest {
  name: string;
}

export interface ArchiveRunRequest {
  archived: boolean;
}

export interface UiPreferences {
  theme?: 'dark' | 'light';
  locale?: 'en' | 'zh';
  usagePlacement?: 'hidden' | 'header' | 'sidebar' | 'inspector';
  showContextStrip?: boolean;
}

export interface BootstrapResponse {
  projectId: string;
  projectRoot: string;
  projects: ProjectSummary[];
  config: DrongoConfig;
  doctor: DoctorReport;
  runs: Run[];
  activeRun?: RunDetailSnapshot;
  chatMessages: BossChatMessage[];
  usageSummary: UsageSummary;
  quotas: QuotaWindow[];
  instructionsTree: InstructionTreeNode[];
  preferences?: UiPreferences;
  csrfToken: string;
}

export interface CreateRunRequest {
  mode?: RunMode;
  tokenProfile?: TokenProfile;
  contextFiles?: string[];
  intent: string;
  autoApprove?: boolean;
  dryRun?: boolean;
}

export interface EditPromptRequest {
  prompt: string;
  autoApprove?: boolean;
}

export interface ClarifyRunRequest {
  clarificationId: string;
  answers: ClarificationAnswer[];
  skip?: boolean;
  autoApprove?: boolean;
}

export interface ContinueRunRequest {
  mode?: RunMode;
  tokenProfile?: TokenProfile;
  contextFiles?: string[];
  message: string;
  autoApprove?: boolean;
}

export interface VerifyAgentRequest {
  role: RoleKind;
  live?: boolean;
}

export interface SaveInstructionRequest {
  scope: InstructionScope;
  key?: string;
  content: string;
}

export interface DeliverRunRequest {
  action: 'merge' | 'keep-branch' | 'rework';
  feedback?: string;
}

export interface ResolveDecisionRequest {
  decisionId: string;
  optionId: string;
}

export interface VerifyAgentResponse {
  report: VerifyReport;
  config: DrongoConfig;
}

export interface InstructionFileResponse {
  node: InstructionTreeNode;
  content: string;
}

export interface PreviewInstructionsResponse {
  manifest: CompiledInstructionsManifest;
}
