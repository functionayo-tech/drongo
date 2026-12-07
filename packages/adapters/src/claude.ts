import { cliAdapter, meter, modelArgs, number, object, str } from './cli.js';
import type { AdapterEvent } from './types.js';
export const claude = cliAdapter('claude', 'claude', i => ({
  args: ['-p', '--output-format', 'stream-json', '--verbose', ...modelArgs(i), ...(i.instructionFile ? ['--append-system-prompt-file', i.instructionFile] : []), ...(i.sessionRef ? ['--resume', i.sessionRef] : [])],
  stdin: i.prompt
}), d => {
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
  if (Array.isArray(msg.content)) return msg.content.map(object).flatMap<AdapterEvent>(b => {
    if (b.type === 'tool_use') return [{ kind: 'tool.started', detail: b }];
    if (b.type === 'tool_result') return [{ kind: 'tool.finished', detail: b }];
    if (b.type === 'text' && typeof b.text === 'string') return [{ kind: 'message.delta', text: b.text, detail: b }];
    return [];
  });
  if (d.type === 'stream_event') return [{
    kind: 'message.delta',
    text: str(object(object(d.event).delta).text)
  }];
  return [];
});
