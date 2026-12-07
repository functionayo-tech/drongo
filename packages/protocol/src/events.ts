export type EventSource = 'host_observed' | 'agent_reported';

export type AgentEventKind =
  | 'state.changed'
  | 'step.started'
  | 'step.finished'
  | 'session.started'
  | 'thinking.delta'
  | 'message.delta'
  | 'message.final'
  | 'tool.started'
  | 'tool.finished'
  | 'gate.finished'
  | 'verdict.recorded'
  | 'decision.requested'
  | 'decision.resolved'
  | 'usage.recorded'
  | 'quota.updated'
  | 'delivery.ready'
  | 'error';

export interface AgentEvent {
  v: 1;
  seq: number;
  runId: string;
  stepId?: string;
  attemptId?: string;
  epoch?: number;
  source: EventSource;
  kind: AgentEventKind;
  observedAt: string;
  payload: Record<string, unknown>;
}
