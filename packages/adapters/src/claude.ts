import { cliAdapter, effortArgs, meter, modelArgs, number, object, prompt, str } from './cli.js';
import type { AdapterEvent } from './types.js';
export const claudePromptArgLimit = 16000;
export const claude = cliAdapter('claude', 'claude', i => {
  const rules = i.instructions ?? '';
  const oversized = rules.length > claudePromptArgLimit;
  return {
    args: ['-p', '--output-format', 'stream-json', '--verbose', ...modelArgs(i), ...effortArgs(i, 'claude'), ...(rules && !oversized ? ['--append-system-prompt', rules] : []), ...(i.sessionRef ? ['--resume', i.sessionRef] : [])],
    stdin: oversized ? prompt(i) : i.prompt
  };
}, d => {
  if (d.type === 'system' && d.subtype === 'init') return [{
    kind: 'session.started',
    sessionRef: str(d.session_id)
  }];
  if (d.type === 'result') {
    const usage = meter(d.usage, d.model);
    if (usage) usage.costUsd = number(d.total_cost_usd);
    const errList = Array.isArray(d.errors) ? d.errors.map(String).filter(Boolean).join('; ') : undefined;
    return [{
      kind: d.is_error || d.subtype && d.subtype !== 'success' ? 'error' : 'message.final',
      terminal: true,
      text: str(d.result) || errList,
      usage
    }];
  }
  const msg = object(d.message);
  if (Array.isArray(msg.content)) {
    if (d.type === 'user') {
      return msg.content.map(object).flatMap<AdapterEvent>(b =>
        b.type === 'tool_result' ? [{ kind: 'tool.finished', detail: b }] : []
      );
    }
    if (d.type === 'assistant') {
      return msg.content.map(object).flatMap<AdapterEvent>(b => {
        if (b.type === 'tool_use') return [{ kind: 'tool.started', detail: b }];
        if (b.type === 'tool_result') return [{ kind: 'tool.finished', detail: b }];
        if (b.type === 'thinking') {
          const thought = str(b.thinking) ?? str(b.text);
          return thought ? [{ kind: 'thinking.delta', text: thought }] : [];
        }
        if (b.type === 'text' && typeof b.text === 'string') return [{ kind: 'message.delta', text: b.text, detail: b }];
        return [];
      });
    }
  }
  if (d.type === 'stream_event') {
    const delta = object(object(d.event).delta);
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      return [{ kind: 'thinking.delta', text: delta.thinking }];
    }
    return [{
      kind: 'message.delta',
      text: str(delta.text)
    }];
  }
  return [];
});
