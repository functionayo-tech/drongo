import { cliAdapter, meter, modelArgs, object, prompt, str } from './cli.js';
export const gemini = cliAdapter('gemini', 'gemini', i => ({
  args: ['--output-format', 'stream-json', ...modelArgs(i), ...(i.sessionRef ? ['--resume', i.sessionRef] : []), '--prompt', prompt(i)]
}), d => {
  switch (d.type) {
    case 'init':
      return [{
        kind: 'session.started',
        sessionRef: str(d.session_id)
      }];
    case 'message':
      return d.role === 'user' ? [] : [{
        kind: d.delta ? 'message.delta' : 'message.final',
        text: str(d.content)
      }];
    case 'tool_use':
      return [{
        kind: 'tool.started',
        detail: d
      }];
    case 'tool_result':
      return [{
        kind: 'tool.finished',
        detail: d
      }];
    case 'error':
      return [{
        kind: 'error',
        text: str(d.message)
      }];
    case 'result':
      return [{
        kind: d.status === 'error' ? 'error' : 'message.final',
        terminal: true,
        text: str(d.result ?? object(d.error).message),
        usage: meter(d.stats ?? d.usage, d.model)
      }];
    default:
      return [];
  }
});
