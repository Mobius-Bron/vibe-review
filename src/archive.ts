import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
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
const pack = promisify(gzip),
  unpack = promisify(gunzip);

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
  let size = 0;
  return entries.slice(0, limit).filter((entry) => {
    const cost = [...entry.files, ...(entry.point ?? [])].reduce(
      (sum, f) => sum + (f.before?.length ?? 0) + (f.after?.length ?? 0),
      0
    );
    if (size + cost > 64 * 1024 * 1024) return false;
    size += cost;
    return true;
  });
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
      const data = JSON.parse(
        (await unpack(await fs.readFile(file), { maxOutputLength: 420 * 1024 * 1024 })).toString('utf8')
      );
      if (data.schema !== 1 || !Array.isArray(data.entries)) throw new Error('未知的历史格式');
      return data;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
      throw new Error('无法读取本地审查记录，已保留原文件。' + String(e));
    }
  }
  async write(scope: string, state: State) {
    const payload = JSON.stringify({ ...state, schema: 1 });
    const file = this.name(scope);
    const next = this.writing.then(async () => {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temp, await pack(payload, { level: 3 }), { flag: 'wx', mode: 0o600 });
      try {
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
  if (
    files.length > 500 ||
    files.reduce((n, f) => n + (f.before?.length ?? 0) + (f.after?.length ?? 0), 0) > 32 * 1024 * 1024
  )
    throw new Error('快照超过 500 个文件或 32M 字符。请先缩小范围。');
  return { id: randomUUID(), time: Date.now(), kind, title, note, files };
}
