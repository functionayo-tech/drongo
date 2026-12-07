import { cliAdapter, effortArgs, meter, modelArgs, object, prompt, str } from './cli.js';
export const codex = cliAdapter('codex', 'codex', i => ({
  args: ['exec', ...(i.sessionRef ? ['resume', i.sessionRef] : []), '--json', ...modelArgs(i), ...effortArgs(i, 'codex'), ...(i.outputSchema ? ['--output-schema', i.outputSchema] : []), '-'],
  stdin: prompt(i)
}), d => {
  if (d.type === 'thread.started') return [{
    kind: 'session.started',
    sessionRef: str(d.thread_id)
  }];
  if (d.type === 'turn.failed' || d.type === 'error') return [{
    kind: 'error',
    text: str(object(d.error).message ?? d.message)
  }];
  if (d.type === 'turn.completed') return [{
    kind: 'usage.recorded',
    terminal: true,
    usage: meter(d.usage, d.model)
  }];
  if (str(d.type)?.startsWith('item.')) {
    const item = object(d.item),
      done = d.type === 'item.completed';
    if (item.type === 'agent_message') return [{
      kind: done ? 'message.final' : 'message.delta',
      text: str(item.text)
    }];
    if (item.type === 'reasoning') {
      const thought = str(item.text) ?? str(item.summary);
      return thought ? [{ kind: 'thinking.delta', text: thought }] : [];
    }
    return [{
      kind: done ? 'tool.finished' : 'tool.started',
      detail: item
    }];
  }
  return [];
});
