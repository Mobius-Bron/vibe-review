import { diffArrays } from 'diff';

// null means a missing file. An existing empty file is a real change.
export type Content = string | null;
export interface Block {
  oldStart: number;
  newStart: number;
  removed: number;
  added: number;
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

export function blocks(base: Content, current: Content): Block[] {
  if (same(base, current)) return [];
  const a = lines(base),
    b = lines(current);
  if (!a.length || !b.length) return [{ oldStart: 0, newStart: 0, removed: a.length, added: b.length }];
  const parts = diffArrays(a, b, { timeout: 75, maxEditLength: 1600 });
  // Never turn a timeout into a single, deceptively small-looking operation.
  if (!parts) throw new Error('改动过大，无法安全分块。请用“查看与上次提交的完整差异”。');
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
  return slice(base, block.oldStart, block.removed);
}

// Keep accepted edits on the comparison side. No changes to Git's index.
export function advance(base: Content, current: Content, block?: Block): Content {
  if (!block || base === null || current === null) return current;
  const before = lines(base);
  const merged =
    before.slice(0, block.oldStart).join('') +
    slice(current, block.newStart, block.added) +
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
  return '+' + block.added + '  −' + block.removed;
}

export interface Anchor {
  id: string;
  text: Content;
}
interface Undo {
  key: string;
  previous?: Anchor;
  next: Anchor;
}

export class Session {
  readonly anchors = new Map<string, Anchor>();
  private history: Undo[] = [];
  started = false;

  reset() {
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
    this.anchors.delete(key);
    this.history = this.history.filter((x) => x.key !== key);
  }

  accept(key: string, next: Anchor) {
    this.checkSize(new Map(this.anchors).set(key, next));
    this.history.push({ key, previous: this.anchors.get(key), next });
    if (this.history.length > 30) this.history.shift();
    this.anchors.set(key, next);
  }

  undo() {
    const last = this.history.pop();
    if (!last || this.anchors.get(last.key) !== last.next) return;
    if (last.previous) this.anchors.set(last.key, last.previous);
    else this.anchors.delete(last.key);
    return last.key;
  }

  private checkSize(items: Map<string, Anchor>) {
    let total = 0;
    for (const { text } of items.values()) total += text?.length ?? 0;
    if (total > 16 * 1024 * 1024 || items.size > 500)
      throw new Error('本轮内容超过 16M 字符或 500 个文件。请先在 Git 中整理改动再开始。');
  }
}
