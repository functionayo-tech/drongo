import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkedPath } from '@drongo/runtime';
import { DrongoOrchestrator, ProjectRegistry, readUiPreferences, saveUiPreferences, Store } from '@drongo/core';
import { countRuns } from '@drongo/protocol';
import type { AgentEvent, ArchiveRunRequest, BootstrapResponse, EditPromptRequest, InstructionScope, RegisterProjectRequest, RenameProjectRequest, RoleKind, UiPreferences } from '@drongo/protocol';

const studio = process.env.DRONGO_STUDIO_DIR || fileURLToPath(new URL('../../studio/dist/', import.meta.url));
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function json(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'Expected JSON object');
  return parsed;
}

function stream(req: IncomingMessage, res: ServerResponse, o: DrongoOrchestrator, id: string) {
  const cursor = String(req.headers['last-event-id'] ?? '0');
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw new HttpError(400, 'Invalid Last-Event-ID');
  o.store.get('runs', id);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive'
  });
  res.write(': connected\n\n');
  function send(e: AgentEvent) {
    if (res.destroyed) return;
    if (res.writableLength > 1024 * 1024) {
      res.destroy();
      return;
    }
    res.write('id: ' + e.seq + '\ndata: ' + JSON.stringify(e) + '\n\n');
  }
  const unsubscribe = o.subscribe(id, send);
  const timer = setInterval(() => res.write(': heartbeat\n\n'), 15000);
  res.once('close', () => {
    clearInterval(timer);
    unsubscribe();
  });
  for (const e of o.store.events(id, Number(cursor))) {
    send(e);
  }
}

export async function startServer(initial: DrongoOrchestrator, port = 4318) {
  const registry = new ProjectRegistry(initial.options.globalDir);
  const initialEntry = registry.register(initial.projectRoot, initial.config.projectName);
  const pool = new Map<string, DrongoOrchestrator>([[initialEntry.id, initial]]);
  const owned = new Set<string>();
  const sharedCsrf = initial.csrfToken;
  let activeProjectId = initialEntry.id;

  const active = () => pool.get(activeProjectId)!;

  async function ensureProject(projectId: string): Promise<DrongoOrchestrator> {
    const existing = pool.get(projectId);
    if (existing) return existing;
    const entry = registry.get(projectId);
    if (!entry) throw new HttpError(404, 'Unknown project id');
    const created = await DrongoOrchestrator.open(entry.rootPath, {
      ...initial.options,
      doctor: initial.doctor
    });
    pool.set(projectId, created);
    owned.add(projectId);
    return created;
  }

  async function buildBootstrap(): Promise<BootstrapResponse> {
    const o = active();
    const projectId = activeProjectId;
    await o.refreshQuotas(false);
    const base = o.getBootstrap();
    return {
      ...base,
      projectId,
      preferences: readUiPreferences(initial.options.globalDir),
      csrfToken: sharedCsrf,
      projects: registry.toSummaries(projectId, (pid, rootPath) => {
        const inst = pool.get(pid);
        return inst ? countRuns(inst.listRuns()) : Store.readRunCounts(rootPath);
      })
    };
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Server unavailable');
      const hosts = ['127.0.0.1', 'localhost'].map(h => h + (address.port === 80 ? '' : ':' + address.port));
      if (!hosts.includes(req.headers.host ?? '')) throw new HttpError(403, 'Invalid Host');
      if (req.method !== 'GET' && req.headers['x-drongo-csrf'] !== sharedCsrf) throw new HttpError(403, 'Invalid CSRF token');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1'),
        path = url.pathname,
        method = req.method;
      const key = url.searchParams.get('key') ?? undefined;
      const o = active();
      let value: unknown;

      if (path === '/api/health' && method === 'GET') {
        value = { ok: true };
      } else if (path === '/api/bootstrap' && method === 'GET') {
        value = await buildBootstrap();
      } else if (path === '/api/preferences' && method === 'PUT') {
        value = saveUiPreferences((await json(req)) as UiPreferences, initial.options.globalDir);
      } else if (path === '/api/models' && method === 'GET') {
        value = await o.discoverModels(url.searchParams.get('refresh') === '1');
      } else if (path === '/api/files' && method === 'GET') {
        value = o.listProjectFiles(url.searchParams.get('q') ?? '');
      } else if (path === '/api/quotas/refresh' && method === 'POST') {
        value = await o.refreshQuotas();
      } else if (path === '/api/projects' && method === 'POST') {
        const body = (await json(req)) as RegisterProjectRequest;
        if (typeof body.rootPath !== 'string' || !body.rootPath.trim()) {
          throw new HttpError(400, 'rootPath is required');
        }
        const entry = registry.register(body.rootPath, body.name, o.projectRoot);
        await ensureProject(entry.id);
        activeProjectId = entry.id;
        value = await buildBootstrap();
      } else if (path === '/api/doctor/refresh' && method === 'POST') {
        value = await o.refreshDoctor();
      } else if (path === '/api/config' && method === 'PUT') {
        value = o.saveConfig(await json(req));
      } else if (path === '/api/instructions/file' && method === 'GET') {
        value = o.readInstruction(url.searchParams.get('scope') as InstructionScope, key);
      } else if (path === '/api/instructions/file' && method === 'PUT') {
        value = o.writeInstruction(await json(req));
      } else if (path === '/api/instructions/preview' && method === 'GET') {
        value = o.previewInstructions(url.searchParams.get('profileId') ?? '', url.searchParams.get('role') as RoleKind);
      } else if (path === '/api/runs' && method === 'POST') {
        value = o.createRun(await json(req));
      } else if (path === '/api/runs' && method === 'GET') {
        value = o.listRuns();
      } else if (path.startsWith('/api/')) {
        const parts = path.slice(5).split('/').map(decodeURIComponent);
        const [resource, id, action] = parts;
        if (resource === 'projects' && id && parts.length === 2 && method === 'PATCH') {
          const body = (await json(req)) as RenameProjectRequest;
          const updated = registry.rename(id, body.name);
          const inst = pool.get(id);
          if (inst) {
            inst.saveConfig({ ...inst.config, projectName: updated.name });
          }
          value = await buildBootstrap();
        } else if (resource === 'projects' && id && parts.length === 2 && method === 'DELETE') {
          registry.remove(id);
          const inst = pool.get(id);
          pool.delete(id);
          if (owned.has(id)) {
            owned.delete(id);
            await inst?.close();
          }
          if (activeProjectId === id) {
            const next = registry.list()[0];
            if (!next) throw new HttpError(400, 'No remaining project');
            await ensureProject(next.id);
            activeProjectId = next.id;
          }
          value = await buildBootstrap();
        } else if (resource === 'projects' && id && action === 'activate' && parts.length === 3 && method === 'POST') {
          await ensureProject(id);
          activeProjectId = id;
          value = await buildBootstrap();
        } else if (resource === 'agents' && action === 'verify' && parts.length === 3 && method === 'POST') {
          const body = await json(req);
          value = await o.verifyAgent(id, body.role, body.live);
        } else if (resource === 'runs' && id && parts.length <= 3) {
          if (method === 'GET' && !action) {
            value = o.getRun(id);
          } else if (method === 'GET' && action === 'events') {
            return stream(req, res, o, id);
          } else if (method === 'POST' && action === 'approve') {
            value = o.approveRun(id);
          } else if (method === 'POST' && action === 'cancel') {
            value = o.cancelRun(id);
          } else if (method === 'POST' && action === 'clarify') {
            value = o.answerClarification(id, await json(req));
          } else if (method === 'POST' && action === 'messages') {
            value = o.continueRun(id, await json(req));
          } else if (method === 'POST' && action === 'edit-prompt') {
            const body = (await json(req)) as EditPromptRequest;
            value = await o.editLastPrompt(id, body.prompt, body.autoApprove);
          } else if (method === 'POST' && action === 'deliver') {
            value = o.deliverRun(id, await json(req));
          } else if (method === 'POST' && action === 'archive') {
            const body = (await json(req)) as ArchiveRunRequest;
            value = o.archiveRun(id, body.archived);
          } else {
            throw new HttpError(404, 'Unknown API route');
          }
        } else {
          throw new HttpError(404, 'Unknown API route');
        }
      } else if (method === 'GET') {
        let file = checkedPath(studio, '.' + decodeURIComponent(path));
        if (!(await stat(file).catch(() => undefined))?.isFile()) file = join(studio, 'index.html');
        const data = await readFile(file);
        res.writeHead(200, {
          'Content-Type': types[extname(file)] || 'application/octet-stream'
        }).end(data);
        return;
      } else {
        throw new HttpError(405, 'Unsupported method');
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8'
      }).end(JSON.stringify(value));
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      const status = e instanceof HttpError ? e.status : /^Unknown (runs id|profile|project id)/.test(message) ? 404 : 400;
      res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8'
      }).end(message);
    }
  });

  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP address');
  return {
    server,
    url: 'http://127.0.0.1:' + address.port,
    close: async () => {
      await new Promise<void>((done, fail) => {
        server.close(e => e ? fail(e) : done());
        server.closeAllConnections();
      });
      for (const pid of owned) {
        await pool.get(pid)?.close();
      }
    }
  };
}
