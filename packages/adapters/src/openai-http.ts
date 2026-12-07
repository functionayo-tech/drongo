import { meter, object, str } from './cli.js';
import type { AgentAdapter, AttemptInput, Meter } from './types.js';
import type { AgentProfile } from '@drongo/protocol';
import { verifyWithAdapter } from './verify.js';
function local(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}
function configuredEndpoints() {
  const env = process.env;
  return [...new Set([env.OPENAI_BASE_URL, env.MAGPIE_BASE_URL, env.MAGPIE_PORT && 'http://127.0.0.1:' + env.MAGPIE_PORT + '/v1', env.OLLAMA_HOST, env.OLLAMA_PORT && 'http://127.0.0.1:' + env.OLLAMA_PORT + '/v1', env.DEEPSEEK_API_KEY && 'https://api.deepseek.com/v1', env.OPENROUTER_API_KEY && 'https://openrouter.ai/api/v1', 'https://api.openai.com/v1'].filter((s): s is string => !!s))];
}
function endpoint(profile?: AgentProfile, base = profile?.endpoint || configuredEndpoints()[0]) {
  const url = new URL(base.replace(/\/+$/, '') + '/');
  if (local(url) && url.pathname === '/') url.pathname = '/v1/';
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || url.protocol === 'http:' && local(url))) throw new Error('Expected HTTPS or a loopback HTTP endpoint');
  return url;
}
function credential(url: URL, profile?: AgentProfile) {
  const key = profile?.credentialRef?.replace(/^env:/, '') || (process.env.OPENAI_BASE_URL && new URL(process.env.OPENAI_BASE_URL).origin === url.origin ? 'OPENAI_API_KEY' : undefined) || ({
    'api.openai.com': 'OPENAI_API_KEY',
    'api.deepseek.com': 'DEEPSEEK_API_KEY',
    'openrouter.ai': 'OPENROUTER_API_KEY'
  } as Record<string, string>)[url.hostname];
  return key ? process.env[key] : undefined;
}
export function completionRequest(i: AttemptInput) {
  const base = endpoint(i.profile),
    token = credential(base, i.profile);
  const model = i.profile.model === 'default' ? process.env.OPENAI_MODEL : i.profile.model;
  if (!model) throw new Error('Set the HTTP profile model or OPENAI_MODEL');
  return {
    url: new URL('chat/completions', base),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? {
        Authorization: 'Bearer ' + token
      } : {})
    },
    body: {
      model,
      ...(i.profile.reasoningEffort && i.profile.reasoningEffort !== 'default' ? {
        reasoning_effort: i.profile.reasoningEffort === 'max' ? 'high' : i.profile.reasoningEffort
      } : {}),
      ...(i.maxOutputTokens === undefined ? {} : {
        [base.hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens']: i.maxOutputTokens
      }),
      messages: [...(i.instructions ? [{
        role: 'system',
        content: i.instructions
      }] : []), {
        role: 'user',
        content: i.prompt
      }]
    }
  };
}
export const openaiHttp: AgentAdapter = {
  kind: 'openai-http',
  async discover(_cwd, profile) {
    for (const address of profile?.endpoint ? [profile.endpoint] : configuredEndpoints()) {
      const base = endpoint(profile, address),
        key = credential(base, profile);
      let detected = !!key;
      if (local(base)) {
        try {
          detected = (await fetch(new URL('models', base), {
            redirect: 'error',
            signal: AbortSignal.timeout(1500),
            headers: key ? {
              Authorization: 'Bearer ' + key
            } : {}
          })).ok;
        } catch {
          detected = false;
        }
      }
      if (detected) return {
        adapter: 'openai-http',
        label: 'OpenAI-compatible HTTP',
        detected,
        executablePath: base.href.replace(/\/$/, ''),
        authHint: 'unknown',
        notes: local(base) ? 'Local endpoint responded' : 'Credential configured; use live verification to check authentication'
      };
    }
    return {
      adapter: 'openai-http',
      label: 'OpenAI-compatible HTTP',
      detected: false,
      authHint: 'unknown',
      notes: 'No configured credential or reachable local endpoint'
    };
  },
  buildCommand(i) {
    return {
      command: 'POST',
      args: [new URL('chat/completions', endpoint(i.profile)).href],
      stdin: i.prompt
    };
  },
  parseEventLine(line) {
    const data = line.replace(/^data:\s*/, '');
    try {
      const d = object(JSON.parse(data)),
        choice = object(Array.isArray(d.choices) ? d.choices[0] : undefined);
      if (d.error) return [{
        kind: 'error',
        text: str(object(d.error).message)
      }];
      const text = str(object(choice.message ?? choice.delta).content);
      return [{
        kind: choice.delta ? 'message.delta' : 'message.final',
        text,
        usage: meter(d.usage, d.model)
      }];
    } catch {
      return [];
    }
  },
  async runAttempt(i) {
    const req = completionRequest(i);
    const timeout = AbortSignal.timeout(i.timeoutMs ?? 120000);
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      redirect: 'error',
      signal: i.signal ? AbortSignal.any([timeout, i.signal]) : timeout
    });
    if (!res.ok) throw new Error('Completion endpoint returned HTTP ' + res.status);
    const [event] = this.parseEventLine(await res.text());
    if (!event?.text || event.kind === 'error') throw new Error(event?.text || 'Empty completion');
    const usage: Meter = event.usage ?? {
      confidence: 'estimated',
      actualModel: req.body.model
    };
    if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
      usage.inputTokens ??= Math.ceil(Buffer.byteLength(JSON.stringify(req.body.messages)) / 4);
      usage.outputTokens ??= Math.ceil(Buffer.byteLength(event.text) / 4);
      usage.confidence = 'estimated';
    }
    const pricing = i.pricing ?? {
      inputPerMillion: Number(process.env.DRONGO_INPUT_USD_PER_MILLION),
      outputPerMillion: Number(process.env.DRONGO_OUTPUT_USD_PER_MILLION)
    };
    if (usage.costUsd === undefined && [pricing.inputPerMillion, pricing.outputPerMillion].every(n => Number.isFinite(n) && n >= 0)) usage.costUsd = (usage.inputTokens * pricing.inputPerMillion + usage.outputTokens * pricing.outputPerMillion) / 1e6;
    if (usage.costUsd === undefined && i.profile.costTier === 'free-local') usage.costUsd = 0;
    usage.actualModel ||= req.body.model;
    event.usage = usage;
    i.onEvent?.(event);
    return {
      ok: true,
      text: event.text,
      usage
    };
  },
  verify(profile, role, options) {
    return verifyWithAdapter(this, profile, role, options);
  }
};
