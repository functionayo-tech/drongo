import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, matchesGlob, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { BossChatMessage, GateCommandResult, TaskComplexity } from '@drongo/protocol';
import { checkedPath } from '@drongo/runtime';

export const estimateTokens = (chars: number) => Math.ceil(chars / 4);

export function classifyTaskComplexity(intent: string, contextFiles: string[] = []): TaskComplexity {
  if (intent.length > 600 || contextFiles.length >= 5 ||
      /\b(architectur\w*|refactor\w*|migrat\w*|security|concurren\w*|database\w*|multi[- ]?file)\b/i.test(intent)) return 'complex';
  if (intent.length < 160 && contextFiles.length <= 2 &&
      /\b(typos?|renam\w*|comments?|format\w*|docs?|documentation|readme|log message|colou?rs?|button text|labels?|(?:change|update|edit) (?:the )?text|text change)\b/i.test(intent)) return 'trivial';
  return 'standard';
}

const generated = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|[^/]+\.lock)$|(?:^|\/)(?:dist|build)\/|\.(?:min\.(?:js|css)|map|svg)$/i;
export function distillDiff(diff: string, maxChars = 24000) {
  const omittedFiles: string[] = [];
  const sections = diff.split(/(?=^diff --git )/m).map(section => {
    const path = section.match(/^diff --git .*? "?b\/(.+?)"?\r?$/m)?.[1];
    const firstHunk = section.search(/^@@ /m);
    const hunks = firstHunk >= 0 ? section.slice(firstHunk) : '';
    const additions = hunks.match(/^\+/gm)?.length ?? 0;
    const deletions = hunks.match(/^-/gm)?.length ?? 0;
    const stat = (path ?? 'patch') + ' (+' + additions + '/-' + deletions + ' lines)';
    if (path && generated.test(path)) {
      omittedFiles.push(path);
      return { stat, text: '[omitted generated/lockfile diff: ' + stat + ']\n' };
    }
    return { stat, text: section };
  });
  let text = sections.map(s => s.text).join('');
  if (text.length > maxChars) {
    const notice = '[diff truncated at file/hunk boundary]'.slice(0, Math.max(0, maxChars));
    const budget = Math.max(0, maxChars - notice.length);
    text = '';
    let header = 'File stats:\n';
    for (const { stat } of sections) {
      if (header.length + stat.length + 1 > budget / 2) break;
      header += stat + '\n';
    }
    if (header.length > 'File stats:\n'.length) text = header;
    outer: for (const section of sections) {
      for (const hunk of section.text.split(/(?=^@@ )/m)) {
        if (text.length + hunk.length + 1 > budget) break outer;
        text += hunk;
      }
    }
    text += (text && !text.endsWith('\n') ? '\n' : '') + notice;
  }
  return { diff: text, savedChars: Math.max(0, diff.length - text.length), omittedFiles };
}

function clip(text: string, limit: number) {
  if (limit <= 0) return '';
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}
export function compactConversation(messages: BossChatMessage[], currentIntent: string, maxChars = 6000) {
  const current = messages.findLastIndex(m => m.role === 'user' && m.content === currentIntent);
  const prior = current < 0 ? messages : messages.slice(0, current);
  const full = prior.map(m => m.role + ': ' + m.content);
  let remaining = Math.max(0, maxChars);
  const lines: string[] = [];
  for (let i = prior.length - 1; i >= 0 && remaining > 0; i--) {
    const line = i >= full.length - 4 ? clip(full[i], 1500) : '- ' + clip(full[i].replace(/\s+/g, ' '), 158);
    const included = clip(line, remaining);
    lines.push(included);
    remaining -= included.length + 1;
  }
  const text = lines.reverse().join('\n');
  const originalLength = full.reduce((n, line) => n + line.length, Math.max(0, full.length - 1));
  return { text, savedChars: Math.max(0, originalLength - text.length) };
}

export function compressGateResults(results: GateCommandResult[]) {
  const summary = results.map(({ gateId, passed, durationMs, outputSnippet, command, exitCode }) => {
    if (passed) return { gateId, passed, durationMs };
    const clean = stripVTControlCharacters(outputSnippet);
    let tail = clean.slice(-1500);
    if (clean.length > tail.length) {
      const earlier = clean.slice(0, -1500).split('\n').filter(line => /\b(?:errors?|fail(?:ed|ure)?|exception|expected|assertion)\b/i.test(line));
      if (earlier.length) tail = clip(earlier.slice(-3).join('\n'), 700) + '\n…\n' + clean.slice(-797);
    }
    return { gateId, passed, durationMs, command, exitCode, outputSnippet: tail };
  });
  return { summary, savedChars: Math.max(0, JSON.stringify(results).length - JSON.stringify(summary).length) };
}

export function projectFilePath(root: string, file: string, forbiddenPaths: string[]) {
  const parts = file.replaceAll('\\', '/').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[:\x00-\x1f]|[. ]$/.test(p) || /^(\.git|\.drongo)$/i.test(p))) return;
  const realRoot = realpathSync.native(root);
  const full = checkedPath(realRoot, ...parts);
  const realFull = realpathSync.native(full);
  const name = relative(realRoot, realFull).replaceAll('\\', '/');
  if (!name || name === '..' || name.startsWith('../') || isAbsolute(name)) return;
  const canonical = name.toLowerCase();
  if (/(?:^|\/)(?:\.git|\.drongo|\.env[^/]*)(?:\/|$)/.test(canonical) ||
      forbiddenPaths.some(p => matchesGlob(canonical, p.toLowerCase()))) return;
  return { full: realFull, name };
}

export function buildPinnedContext(root: string, files: string[], forbiddenPaths: string[], maxTotalChars = 24000) {
  let text = '';
  for (const file of files) {
    try {
      const path = projectFilePath(root, file, forbiddenPaths);
      if (!path) continue;
      const header = (text ? '\n' : 'Pinned context files:\n') + '--- ' + path.name + ' ---\n';
      const budget = Math.min(8000, maxTotalChars - text.length - header.length);
      if (budget <= 0) continue;
      const content = readTextPrefix(path.full, budget * 4);
      if (content !== undefined) text += header + clip(content, budget);
    } catch { /* Missing, inaccessible, linked or non-text file. */ }
  }
  return text;
}

export function readTextPrefix(path: string, maxBytes: number) {
  const stat = statSync(path);
  if (!stat.isFile()) return;
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(stat.size, maxBytes));
    const n = readSync(fd, bytes);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n), { stream: n < stat.size });
    if (!/[\x00-\x08\x0e-\x1f]/.test(content)) return content;
  } finally { closeSync(fd); }
}
