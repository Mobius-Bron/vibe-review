import { type Block, type Content, lines, logicalLines, blocks } from './review';
import type { LineCounts } from './git';

export function fileCounts(before: Content, after: Content, file = ''): LineCounts {
  if (before === null || after === null) {
    const n = logicalLines(before ?? after);
    return before === null ? { added: n, removed: 0 } : { added: 0, removed: n };
  }
  const { added, removed } = totals(blocks(before, after, file));
  return { added, removed };
}

export function countLabel(rows: readonly { stats?: LineCounts | null }[]) {
  let added = 0,
    removed = 0,
    unknown = 0;
  for (const { stats } of rows) {
    if (stats === undefined) return '统计中…';
    if (stats === null) {
      unknown++;
      continue;
    }
    added += stats.added;
    removed += stats.removed;
  }
  if (unknown && unknown === rows.length) return '未统计';
  return '+' + added + '  −' + removed + (unknown ? ' · ' + unknown + ' 未统计' : '');
}

export interface Totals {
  added: number;
  removed: number;
  count: number;
}

export function totals(parts: Block[]): Totals {
  const affected = parts[0]?.csv?.totalLines;
  if (affected) return { added: affected, removed: affected, count: parts.length };
  let added = 0,
    removed = 0;
  for (const part of parts) {
    added += part.added;
    removed += part.removed;
  }
  return { added, removed, count: parts.length };
}

export function removedPreview(original: string[], part: Block) {
  if (part.csv?.column) return '  ' + part.csv.title + ' · 整列变更  ';
  if (part.wholeReason) return '  ' + part.wholeReason + ' · 整文件审查  ';
  if (part.csv?.preview) return '  − ' + part.csv.preview[0].slice(0, 64) + '  ';
  const first = original[part.oldStart]?.trim() || '空行';
  const preview = Array.from(first.slice(0, 120)).slice(0, 56).join('');
  return (
    '  −' +
    part.removed +
    '  ' +
    preview +
    (part.removed > 1 || preview.length < first.length ? ' …' : '') +
    '  '
  );
}

export type DiffRow = [number | null, number | null, '+' | '-' | ' ', string];
export interface Chunk {
  index: number;
  start: number;
  added: number;
  removed: number;
  rows: DiffRow[];
  skipped: number;
  title?: string;
  column?: boolean;
  clipped?: boolean;
  wholeReason?: string;
}

// Display only nearby context. Always use original hunk indices for decisions.
export function chunks(base: Content, current: Content, parts: Block[], maxRows = 1800): Chunk[] {
  const preview = parts.length === 1 && parts[0].wholeReason ? Math.min(maxRows, 400) : undefined;
  const before = lines(base, preview),
    after = lines(current, preview);
  const result: Chunk[] = [];
  let budget = maxRows;
  for (const [index, part] of parts.entries()) {
    if (budget <= 0) break;
    const { oldStart: a, newStart: b, added, removed } = part;
    const rows: DiffRow[] = [];
    if (part.csv?.preview) {
      if (budget < 2) break;
      const [oldText, newText] = part.csv.preview;
      const trim = (s: string) => (s.length > 4000 ? s.slice(0, 4000) + ' …' : s);
      rows.push([a + 1, null, '-', trim(oldText)], [null, b + 1, '+', trim(newText)]);
      budget -= 2;
      result.push({
        index,
        start: b + 1,
        added,
        removed,
        rows,
        skipped: 0,
        title: part.csv.title,
        column: part.csv.column,
        clipped: oldText.length > 4000 || newText.length > 4000,
      });
      continue;
    }
    const push = (old: number | null, next: number | null, type: DiffRow[2], text: string) => {
      const value = text.endsWith('\n') ? text.slice(0, -1) : text + '  〔行尾无换行〕';
      rows.push([old, next, type, value.length > 4000 ? value.slice(0, 4000) + ' …' : value]);
      budget--;
    };
    const prev = parts[index - 1];
    const n = Math.min(2, b - (prev ? prev.newStart + prev.added : 0));
    const end = Math.min(b + added + 2, parts[index + 1]?.newStart ?? after.length);
    for (let i = n; i > 0 && budget > 1; i--) push(a - i + 1, b - i + 1, ' ', after[b - i]);
    const limit = Math.min(budget, 400);
    let minus = Math.min(removed, limit);
    if (added + removed > limit && added)
      minus = Math.min(removed, Math.max(limit - added, Math.floor(limit / 2)));
    const plus = Math.min(added, limit - minus);
    for (let i = 0; i < minus; i++) push(a + i + 1, null, '-', before[a + i]);
    for (let i = 0; i < plus; i++) push(null, b + i + 1, '+', after[b + i]);
    const skipped = removed + added - minus - plus;
    if (!skipped)
      for (let i = b + added; i < end && budget > 0; i++)
        push(a + removed + i - b - added + 1, i + 1, ' ', after[i]);
    result.push({
      index,
      start: b + 1,
      added,
      removed,
      rows,
      skipped,
      title: part.csv?.title,
      wholeReason: part.wholeReason,
    });
  }
  return result;
}
