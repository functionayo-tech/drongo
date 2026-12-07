import { cliAdapter, effortArgs, meter, modelArgs, object, prompt, str } from './cli.js';
export const opencode = cliAdapter('opencode', 'opencode', i => ({
  args: ['run', '--format', 'json', ...modelArgs(i), ...effortArgs(i, 'opencode'), ...(i.sessionRef ? ['--session', i.sessionRef] : []), '--', prompt(i)]
}), d => {
  const part = object(d.part);
  const sessionID = str(d.sessionID) ?? str(part.sessionID);
  switch (d.type) {
    case 'step_start':
      return sessionID ? [{
        kind: 'session.started',
        sessionRef: sessionID
      }] : [];
    case 'text': {
      const text = str(part.text) ?? str(d.text);
      return text ? [{
        kind: 'message.delta',
        text
      }] : [];
    }
    case 'reasoning': {
      const thought = str(part.text) ?? str(d.text);
      return thought ? [{
        kind: 'thinking.delta',
        text: thought
      }] : [];
    }
    case 'tool_use': {
      const state = object(part.state);
      return [{
        kind: state.status === 'completed' ? 'tool.finished' : 'tool.started',
        detail: part
      }];
    }
    case 'step_finish': {
      const tokens = object(part.tokens);
      const cache = object(tokens.cache);
      const usage = meter({
        input_tokens: tokens.input,
        output_tokens: tokens.output,
        cache_read_tokens: cache.read,
        cache_write_tokens: cache.write,
        cost: part.cost
      }, part.model ?? d.model);
      const reason = str(part.reason);
      return [{
        kind: reason === 'tool-calls' ? 'usage.recorded' : 'message.final',
        terminal: reason !== 'tool-calls',
        usage
      }];
    }
    case 'error':
      return [{
        kind: 'error',
        terminal: true,
        text: str(object(d.error).message) ?? str(d.message) ?? str(d.error) ?? 'OpenCode reported an error'
      }];
    default:
      return [];
  }
});
