import { text as readText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { DrongoOrchestrator, roles, specialties } from '@drongo/core';
import type { DeliverRunRequest, RoleKind, SpecialtyTag } from '@drongo/protocol';

const flag = { type: 'boolean' } as const;
const value = { type: 'string' } as const;
const commands = {
  roster: { usage: 'roster', options: { json: flag } },
  quotas: { usage: 'quotas', options: { json: flag } },
  dispatch: { usage: 'dispatch "<intent>"', options: { 'auto-approve': flag, 'dry-run': flag, 'stream-json': flag, json: flag } },
  delegate: { usage: 'delegate --role <commander|worker|verifier>', options: { role: value, specialty: value, agent: value, prompt: value, 'dry-run': flag, json: flag } },
  status: { usage: 'status <runId>', options: { json: flag } },
  deliver: { usage: 'deliver <runId> --action <merge|keep-branch|rework>', options: { action: value, feedback: value, json: flag } }
};
const print = (value: unknown) => console.log(JSON.stringify(value));

export async function agentCli([cmd, ...args]: string[]) {
  if (!cmd || cmd === '--help' || args.length === 1 && args[0] === '--help') {
    print({ commands, stdin: 'delegate reads stdin when --prompt is omitted or -', exitCodes: { success: 0, failed: 1, invalidArguments: 2 } });
    return;
  }
  let o: DrongoOrchestrator | undefined;
  let errorCode = 2;
  try {
    if (!Object.hasOwn(commands, cmd)) throw new Error('Unknown agent subcommand');
    const spec = commands[cmd as keyof typeof commands];
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, options: spec.options as Record<string, typeof flag | typeof value>
    });
    const positional = ['dispatch', 'status', 'deliver'].includes(cmd);
    if (positionals.length !== Number(positional) || positional && !positionals[0].trim()) throw new Error(spec.usage);
    const role = values.role as RoleKind;
    const specialty = values.specialty as SpecialtyTag | undefined;
    const action = values.action as DeliverRunRequest['action'];
    if (cmd === 'delegate' && (!roles.includes(role) || specialty !== undefined && !specialties.includes(specialty))) throw new Error(spec.usage);
    if (cmd === 'deliver' && !['merge', 'keep-branch', 'rework'].includes(action)) throw new Error(spec.usage);
    let prompt = values.prompt as string | undefined;
    if (cmd === 'delegate') {
      if (prompt === undefined || prompt === '-') prompt = await readText(process.stdin);
      if (!prompt.trim()) throw new Error('Empty delegate prompt');
    }

    errorCode = 1;
    if (cmd === 'quotas') {
      print(await DrongoOrchestrator.readQuotas());
      return;
    }
    o = await DrongoOrchestrator.open();
    let ok = true;
    switch (cmd) {
      case 'roster': print(o.roster()); break;
      case 'status': print(o.getRun(positionals[0])); break;
      case 'dispatch': {
        const snapshot = await o.dispatch({
          intent: positionals[0], dryRun: values['dry-run'] === true, autoApprove: values['auto-approve'] as boolean | undefined
        }, values['stream-json'] ? print : undefined);
        print(snapshot);
        ok = !['failed', 'cancelled'].includes(snapshot.run.state);
        break;
      }
      case 'deliver': {
        o.deliverRun(positionals[0], { action, feedback: values.feedback as string | undefined });
        const snapshot = await o.waitForRun(positionals[0]);
        print(snapshot);
        ok = !['failed', 'cancelled'].includes(snapshot.run.state);
        break;
      }
      case 'delegate': {
        const result = await o.delegate({ role, specialty, agent: values.agent as string | undefined, prompt: prompt!, dryRun: values['dry-run'] === true });
        print(result);
        ok = result.ok;
        break;
      }
    }
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = errorCode;
  } finally {
    await o?.close();
  }
}
