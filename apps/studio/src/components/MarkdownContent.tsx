import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface MarkdownContentProps {
  content: string;
  compact?: boolean;
  className?: string;
}

function isSafeHref(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed, 'https://placeholder.local');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** Parse inline Markdown safely into React nodes (never uses dangerouslySetInnerHTML). */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Order matters: code spans -> <br> -> links -> *** -> ** -> __ -> ~~ -> *
  const tokenRe =
    /(`[^`\n]+`)|(<br\s*\/?>)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+(?:\*[^*\n]+)*)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)/gi;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${idx++}`;
    if (match[1]) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[1].slice(1, -1)}
        </code>
      );
    } else if (match[2]) {
      nodes.push(<br key={key} />);
    } else if (match[3]) {
      const label = match[4];
      const href = match[5];
      if (isSafeHref(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            className="md-link"
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderInline(label, `${key}-a`)}
          </a>
        );
      } else {
        nodes.push(match[3]);
      }
    } else if (match[6]) {
      nodes.push(
        <strong key={key}>
          <em>{renderInline(match[7], `${key}-bi`)}</em>
        </strong>
      );
    } else if (match[8]) {
      nodes.push(<strong key={key}>{renderInline(match[9], `${key}-b`)}</strong>);
    } else if (match[10]) {
      nodes.push(<strong key={key}>{renderInline(match[11], `${key}-bu`)}</strong>);
    } else if (match[12]) {
      nodes.push(<del key={key}>{renderInline(match[13], `${key}-s`)}</del>);
    } else if (match[14]) {
      nodes.push(<em key={key}>{renderInline(match[15], `${key}-i`)}</em>);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
    } else if (ch === '\\' && stripped[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): ('left' | 'center' | 'right' | undefined)[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length < 1) return null;
  const aligns: ('left' | 'center' | 'right' | undefined)[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!/^:?-{2,}:?$/.test(c)) return null;
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
    else if (c.endsWith(':')) aligns.push('right');
    else if (c.startsWith(':')) aligns.push('left');
    else aligns.push(undefined);
  }
  return aligns;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    try {
      void navigator.clipboard?.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors in headless environments
    }
  };

  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span className="mono">{language || 'text'}</span>
        <button type="button" className="md-code-copy" onClick={handleCopy}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="md-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function isBlockBoundary(line: string, nextLine?: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^(`{3,}|~{3,})/.test(t)) return true;
  if (/^#{1,6}\s+/.test(t)) return true;
  if (/^([-*_])\1{2,}\s*$/.test(t)) return true;
  if (/^>\s?/.test(t)) return true;
  if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(line)) return true;
  if (t.includes('|') && nextLine !== undefined && parseTableAlignments(nextLine) !== null) {
    return true;
  }
  return false;
}

export const MarkdownContent: React.FC<MarkdownContentProps> = ({
  content,
  compact = false,
  className = '',
}) => {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeMatch = lines[i].trim().match(/^(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push(<CodeBlock key={`b-${blockKey++}`} language={lang} code={codeLines.join('\n')} />);
      continue;
    }

    // 2. Horizontal rule (---, ***, ___)
    if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    // 3. Heading (# .. ######)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const key = `b-${blockKey++}`;
      const children = renderInline(text, key);
      if (level === 1) blocks.push(<h1 key={key} className="md-h1">{children}</h1>);
      else if (level === 2) blocks.push(<h2 key={key} className="md-h2">{children}</h2>);
      else if (level === 3) blocks.push(<h3 key={key} className="md-h3">{children}</h3>);
      else if (level === 4) blocks.push(<h4 key={key} className="md-h4">{children}</h4>);
      else blocks.push(<h5 key={key} className="md-h5">{children}</h5>);
      i++;
      continue;
    }

    // 4. GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        const key = `b-${blockKey++}`;
        blocks.push(
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {headers.map((h, colIdx) => (
                    <th key={colIdx} style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}>
                      {renderInline(h, `${key}-th-${colIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rowIdx) => (
                  <tr key={rowIdx}>
                    {headers.map((_, colIdx) => (
                      <td
                        key={colIdx}
                        style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}
                      >
                        {renderInline(row[colIdx] ?? '', `${key}-td-${rowIdx}-${colIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }
    }

    // 5. Blockquote (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={key} className="md-blockquote">
          <MarkdownContent content={quoteLines.join('\n')} compact />
        </blockquote>
      );
      continue;
    }

    // 6. Lists (unordered -, *, • or ordered 1.)
    const listMatch = line.match(/^(\s*)(?:([-*•])|(\d+)[.)])\s+(.*)$/);
    if (listMatch) {
      const ordered = Boolean(listMatch[3]);
      const items: { indent: number; text: string }[] = [];
      while (i < lines.length) {
        const lm = lines[i].match(/^(\s*)(?:([-*•])|(\d+)[.)])\s+(.*)$/);
        if (!lm) break;
        const itemOrdered = Boolean(lm[3]);
        if (items.length > 0 && lm[1].length === 0 && itemOrdered !== ordered) break;
        items.push({ indent: lm[1].length, text: lm[4] });
        i++;
      }
      const key = `b-${blockKey++}`;
      const listChildren = items.map((item, itemIdx) => (
        <li
          key={itemIdx}
          style={item.indent >= 2 ? { marginLeft: Math.min(3, Math.floor(item.indent / 2)) * 14 } : undefined}
        >
          {renderInline(item.text, `${key}-li-${itemIdx}`)}
        </li>
      ));
      blocks.push(
        ordered ? (
          <ol key={key} className="md-list md-ol">{listChildren}</ol>
        ) : (
          <ul key={key} className="md-list md-ul">{listChildren}</ul>
        )
      );
      continue;
    }

    // 7. Paragraph (collect contiguous non-block lines)
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockBoundary(lines[i], lines[i + 1])) {
      paraLines.push(lines[i]);
      i++;
    }
    const key = `b-${blockKey++}`;
    blocks.push(
      <p key={key} className="md-p">
        {paraLines.map((pl, pIdx) => (
          <React.Fragment key={pIdx}>
            {pIdx > 0 && <br />}
            {renderInline(pl, `${key}-p-${pIdx}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return (
    <div className={`md-content ${compact ? 'md-compact' : ''} ${className}`.trim()}>
      {blocks}
    </div>
  );
};
