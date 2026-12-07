import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { DrongoOrchestrator, roles, specialties } from '@drongo/core';
import type { RoleKind, SpecialtyTag } from '@drongo/protocol';

interface Field { type: 'string' | 'boolean'; enum?: readonly string[] }
const string: Field = { type: 'string' };
const boolean: Field = { type: 'boolean' };
const role: Field = { type: 'string', enum: roles };
function tool(name: string, description: string, properties: Record<string, Field> = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const tools = [
  tool('drongo_roster', 'List project profiles, roles, verification grades and defaults.'),
  tool('drongo_quotas', 'Refresh subscription windows and local usage counts.'),
  tool('drongo_verify', 'Verify a profile for a role. Live verification invokes the provider.', { agent: string, role, live: boolean }, ['agent', 'role']),
  tool('drongo_dispatch', 'Run a team workflow up to approval or delivery.', { intent: string, autoApprove: boolean, dryRun: boolean }, ['intent']),
  tool('drongo_delegate', 'Delegate one prompt in an isolated workspace. Worker edits are returned as a diff.', {
    role, prompt: string, specialty: { type: 'string', enum: specialties }, agent: string, dryRun: boolean
  }, ['role', 'prompt'])
];
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const cliVersion: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

async function call(o: DrongoOrchestrator, name: string, args: Record<string, unknown>) {
  switch (name) {
    case 'drongo_roster': return o.roster();
    case 'drongo_quotas': return o.refreshQuotas();
    case 'drongo_verify': return (await o.verifyAgent(args.agent as string, args.role as RoleKind, args.live as boolean | undefined)).report;
    case 'drongo_dispatch': return o.dispatch({ intent: args.intent as string, dryRun: args.dryRun as boolean | undefined, autoApprove: args.autoApprove as boolean | undefined });
    case 'drongo_delegate': return o.delegate({
      role: args.role as RoleKind, prompt: args.prompt as string, specialty: args.specialty as SpecialtyTag | undefined,
      agent: args.agent as string | undefined, dryRun: args.dryRun as boolean | undefined
    });
  }
}
function toolFailed(result: Awaited<ReturnType<typeof call>>) {
  if (!result || Array.isArray(result)) return false;
  if ('ok' in result) return !result.ok;
  if ('run' in result) return ['failed', 'cancelled'].includes(result.run.state);
  return 'grade' in result && result.grade === 'fail';
}
export async function serveMcp() {
  let o: DrongoOrchestrator | undefined;
  let initialized = false;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let id: string | number | null = null;
      try {
        let request: unknown;
        try { request = JSON.parse(line); } catch { throw new RpcError(-32700, 'Parse error'); }
        if (!record(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string'
          || 'id' in request && typeof request.id !== 'string' && typeof request.id !== 'number') throw new RpcError(-32600, 'Invalid request');
        if (!('id' in request)) continue; // Notifications, including notifications/initialized, have no response.
        id = request.id as string | number;
        const params = request.params === undefined ? {} : request.params;
        if (!record(params)) throw new RpcError(-32602, 'Expected an object for params');
        let result: unknown;
        switch (request.method) {
          case 'initialize':
            initialized = true;
            result = {
              protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : versions[0],
              capabilities: { tools: {} }, serverInfo: { name: 'drongo', version: cliVersion }
            };
            break;
          case 'ping': result = {}; break;
          case 'tools/list':
          case 'tools/call': {
            if (!initialized) throw new RpcError(-32002, 'Initialize first');
            if (request.method === 'tools/list') { result = { tools }; break; }
            const t = tools.find(t => t.name === params.name);
            if (!t) throw new RpcError(-32602, 'Unknown tool');
            const args = params.arguments === undefined ? {} : params.arguments;
            const { properties, required } = t.inputSchema;
            if (!record(args) || required.some(k => !Object.hasOwn(args, k)) || Object.entries(args).some(([k, v]) =>
              !Object.hasOwn(properties, k) || typeof v !== properties[k].type || properties[k].enum && !properties[k].enum.includes(String(v))
            )) throw new RpcError(-32602, 'Invalid arguments for ' + t.name);
            try {
              const value = t.name === 'drongo_quotas' && !o ? await DrongoOrchestrator.readQuotas()
                : await call(o ??= await DrongoOrchestrator.open(), t.name, args);
              result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: toolFailed(value) };
            } catch (error) {
              result = { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
            }
            break;
          }
          default: throw new RpcError(-32601, 'Method not found');
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (e) {
        const error = e instanceof RpcError ? { code: e.code, message: e.message } : { code: -32603, message: 'Internal error' };
        console.log(JSON.stringify({ jsonrpc: '2.0', id, error }));
      }
    }
  } finally {
    lines.close();
    await o?.close();
  }
}
