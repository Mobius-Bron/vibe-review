import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { token } from './git';
import { type Content, type ReviewState, same } from './review';

export interface FileVersion {
  file: string;
  id: string;
  before: Content;
  after: Content;
}
export interface Checkpoint {
  id: string;
  time: number;
  kind: 'auto' | 'manual' | 'backup';
  title: string;
  note: string;
  files: FileVersion[];
  head?: string;
  point?: FileVersion[];
}
export interface State {
  review?: ReviewState;
  entries: Checkpoint[];
  last?: Record<string, string>;
  lastHead?: string;
  layout?: { tree: boolean; recent: boolean };
}

export function fingerprint(file: FileVersion) {
  return token(file.id, file.after);
}

export function changesSince(
  previous: Map<string, FileVersion>,
  next: Map<string, FileVersion>,
  headChanged: boolean
) {
  const result: FileVersion[] = [];
  // A checkout, pull or commit changes the baseline itself. Never attribute this to a writer.
  for (const [name, current] of next) {
    const old = previous.get(name);
    if (old && same(old.after, current.after)) continue;
    if ((headChanged || (old && old.id !== current.id)) && same(current.before, current.after)) continue;
    const before = old?.id === current.id ? old.after : current.before;
    if (!same(before, current.after)) result.push({ ...current, before });
  }
  return result;
}

export function retain(entries: Checkpoint[], limit: number) {
  // The newest entry can be a mandatory pre-rejection backup. Never silently
  // discard it because a single change exceeds a history budget.
  return entries.slice(0, Math.max(1, limit));
}

export function comparePoints(a: Checkpoint, b: Checkpoint) {
  const left = new Map((a.point ?? a.files).map((f) => [f.file, f]));
  const right = new Map((b.point ?? b.files).map((f) => [f.file, f]));
  return Array.from(new Set([...left.keys(), ...right.keys()]), (file) => {
    const one = left.get(file),
      two = right.get(file);
    return { file, before: one ? one.after : two!.before, after: two ? two.after : one!.before };
  }).filter((x) => !same(x.before, x.after));
}

const textField = (key: string) => key === 'text' || key === 'before' || key === 'after';

// Freeze metadata before queueing the write. A snapshot, its cumulative point,
// the review baseline and undo can all refer to the same large text. Store it
// once and stream JSON lines, even if the combined data exceeds one JS string.
function encode(state: State) {
  const texts = new Map<string, number>();
  const header = JSON.stringify({ ...state, schema: 2 }, (key, value) => {
    if (!textField(key) || typeof value !== 'string') return value;
    let id = texts.get(value);
    if (id === undefined) {
      id = texts.size;
      texts.set(value, id);
    }
    return id;
  });
  return function* records() {
    yield header + '\n';
    const chunk = 256 * 1024;
    let pending = '';
    for (const [value, id] of texts) {
      // JSON escaping preserves lone surrogates at a chunk boundary.
      for (let pos = 0; pos < value.length || pos === 0; pos += chunk) {
        pending += JSON.stringify([id, value.slice(pos, pos + chunk)]) + '\n';
        if (pending.length >= chunk) {
          yield pending;
          pending = '';
        }
      }
    }
    if (pending) yield pending;
  };
}

async function decodeArchive(file: string): Promise<State> {
  let header: string | undefined;
  const texts: string[] = [];
  const gunzip = createGunzip();
  gunzip.setEncoding('utf8');
  await pipeline(createReadStream(file), gunzip, async (stream) => {
    const fragments: string[] = [];
    for await (const chunk of stream) {
      const pieces = String(chunk).split('\n');
      for (const piece of pieces.slice(0, -1)) {
        fragments.push(piece);
        const line = fragments.join('');
        fragments.length = 0;
        if (header === undefined) {
          header = line;
          continue;
        }
        const [id, part] = JSON.parse(line);
        if (!Number.isInteger(id) || id < 0 || id > texts.length || typeof part !== 'string')
          throw new Error('无效的审查文本');
        texts[id] = (texts[id] ?? '') + part;
      }
      fragments.push(pieces[pieces.length - 1]);
    }
    // v1 was a single JSON document without a trailing newline.
    const pending = fragments.join('');
    if (header === undefined) header = pending;
    else if (pending) throw new Error('审查记录不完整');
  });
  const data = JSON.parse(header!, (key, value) => {
    if (!textField(key) || typeof value !== 'number') return value;
    if (typeof texts[value] !== 'string') throw new Error('缺少审查文本');
    return texts[value];
  });
  if (![1, 2].includes(data.schema) || !Array.isArray(data.entries)) throw new Error('未知的历史格式');
  return data;
}

export class Archive {
  private writing = Promise.resolve();
  constructor(readonly dir: string) {}
  private name(scope: string) {
    return path.join(this.dir, token(scope) + '.json.gz');
  }
  async read(scope: string): Promise<State> {
    await this.writing;
    const file = this.name(scope);
    try {
      return await decodeArchive(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
      throw new Error('无法读取本地审查记录，已保留原文件。' + String(e));
    }
  }
  async write(scope: string, state: State) {
    const records = encode(state);
    const file = this.name(scope);
    const next = this.writing.then(async () => {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await pipeline(
          records(),
          createGzip({ level: 3 }),
          createWriteStream(temp, { flags: 'wx', mode: 0o600 })
        );
        await fs.rename(temp, file);
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
    });
    this.writing = next.catch(() => {});
    return next;
  }
  flush() {
    return this.writing;
  }
}

export function checkpoint(
  kind: Checkpoint['kind'],
  title: string,
  note: string,
  files: FileVersion[]
): Checkpoint {
  if (!files.length && kind !== 'manual') throw new Error('没有可记录的文本文件。');
  return { id: randomUUID(), time: Date.now(), kind, title, note, files };
}
