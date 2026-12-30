import { diffChars } from 'diff';
import { blocks, lines, type Content, type Block } from './review';

export interface UnifiedPart extends Block {
  start: number;
  end: number;
  oldRows: number;
  folded: boolean;
}
export interface Mark {
  line: number;
  start: number;
  end: number;
  added: boolean;
}
export function unify(
  before: Content,
  after: Content,
  folded: ReadonlySet<number> = new Set(),
  edits = blocks(before, after)
) {
  const a = lines(before),
    b = lines(after);
  const content: string[] = [],
    source: number[] = [],
    marks: Mark[] = [],
    parts: UnifiedPart[] = [];
  function push(sign: string, line: string, pos: number) {
    source.push(Math.max(0, Math.min(pos, b.length)));
    content.push(
      sign + ' ' + (line.endsWith('\n') ? line.slice(0, -1) : line + (sign === ' ' ? '' : '  〔行尾无换行〕'))
    );
  }
  let next = 0;
  for (const [index, part] of edits.entries()) {
    const { oldStart: x, newStart: y, added, removed } = part;
    for (; next < y; next++) push(' ', b[next], next);
    const start = content.length,
      hide = removed > 0 && folded.has(index);
    if (part.csv?.reject && !part.csv.column) a[x] = part.csv.reject;
    if (hide) push('−', '… 已折叠 ' + removed + ' 行 …\n', y);
    else for (let i = 0; i < removed; i++) push('−', a[x + i], y);
    const oldRows = hide ? 1 : removed;
    for (let i = 0; i < added; i++) push('+', b[y + i], y + i);
    if (!removed && !added)
      push(before === null ? '+' : '−', before === null ? '新增空文件\n' : '删除空文件\n', 0);
    const end = content.length;
    parts.push({ ...part, start, end, oldRows, folded: hide });
    if (!hide && !part.wholeReason)
      for (let i = 0; i < Math.min(added, removed) && marks.length < 1500; i++) {
        const old = a[x + i].replace(/\n$/, ''),
          fresh = b[y + i].replace(/\n$/, '');
        if (old.length + fresh.length > 1800) continue;
        const pieces = diffChars(old, fresh, { maxEditLength: 120, timeout: 3 }) ?? [];
        let l = 2,
          r = 2;
        for (const piece of pieces) {
          const length = piece.value.length;
          if (piece.added) marks.push({ line: start + oldRows + i, start: r, end: r + length, added: true });
          if (piece.removed) marks.push({ line: start + i, start: l, end: l + length, added: false });
          if (!piece.removed) r += length;
          if (!piece.added) l += length;
        }
      }
    next = y + added;
  }
  for (; next < b.length; next++) push(' ', b[next], next);
  return { text: content.join('\n'), parts, marks, source };
}
