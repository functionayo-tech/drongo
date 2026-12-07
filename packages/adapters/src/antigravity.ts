import { resolve } from 'node:path';
import { cliAdapter, effortArgs, meter, modelArgs, object, prompt, str } from './cli.js';
export const antigravity = cliAdapter('antigravity', 'agy', i => ({
  args: ['--add-dir', resolve(i.cwd), '--output-format', 'stream-json', ...modelArgs(i), ...effortArgs(i, 'antigravity'), '-p', prompt(i)]
}), d => {
  const type = d.type ?? d.event;
  if (type === 'init') return [{
    kind: 'session.started',
    sessionRef: str(d.conversation_id ?? d.session_id ?? d.sessionId)
  }];
  if (type === 'step_update') {
    const step = object(d.step_update ?? d.step);
    if (step.step_type === 'tool') return [{
      kind: step.state === 'DONE' ? 'tool.finished' : 'tool.started',
      detail: step
    }];
    if (step.step_type === 'thinking' || typeof step.thinking === 'string') {
      const thought = str(step.thinking) ?? str(step.text_delta) ?? str(step.text);
      return thought ? [{ kind: 'thinking.delta', text: thought, detail: step }] : [];
    }
    return [{
      kind: 'message.delta',
      text: str(step.text_delta ?? step.text ?? d.text ?? d.content),
      detail: step
    }];
  }
  if (type === 'result') {
    const result = object(d.result);
    const failed = d.is_error || String(result.status ?? d.status).toLowerCase() === 'error';
    return [{
      kind: failed ? 'error' : 'message.final',
      terminal: true,
      sessionRef: str(result.conversation_id),
      text: str(result.error || result.response || d.text || d.content || d.result),
      usage: meter(result.usage ?? d.usage ?? d.stats, result.model ?? d.model)
    }];
  }
  if (type === 'error') return [{
    kind: 'error',
    text: str(d.message)
  }];
  return [];
});
