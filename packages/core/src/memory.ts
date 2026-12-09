import { readFileSync, realpathSync } from 'node:fs';
import { checkedPath } from '@drongo/runtime';
import { atomicWrite } from './config.js';
import { readTextPrefix } from './context-budget.js';

function memoryPath(root: string) {
  return checkedPath(realpathSync.native(root), '.drongo', 'memory.md');
}

function readExisting(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export function readProjectMemory(root: string, maxChars = 3000): string {
  try {
    if (maxChars <= 0) return '';
    const text = (readTextPrefix(memoryPath(root), maxChars * 4) ?? '').trimEnd();
    if (text.length <= maxChars) return text;
    const clipped = text.slice(0, maxChars);
    if (text[maxChars] === '\n') return clipped.trimEnd();
    const end = clipped.lastIndexOf('\n');
    return (end > 0 ? clipped.slice(0, end) : clipped).trimEnd();
  } catch { return ''; }
}

export function recordProjectMemory(root: string, entries: string[], maxChars = 4000): void {
  maxChars = Math.max(0, maxChars);
  const path = memoryPath(root);
  const existing = readExisting(path);
  const lines = existing.trimEnd() ? existing.trimEnd().split(/\r?\n/) : [];
  const seen = new Set(lines.map(line => line.trim()));
  for (const entry of entries) {
    const fact = entry.replace(/^\s*-\s+/, '').replace(/\s+/g, ' ').trim();
    if (!fact || maxChars < 4) continue;
    const line = '- ' + fact.slice(0, Math.min(300, maxChars - 3));
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  let length = lines.reduce((n, line) => n + line.length + 1, 0);
  let start = 0;
  while (length > maxChars) length -= lines[start++].length + 1;
  const content = lines.slice(start).map(line => line + '\n').join('');
  if (content !== existing) atomicWrite(path, content);
}
