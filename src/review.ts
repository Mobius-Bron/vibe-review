import { diffArrays } from 'diff';
import { csvBlocks, type CsvEdit } from './csv';

// null means a missing file. An existing empty file is a real change.
export type Content = string | null;
export interface Block {
  oldStart: number;
  newStart: number;
  removed: number;
  added: number;
  csv?: CsvEdit;
  wholeReason?: string;
}

export function plain(value: Content) {
  return (value ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

export function same(a: Content, b: Content) {
  return a === b || (a !== null && b !== null && plain(a) === plain(b));
}

export function lines(value: Content) {
  // Keep terminators on the lines so a final LF is reviewable.
  return plain(value).match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function blocks(base: Content, current: Content, file = ''): Block[] {
  if (same(base, current)) return [];
  const a = lines(base),
    b = lines(current);
  if (!a.length || !b.length) return [{ oldStart: 0, newStart: 0, removed: a.length, added: b.length }];
  if (/\.csv$/i.test(file)) {
    const csv = csvBlocks(a.join(''), b.join(''), a.length, b.length);
    if (csv) return csv;
  }
  const parts = diffArrays(a, b, { timeout: 75, maxEditLength: 1600 });
  if (!parts)
    return [
      {
        oldStart: 0,
        newStart: 0,
        removed: a.length,
        added: b.length,
        wholeReason: '大范围改写，未能可靠分块',
      },
    ];
  let left = 0,
    right = 0,
    open: Block | undefined;
  const result: Block[] = [];
  for (const part of parts) {
    if (!part.added && !part.removed) {
      open = undefined;
      left += part.count;
      right += part.count;
      continue;
    }
    if (!open) {
      open = { oldStart: left, newStart: right, removed: 0, added: 0 };
      result.push(open);
    }
    if (part.added) {
      open.added += part.count;
      right += part.count;
    } else {
      open.removed += part.count;
      left += part.count;
    }
  }
  return result;
}

function slice(content: Content, start: number, count: number) {
  return lines(content)
    .slice(start, start + count)
    .join('');
}

export function oldLines(base: Content, block: Block) {
  return block.csv?.reject ?? slice(base, block.oldStart, block.removed);
}

// Keep accepted edits on the comparison side. No changes to Git's index.
export function advance(base: Content, current: Content, block?: Block): Content {
  if (!block || base === null || current === null) return current;
  if (block.wholeReason) throw new Error('请使用“确认本文件”处理完整改动。');
  if (block.csv?.column) return withStyle(block.csv.accept!, current);
  const before = lines(base);
  const merged =
    before.slice(0, block.oldStart).join('') +
    (block.csv?.accept ?? slice(current, block.newStart, block.added)) +
    before.slice(block.oldStart + block.removed).join('');
  return withStyle(merged, current);
}

export function withStyle(text: string, sample: Content) {
  const eol = sample?.includes('\r\n') ? '\r\n' : '\n';
  return (sample?.startsWith('\uFEFF') ? '\uFEFF' : '') + text.replace(/\n/g, eol);
}

export function lineOf(block: Block, lineCount: number) {
  return Math.min(block.newStart, lineCount - 1);
}

export function label(block: Block) {
  if (block.wholeReason) return '整文件 · ' + block.wholeReason;
  if (block.csv?.title) return block.csv.title;
  return '+' + block.added + '  −' + block.removed;
}

export interface Anchor {
  id: string;
  text: Content;
  accepted?: boolean;
}
interface Undo {
  key: string;
  previous?: Anchor;
  next: Anchor;
}
export interface ReviewState {
  started: boolean;
  anchors: [string, Anchor][];
  history: Array<Array<{ key: string; previous?: Anchor }>>;
}

export class Session {
  revision = 0;
  readonly anchors = new Map<string, Anchor>();
  private history: Undo[][] = [];
  get canUndo() {
    return this.history.length > 0;
  }
  started = false;

  serialize(): ReviewState {
    return {
      started: this.started,
      anchors: [...this.anchors],
      history: this.history.map((group) => group.map(({ key, previous }) => ({ key, previous }))),
    };
  }

  load(state?: ReviewState) {
    this.reset();
    if (!state) return;
    const scan = new Map(state.anchors);
    this.checkSize(scan);
    this.started = state.started;
    for (const [key, item] of scan) this.anchors.set(key, item);
    for (const group of [...state.history].reverse()) {
      const restored: Undo[] = [];
      for (const { key, previous } of group) {
        const next = scan.get(key);
        if (!next) continue;
        restored.push({ key, previous, next });
        if (previous) scan.set(key, previous);
        else scan.delete(key);
      }
      if (restored.length) this.history.unshift(restored);
    }
  }

  reset() {
    this.revision++;
    this.anchors.clear();
    this.history = [];
    this.started = false;
  }

  start(items: Map<string, Anchor>) {
    this.checkSize(items);
    this.reset();
    for (const [key, item] of items) this.anchors.set(key, item);
    this.started = true;
  }

  forget(key: string) {
    if (!this.anchors.has(key)) return;
    this.revision++;
    this.anchors.delete(key);
    this.history = this.history
      .map((group) => group.filter((x) => x.key !== key))
      .filter((group) => group.length);
  }

  accept(key: string, next: Anchor) {
    this.acceptMany(new Map([[key, next]]));
  }

  acceptMany(items: ReadonlyMap<string, Anchor>) {
    if (!items.size) return;
    const merged = new Map(this.anchors);
    const group: Undo[] = [];
    for (const [key, item] of items) {
      const next = { ...item, accepted: true };
      group.push({ key, previous: this.anchors.get(key), next });
      merged.set(key, next);
    }
    this.checkSize(merged);
    this.revision++;
    for (const { key, next } of group) this.anchors.set(key, next);
    this.history.push(group);
    // Large batches must not multiply the snapshot memory limit by 30.
    let chars = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      for (const entry of this.history[i]) chars += entry.previous?.text?.length ?? 0;
      if (chars > 16 * 1024 * 1024 || this.history.length - i > 30) {
        this.history.splice(0, i + 1);
        break;
      }
    }
  }

  undo() {
    const group = this.history.pop() ?? [];
    if (group.length) this.revision++;
    const restored: string[] = [];
    for (const { key, previous, next } of group) {
      if (this.anchors.get(key) !== next) continue;
      if (previous) this.anchors.set(key, previous);
      else this.anchors.delete(key);
      restored.push(key);
    }
    return restored;
  }

  private checkSize(items: Map<string, Anchor>) {
    let total = 0;
    for (const { text } of items.values()) total += text?.length ?? 0;
    if (total > 16 * 1024 * 1024 || items.size > 500)
      throw new Error('本轮内容超过 16M 字符或 500 个文件。请先在 Git 中整理改动再开始。');
  }
}
