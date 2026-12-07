import { cliAdapter, effortArgs, meter, modelArgs, number, object, prompt, str } from './cli.js';
function extractMessageText(msg: Record<string, unknown>): string | undefined {
  if (!Array.isArray(msg.content)) return str(msg.text);
  const parts = msg.content.map(object).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string);
  return parts.length ? parts.join('') : undefined;
}
function extractPiUsage(raw: unknown, model?: unknown) {
  const u = object(raw);
  const cost = object(u.cost);
  const totalCost = number(cost.total) ?? number(u.cost);
  return meter({
    input_tokens: u.input ?? u.inputTokens ?? u.input_tokens,
    output_tokens: u.output ?? u.outputTokens ?? u.output_tokens,
    cache_read_tokens: u.cacheRead ?? u.cache_read_tokens,
    cache_write_tokens: u.cacheWrite ?? u.cache_creation_input_tokens,
    cost: totalCost
  }, model);
}
export const pi = cliAdapter('pi', 'pi', i => ({
  args: ['--mode', 'json', '-p', ...(i.sessionRef ? ['--session', i.sessionRef] : ['--no-session']), ...modelArgs(i), ...effortArgs(i, 'pi'), prompt(i)]
}), d => {
  switch (d.type) {
    case 'session':
    case 'session_start': {
      const id = str(d.sessionId) ?? str(d.session_id) ?? str(d.id);
      return id ? [{
        kind: 'session.started',
        sessionRef: id
      }] : [];
    }
    case 'message_update': {
      const ev = object(d.assistantMessageEvent);
      if (ev.type === 'text_delta' && typeof ev.delta === 'string') return [{
        kind: 'message.delta',
        text: ev.delta
      }];
      if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') return [{
        kind: 'thinking.delta',
        text: ev.delta
      }];
      if (ev.type === 'toolcall_start') return [{
        kind: 'tool.started',
        detail: ev
      }];
      return [];
    }
    case 'tool_execution_start':
      return [{
        kind: 'tool.started',
        detail: d
      }];
    case 'tool_execution_end':
      return [{
        kind: 'tool.finished',
        detail: d
      }];
    case 'message_end': {
      const msg = object(d.message);
      if (msg.role !== 'assistant') return [];
      const usage = extractPiUsage(msg.usage ?? d.usage, msg.model);
      if (msg.stopReason === 'error') return [{
        kind: 'error',
        terminal: true,
        text: str(msg.errorMessage) ?? extractMessageText(msg) ?? 'Pi reported an error',
        usage
      }];
      const text = extractMessageText(msg);
      return text || usage ? [{
        kind: 'message.final',
        text,
        usage
      }] : [];
    }
    case 'agent_end': {
      if (d.error) return [{
        kind: 'error',
        terminal: true,
        text: typeof d.error === 'string' ? d.error : str(object(d.error).message) ?? 'Pi agent failed'
      }];
      const msgs = Array.isArray(d.messages) ? d.messages.map(object).filter(m => m.role === 'assistant') : [];
      const last = msgs.at(-1);
      return [{
        kind: 'message.final',
        terminal: true,
        text: last ? extractMessageText(last) : undefined,
        usage: last ? extractPiUsage(last.usage, last.model) : undefined
      }];
    }
    case 'error':
      return [{
        kind: 'error',
        terminal: true,
        text: str(d.message) ?? str(object(d.error).message) ?? 'Pi reported an error'
      }];
    default:
      return [];
  }
});
