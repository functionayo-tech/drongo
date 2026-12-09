import { DatabaseSync } from 'node:sqlite';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { countRuns } from '@drongo/protocol';
import type { AgentEvent, Attempt, BossChatMessage, DeliverySummary, PendingClarification, Run, RunDetailSnapshot, Step, Ticket, TokenSavingsBreakdown, UsageRecord, Verdict } from '@drongo/protocol';
import { checkedPath } from '@drongo/runtime';
import type { GateCommand, Workspace } from '@drongo/runtime';
import type { QuotaUsage } from '@drongo/adapters';
interface Rows {
  tickets: Ticket;
  runs: Run;
  steps: Step;
  attempts: Attempt;
  verdicts: Verdict;
  usage_records: UsageRecord;
  chat_messages: BossChatMessage;
}
export function emptyTokenSavings(): TokenSavingsBreakdown {
  return { savedInputTokens: 0, skippedVerifierCalls: 0, skippedWorkerCalls: 0, deltaResumes: 0, distilledDiffChars: 0, compactedHistoryChars: 0 };
}
export interface RunContext extends Pick<Run, 'mode' | 'tokenProfile' | 'contextFiles'> {
  tokenSavings: TokenSavingsBreakdown;
  work: Workspace;
  dryRun: boolean;
  gates?: GateCommand[];
  plan?: string;
  repoBrief?: { text: string; forbiddenPaths: string[] };
  pendingClarification?: PendingClarification;
  clarificationHistory?: { question: string; answer: string }[];
  pendingAutoApprove?: boolean;
  userFeedback?: string;
  verifierFeedback?: string;
  feedbackRound?: number;
  sessionStartEpoch?: number;
  publishedSha?: string;
  delivery?: DeliverySummary;
  ownerPid?: number;
}
export function isCurrentStep(step: Step, ctx: RunContext) {
  return step.sessionStartEpoch === undefined || ctx.sessionStartEpoch === undefined || step.sessionStartEpoch === ctx.sessionStartEpoch;
}
export class Store {
  readonly db: DatabaseSync;
  static readRunCounts(root: string) {
    const unknown = { taskCount: null, activeRunCount: null };
    try {
      if (!statSync(root).isDirectory()) return unknown;
      accessSync(root, constants.R_OK | constants.X_OK);
      const path = checkedPath(root, '.drongo/runtime/drongo.sqlite');
      try { statSync(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return countRuns([]);
        throw error;
      }
      // Read a checkpointed database without SQLite creating WAL/SHM sidecars.
      // When a writer has a WAL, use normal read locks to include its committed rows.
      const wal = existsSync(path + '-wal');
      if (wal && !existsSync(path + '-shm')) return unknown;
      const db = new DatabaseSync(wal ? path : pathToFileURL(path).href + '?immutable=1', { readOnly: true });
      try {
        const states = db.prepare("SELECT json_extract(data, '$.state') AS state FROM runs").all();
        return countRuns(states as Pick<Run, 'state'>[]);
      } finally { db.close(); }
    } catch {
      return unknown;
    }
  }
  static quotaUsage(db: DatabaseSync): QuotaUsage[] {
    const rows = db.prepare(`SELECT data FROM usage_records
      WHERE json_extract(data, '$.adapter') IN ('gemini', 'antigravity')
        AND julianday(json_extract(data, '$.observedAt')) >= julianday('now', '-5 hours')`)
      .all().map(row => JSON.parse(String(row.data)));
    // Standalone delegates have no run foreign key. Older project databases only contain run usage.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='delegate_usage_records'").get()) {
      for (const row of db.prepare("SELECT data FROM delegate_usage_records WHERE observedAt >= ?").all(new Date(Date.now() - 5 * 3600_000).toISOString())) {
        rows.push(JSON.parse(String(row.data)));
      }
    }
    return rows;
  }
  recordDelegateUsage(record: QuotaUsage) {
    this.db.exec('CREATE TABLE IF NOT EXISTS delegate_usage_records(observedAt TEXT NOT NULL, data TEXT NOT NULL)');
    this.db.prepare('INSERT INTO delegate_usage_records VALUES(?, ?)').run(record.observedAt, JSON.stringify(record));
  }
  static readQuotaUsage(root: string) {
    const path = checkedPath(root, '.drongo/runtime/drongo.sqlite');
    if (!existsSync(path)) return [];
    const db = new DatabaseSync(path, { readOnly: true });
    try { return Store.quotaUsage(db); } finally { db.close(); }
  }
  private audit: string;
  constructor(root: string) {
    const dir = checkedPath(root, '.drongo/runtime');
    mkdirSync(dir, {
      recursive: true
    });
    this.db = new DatabaseSync(checkedPath(root, '.drongo/runtime/drongo.sqlite'));
    this.audit = checkedPath(root, '.drongo/runtime/events.jsonl');
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(['CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY,data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,ticketId TEXT NOT NULL REFERENCES tickets(id),data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS steps(id TEXT PRIMARY KEY,runId TEXT NOT NULL REFERENCES runs(id),data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,runId TEXT NOT NULL REFERENCES runs(id),stepId TEXT NOT NULL REFERENCES steps(id),data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS verdicts(id TEXT PRIMARY KEY,runId TEXT NOT NULL REFERENCES runs(id),attemptId TEXT NOT NULL REFERENCES attempts(id),data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS usage_records(id TEXT PRIMARY KEY,runId TEXT NOT NULL REFERENCES runs(id),data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS chat_messages(id TEXT PRIMARY KEY,runId TEXT REFERENCES runs(id),data TEXT NOT NULL)', 'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,runId TEXT NOT NULL REFERENCES runs(id),data TEXT NOT NULL)', 'CREATE INDEX IF NOT EXISTS event_cursor ON events(runId,seq)', 'CREATE TABLE IF NOT EXISTS contexts(runId TEXT PRIMARY KEY REFERENCES runs(id),data TEXT NOT NULL)'].join(';'));
  }
  transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  put<K extends keyof Rows>(table: K, row: Rows[K]) {
    const columns = ['id', 'data'];
    const values: (string | null)[] = [row.id, JSON.stringify(row)];
    for (const key of ['ticketId', 'runId', 'stepId', 'attemptId'] as const) {
      if (key === 'stepId' && table !== 'attempts' || key === 'attemptId' && table !== 'verdicts') continue;
      if (key in row) {
        columns.push(key);
        values.push((row as unknown as Record<string, string>)[key] ?? null);
      }
    }
    this.db.prepare('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + values.map(() => '?').join(',') + ') ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(...values);
  }
  get<K extends keyof Rows>(table: K, id: string): Rows[K] {
    const row = this.db.prepare('SELECT data FROM ' + table + ' WHERE id=?').get(id);
    if (!row) throw new Error('Unknown ' + table + ' id');
    return JSON.parse(String(row.data));
  }
  list<K extends keyof Rows>(table: K, runId?: string): Rows[K][] {
    return this.db.prepare('SELECT data FROM ' + table + (runId ? ' WHERE runId=?' : '') + ' ORDER BY rowid').all(...(runId ? [runId] : [])).map(r => JSON.parse(String(r.data)));
  }
  truncateChat(runId: string, afterId?: string) {
    this.db.prepare('DELETE FROM chat_messages WHERE runId=? AND rowid > COALESCE((SELECT rowid FROM chat_messages WHERE id=?), 0)').run(runId, afterId ?? null);
  }
  setContext(id: string, c: RunContext) {
    this.db.prepare('INSERT INTO contexts VALUES(?,?) ON CONFLICT(runId) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(c));
  }
  context(id: string): RunContext {
    const row = this.db.prepare('SELECT data FROM contexts WHERE runId=?').get(id);
    if (!row) throw new Error('Missing execution context');
    const ctx: RunContext & { feedback?: string } = JSON.parse(String(row.data));
    ctx.tokenSavings ??= emptyTokenSavings();
    if (ctx.feedback !== undefined) {
      // v0.2.1 stored user requests and verifier retry notes in the same field.
      const lastUser = this.list('chat_messages', id).findLast(m => m.role === 'user');
      ctx.userFeedback = lastUser?.deliverySummary ? lastUser.content : undefined;
      if (ctx.feedback !== ctx.userFeedback) ctx.verifierFeedback = ctx.feedback;
      delete ctx.feedback;
    }
    return ctx;
  }
  appendEvent(event: Omit<AgentEvent, 'seq'>): AgentEvent {
    const seq = Number(this.db.prepare('INSERT INTO events(runId,data) VALUES(?,?)').run(event.runId, JSON.stringify(event)).lastInsertRowid);
    const saved = {
      ...event,
      seq
    };
    appendFileSync(this.audit, JSON.stringify(saved) + '\n', {
      mode: 0o600
    });
    return saved;
  }
  events(id: string, after = 0): AgentEvent[] {
    return this.db.prepare('SELECT seq,data FROM events WHERE runId=? AND seq>? ORDER BY seq').all(id, after).map(row => ({
      ...JSON.parse(String(row.data)),
      seq: Number(row.seq)
    }));
  }
  snapshot(id: string): RunDetailSnapshot {
    // Pin all reads to one SQLite snapshot even when another process resends a prompt.
    this.db.exec('SAVEPOINT run_snapshot');
    try { return this.readSnapshot(id); }
    finally { this.db.exec('RELEASE run_snapshot'); }
  }
  private readSnapshot(id: string): RunDetailSnapshot {
    const run = this.get('runs', id);
    const ctx = this.context(id);
    run.tokenSavings = ctx.tokenSavings;
    const steps = this.list('steps', id);
    const attempts = this.list('attempts', id);
    const verdicts = this.list('verdicts', id);
    const current = steps.filter(s => isCurrentStep(s, ctx));
    const ids = new Set(current.map(s => s.id));
    return {
      run,
      pendingClarification: run.state === 'paused' ? ctx.pendingClarification : undefined,
      messages: this.list('chat_messages', id),
      steps: current,
      attempts: attempts.filter(a => ids.has(a.stepId)),
      verdicts: verdicts.filter(v => ids.has(v.stepId)),
      history: {
        steps: steps.filter(s => !ids.has(s.id)),
        attempts: attempts.filter(a => !ids.has(a.stepId)),
        verdicts: verdicts.filter(v => !ids.has(v.stepId))
      },
      usageRecords: this.list('usage_records', id),
      events: this.events(id),
      delivery: ctx.delivery
    };
  }
  recoverIncompleteRuns() {
    const recovered: string[] = [];
    for (const run of this.list('runs')) {
      if (!['queued', 'planning', 'executing', 'verifying', 'integrating'].includes(run.state)) continue;
      const ctx = this.context(run.id);
      if (ctx.ownerPid) {
        try {
          process.kill(ctx.ownerPid, 0);
          continue;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') continue;
        }
      }
      const now = new Date().toISOString();
      this.transaction(() => {
        for (const a of this.list('attempts', run.id)) {
          if (a.outcome === 'running') this.put('attempts', {
            ...a,
            outcome: 'lost',
            finishedAt: now
          });
        }
        for (const s of this.list('steps', run.id)) {
          if (s.state === 'running') this.put('steps', {
            ...s,
            state: 'held',
            finishedAt: now
          });
        }
        this.put('runs', {
          ...run,
          state: 'paused',
          leaseEpoch: run.leaseEpoch + 1,
          version: run.version + 1,
          updatedAt: now
        });
        const ticket = this.get('tickets', run.ticketId);
        this.put('tickets', {
          ...ticket,
          status: 'waiting',
          updatedAt: now,
          version: ticket.version + 1
        });
        this.setContext(run.id, {
          ...ctx,
          ownerPid: undefined
        });
      });
      this.appendEvent({
        v: 1,
        runId: run.id,
        kind: 'state.changed',
        source: 'host_observed',
        observedAt: now,
        payload: {
          state: 'paused',
          reason: 'Interrupted process'
        }
      });
      recovered.push(run.id);
    }
    return recovered;
  }
  close() {
    this.db.close();
  }
  [Symbol.dispose]() {
    this.close();
  }
}
