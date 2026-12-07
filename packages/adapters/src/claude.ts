import { cliAdapter, meter, modelArgs, number, object, str } from './cli.js';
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
    return [{
      kind: d.is_error || d.subtype && d.subtype !== 'success' ? 'error' : 'message.final',
      terminal: true,
      text: str(d.result),
      usage
    }];
  }
  const msg = object(d.message);
  if (Array.isArray(msg.content)) return msg.content.map(object).map(b => ({
    kind: b.type === 'tool_use' ? 'tool.started' : b.type === 'tool_result' ? 'tool.finished' : 'message.delta',
    text: str(b.text),
    detail: b
  }));
  if (d.type === 'stream_event') return [{
    kind: 'message.delta',
    text: str(object(object(d.event).delta).text)
  }];
  return [];
});
