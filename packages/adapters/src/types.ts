import type { AdapterKind, AgentEventKind, AgentProfile, DiscoveredTool, RoleKind, UsageRecord, VerifyReport } from '@drongo/protocol';
export type Meter = Pick<UsageRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'confidence' | 'costUsd' | 'actualModel'>;
export interface AdapterEvent {
  kind: AgentEventKind;
  text?: string;
  sessionRef?: string;
  usage?: Meter;
  detail?: unknown;
  terminal?: boolean;
}
export interface AttemptInput {
  profile: AgentProfile;
  cwd: string;
  prompt: string;
  instructions?: string;
  instructionFile?: string;
  sessionRef?: string;
  outputSchema?: string;
  signal?: AbortSignal;
  role?: RoleKind;
  previousUsage?: Meter;
  onEvent?: (event: AdapterEvent) => void;
  timeoutMs?: number;
  maxOutputTokens?: number;
  pricing?: {
    inputPerMillion: number;
    outputPerMillion: number;
  };
}
export interface CommandSpec {
  command: string;
  args: string[];
  stdin?: string;
}
export interface AttemptResult {
  ok: boolean;
  text: string;
  sessionRef?: string;
  usage?: Meter;
  cumulativeUsage?: Meter;
}
export interface VerifyOptions {
  cwd: string;
  live?: boolean;
  signal?: AbortSignal;
}
export interface AgentAdapter {
  kind: AdapterKind;
  discover(cwd: string, profile?: AgentProfile): Promise<DiscoveredTool>;
  buildCommand(input: AttemptInput): CommandSpec;
  parseEventLine(line: string): AdapterEvent[];
  runAttempt(input: AttemptInput): Promise<AttemptResult>;
  verify(profile: AgentProfile, role: RoleKind, options: VerifyOptions): Promise<VerifyReport>;
}
