import type { Block } from './review';

interface RecordRow {
  fields: string[];
  start: number;
  end: number;
  newline: string;
}

// Keep raw field tokens (including quotes and spaces). Splitting on commas
// or physical lines would corrupt UE strings and multi-line fields.
function parse(text: string): RecordRow[] | undefined {
  const rows: RecordRow[] = [];
  let fields: string[] = [],
    start = 0,
    line = 0,
    first = 0,
    quoted = false,
    closed = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else {
          quoted = false;
          closed = true;
        }
      } else if (ch === '\n') line++;
      continue;
    }
    if (ch === '"' && i === start) {
      quoted = true;
      continue;
    }
    if (ch !== ',' && ch !== '\n' && ch !== undefined) {
      if (closed || ch === '"') return;
      continue;
    }
    if (ch === undefined && i === start && !fields.length) break;
    fields.push(text.slice(start, i));
    closed = false;
    start = i + 1;
    if (ch === ',') continue;
    rows.push({ fields, start: first, end: ++line, newline: ch ?? '' });
    fields = [];
    first = line;
  }
  if (quoted || !rows.length) return;
  return rows;
}

function value(s: string) {
  return s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s;
}
function raw(row: RecordRow) {
  return row.fields.join(',') + row.newline;
}
function short(s: string) {
  return value(s).slice(0, 60).replace(/\s+/g, ' ').replace(/\$\(/g, '＄(');
}
function columnCount(rows: RecordRow[]) {
  return rows[0].fields.length;
}
function rectangular(rows: RecordRow[]) {
  return rows.every((r) => r.fields.length === columnCount(rows));
}
function uniqueKeys(rows: RecordRow[]) {
  const keys = new Map<string, number>();
  for (let i = 1; i < rows.length; i++) {
    const key = value(rows[i].fields[0]);
    if (!key || keys.has(key)) return;
    keys.set(key, i);
  }
  return keys;
}

export interface CsvEdit {
  title: string;
  // For a schema change we apply a whole column, not the header line alone.
  column?: boolean;
  totalLines?: number;
  accept?: string;
  reject?: string;
  preview?: [string, string];
}

function boundaries(rows: RecordRow[], i: number) {
  return rows[i]?.start ?? rows[rows.length - 1].end;
}

function updatedRow(
  old: RecordRow,
  now: RecordRow,
  header: string[],
  accept?: string,
  reject?: string
): Block {
  const changes: number[] = [];
  for (let i = 0; i < old.fields.length; i++) if (old.fields[i] !== now.fields[i]) changes.push(i);
  const title =
    short(now.fields[0]) +
    ' · ' +
    (changes.length
      ? changes
          .slice(0, 3)
          .map((i) => short(header[i]))
          .join('、') + (changes.length > 3 ? ' 等' : '')
      : '行尾换行');
  const preview = (r: RecordRow) => changes.map((i) => short(header[i]) + ' = ' + r.fields[i]).join('   ');
  return {
    oldStart: old.start,
    newStart: now.start,
    removed: old.end - old.start,
    added: now.end - now.start,
    csv: { title, accept, reject, preview: changes.length ? [preview(old), preview(now)] : undefined },
  };
}

// An inserted/removed constant column can be projected losslessly onto both
// layouts. Keep the schema decision independent from edits to existing fields.
function columnChange(a: RecordRow[], b: RecordRow[]): Block[] | undefined {
  const adding = columnCount(a) < columnCount(b);
  const [small, large] = adding ? [a, b] : [b, a];
  if (a.length !== b.length || a.length < 2 || columnCount(large) !== columnCount(small) + 1) return;
  const head = large[0].fields;
  const names = head.map(value);
  if (new Set(names).size !== names.length || names.some((n) => !n.trim())) return;
  const col = head.findIndex((s, i) => s !== small[0].fields[i]);
  if (col < 1 || head.filter((_, i) => i !== col).some((s, i) => s !== small[0].fields[i])) return;
  if (!uniqueKeys(a) || !uniqueKeys(b)) return;
  const fill = large[1].fields[col];
  const accepted: string[] = [],
    rejected: string[] = [],
    edits: Block[] = [];
  for (let i = 0; i < a.length; i++) {
    const left = a[i],
      right = b[i];
    if (
      left.fields[0] !== right.fields[0] ||
      left.end - left.start !== 1 ||
      right.end - right.start !== 1 ||
      (i > 0 && large[i].fields[col] !== fill)
    )
      return;
    const expanded = small[i].fields.slice();
    expanded.splice(col, 0, i === 0 ? head[col] : fill);
    const reduced = large[i].fields.filter((_, k) => k !== col);
    const oldInNew = { ...left, fields: adding ? expanded : reduced };
    const newInOld = { ...right, fields: adding ? reduced : expanded };
    const oldProjected = raw(oldInNew),
      newProjected = raw(newInOld);
    accepted.push(oldProjected);
    rejected.push(newProjected);
    if (i && oldProjected !== raw(right)) {
      edits.push(updatedRow(oldInNew, right, b[0].fields, newProjected, oldProjected));
    }
  }
  const title = (adding ? '新增列 ' : '删除列 ') + short(head[col]);
  const summary =
    '第 ' +
    (col + 1) +
    ' 列 ' +
    head[col] +
    ' · ' +
    (a.length - 1) +
    ' 条记录 · 统一值 ' +
    (fill || '（空）');
  if (edits.length > 2000) return;
  return [
    {
      oldStart: 0,
      newStart: 0,
      removed: 1,
      added: 1,
      csv: {
        title,
        column: true,
        totalLines: a.length,
        accept: accepted.join(''),
        reject: rejected.join(''),
        preview: adding
          ? ['原表 ' + columnCount(a) + ' 列', summary]
          : [summary, '新表 ' + columnCount(b) + ' 列'],
      },
    },
    ...edits,
  ];
}

export function csvBlocks(
  before: string,
  after: string,
  oldLength: number,
  newLength: number
): Block[] | undefined {
  const whole = (why: string): Block[] => [
    { oldStart: 0, newStart: 0, removed: oldLength, added: newLength, wholeReason: why },
  ];
  if (oldLength + newLength > 100000) return whole('CSV 行数过多');
  const a = parse(before),
    b = parse(after);
  if (!a || !b || !rectangular(a) || !rectangular(b)) return whole('CSV 引号或列数不规则');
  if (columnCount(a) !== columnCount(b)) {
    return (
      columnChange(a, b) ?? whole('CSV 列结构变化（' + columnCount(a) + ' → ' + columnCount(b) + ' 列）')
    );
  }
  if (columnCount(a) < 2)
    return a.length === oldLength && b.length === newLength ? undefined : whole('CSV 含多行记录');
  if (raw(a[0]) !== raw(b[0])) return whole('CSV 表头变化');
  const old = uniqueKeys(a),
    now = uniqueKeys(b);
  if (!old || !now) {
    return a.length === oldLength && b.length === newLength ? undefined : whole('CSV 多行记录没有唯一标识');
  }
  const result: Block[] = [];
  let x = 1,
    y = 1;
  while (x < a.length || y < b.length) {
    if (result.length >= 2000) return whole('CSV 独立修改超过 2,000 处');
    const startX = x,
      startY = y;
    while (x < a.length && !now.has(value(a[x].fields[0]))) x++;
    while (y < b.length && !old.has(value(b[y].fields[0]))) y++;
    if (x > startX || y > startY) {
      const oldStart = boundaries(a, startX),
        newStart = boundaries(b, startY);
      result.push({
        oldStart,
        newStart,
        removed: boundaries(a, x) - oldStart,
        added: boundaries(b, y) - newStart,
      });
    }
    if (x === a.length && y === b.length) break;
    if (x === a.length || y === b.length || value(a[x].fields[0]) !== value(b[y].fields[0]))
      return whole('CSV 行顺序发生变化');
    // A final record without an LF and its new neighbours must be handled together.
    if (a[x].newline !== b[y].newline && (x + 1 < a.length || y + 1 < b.length)) {
      result.push({
        oldStart: a[x].start,
        newStart: b[y].start,
        removed: oldLength - a[x].start,
        added: newLength - b[y].start,
      });
      break;
    }
    if (raw(a[x]) !== raw(b[y])) result.push(updatedRow(a[x], b[y], b[0].fields));
    x++;
    y++;
  }
  return result;
}
