import { decode, UnsupportedContent } from './content';
export { decode } from './content';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Anchor, Content } from './review';

const execute = promisify(execFile);
export const changed = '文件或 Git 暂存区已更新，请重新查看差异后操作。';
export interface LineCounts {
  added: number;
  removed: number;
}

export function parseNumstat(output: string) {
  const counts = new Map<string, LineCounts | null>();
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error('无法解析 Git 行数统计。');
    counts.set(
      match[3],
      match[1] === '-' || match[2] === '-' ? null : { added: Number(match[1]), removed: Number(match[2]) }
    );
  }
  return counts;
}

export function token(...values: (string | null)[]) {
  // Match the v1 JSON representation without building a second copy of the
  // entire file (often repeated as both editor and disk content).
  const hash = createHash('sha256').update('[');
  const span = 256 * 1024;
  for (const [i, value] of values.entries()) {
    if (i) hash.update(',');
    if (value === null || value.length <= span) {
      hash.update(JSON.stringify(value));
      continue;
    }
    hash.update('"');
    for (let start = 0; start < value.length; ) {
      let end = Math.min(start + span, value.length);
      // JSON escapes an unmatched high surrogate. Keep a pair together.
      if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
      hash.update(JSON.stringify(value.slice(start, end)).slice(1, -1));
      start = end;
    }
    hash.update('"');
  }
  return hash.update(']').digest('hex');
}

export function relative(root: string, file: string) {
  const name = path.relative(root, file).split(path.sep).join('/');
  if (!name || path.isAbsolute(name) || /(^|\/)(?:\.git|\.\.)(\/|$)/i.test(name))
    throw new Error('请选择当前 Git 工作区中的文件。');
  return name;
}

export async function readDisk(root: string, file: string): Promise<Content> {
  // Do not follow junctions or symbolic links outside the working tree.
  const name = relative(root, file);
  let cursor = root;
  for (const part of name.split('/')) {
    cursor = path.join(cursor, part);
    const stat = await fs.lstat(cursor).catch(missing);
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new UnsupportedContent('跳过符号链接和目录联接。');
    if (cursor === path.normalize(file)) {
      if (!stat.isFile()) throw new UnsupportedContent('仅支持常规文件。');
    }
  }
  const bytes = await fs.readFile(file).catch(missing);
  return bytes ? decode(bytes) : null;
}

function missing(err: NodeJS.ErrnoException) {
  if (err.code === 'ENOENT') return null;
  throw err;
}

export async function restoreMissing(root: string, file: string, value: string) {
  if ((await readDisk(root, file)) !== null) throw new Error(changed);
  await fs.mkdir(path.dirname(file), { recursive: true });
  if ((await readDisk(root, file)) !== null) throw new Error(changed);
  await fs.writeFile(file, value, { flag: 'wx' });
}

export class Git {
  // Only cache immutable object IDs and their classification, never the file contents.
  private readonly textBlobs = new Map<string, number>();
  constructor(
    readonly executable: string,
    readonly root: string
  ) {}

  private async read(args: string[], input?: string, maxBuffer = Infinity) {
    const flags = args[0] === 'check-ignore' ? [] : ['--literal-pathspecs'];
    const processResult = execute(
      this.executable,
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...flags, ...args],
      {
        cwd: this.root,
        encoding: 'buffer',
        windowsHide: true,
        maxBuffer,
        timeout: args[0] === 'cat-file' || args[0] === 'diff' ? 120000 : 10000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      }
    );
    if (input !== undefined) {
      const stdin = processResult.child.stdin!;
      stdin.on('error', () => {}); // A failed Git process may close its pipe early.
      stdin.end(input);
    }
    return (await processResult).stdout;
  }

  async version(file: string, head = false): Promise<Anchor> {
    const name = relative(this.root, file);
    const raw = await this.read(
      head ? ['ls-tree', '-z', 'HEAD', '--', name] : ['ls-files', '--stage', '-z', '--', name]
    );
    const entries = raw.toString('utf8').split('\0').filter(Boolean);
    if (!entries.length) {
      if (!head && (await this.ignored(name))) throw new Error('该文件被 Git 忽略。');
      return { id: 'missing', text: null };
    }
    const row = entries[0];
    const [mode, second, third] = row.slice(0, row.indexOf('\t')).split(' ');
    const repoName = row.slice(row.indexOf('\t') + 1);
    if (entries.length !== 1 || (!head && third !== '0'))
      throw new Error('存在合并冲突或路径不唯一，请先在源代码管理中处理。');
    if (repoName !== name || !/^100(644|755)$/.test(mode))
      throw new Error('路径大小写、文件类型或子模块不支持逐块操作。');
    const id = head ? third : second;
    if (!/^[0-9a-f]{40,64}$/.test(id)) throw new Error('无法识别 Git 对象。');
    return { id: mode + ' ' + id, text: decode(await this.read(['cat-file', 'blob', id])) };
  }

  // A deleted file has no bytes to inspect on disk. Check the index and, for
  // staged changes, HEAD as well. Use NUL-delimited paths and batched blob reads.
  async excludedFiles(files: string[], checkHead: ReadonlySet<string>, sizes?: Map<string, number>) {
    const paths = new Map(files.map((file) => [relative(this.root, file), file]));
    const excluded = new Set<string>();
    for (const names of this.batches(files)) {
      const attrs = (await this.read(['check-attr', '-z', 'diff', 'filter', 'binary', '--', ...names]))
        .toString('utf8')
        .split('\0');
      for (let i = 0; i + 2 < attrs.length; i += 3) {
        const [name, attr, value] = attrs.slice(i, i + 3);
        if (
          (attr === 'diff' && (value === 'unset' || value === 'binary')) ||
          (attr === 'filter' && value === 'lfs') ||
          (attr === 'binary' && value === 'set')
        )
          excluded.add(paths.get(name)!);
      }
      const candidates = names.filter((n) => !excluded.has(paths.get(n)!));
      if (!candidates.length) continue;
      const head = candidates.filter((n) => checkHead.has(paths.get(n)!));
      const [index, prior] = await Promise.all([
        this.read(['ls-files', '--stage', '-z', '--', ...candidates]),
        head.length ? this.read(['ls-tree', '-z', 'HEAD', '--', ...head]) : Buffer.alloc(0),
      ]);
      const blobs = new Map<string, string[]>();
      for (const raw of [index, prior]) {
        for (const row of raw.toString('utf8').split('\0')) {
          const tab = row.indexOf('\t');
          if (tab < 0) continue;
          const file = paths.get(row.slice(tab + 1));
          if (!file) continue;
          const [mode, second, third] = row.slice(0, tab).split(' ');
          const oid = raw === index ? second : third;
          if (!/^100(644|755)$/.test(mode)) {
            excluded.add(file);
            continue;
          }
          if (!/^[0-9a-f]{40,64}$/.test(oid)) throw new Error('无法识别 Git 对象。');
          if (!blobs.has(oid)) blobs.set(oid, []);
          blobs.get(oid)!.push(file);
        }
      }
      const unknown = [...blobs.keys()].filter((id) => !this.textBlobs.has(id));
      if (unknown.length) await this.classifyBlobs(unknown);
      for (const [oid, owners] of blobs) {
        const bytes = this.textBlobs.get(oid)!;
        for (const file of owners) {
          if (bytes < 0) excluded.add(file);
          else if (sizes) sizes.set(file, Math.max(sizes.get(file) ?? 0, bytes));
        }
      }
      if (this.textBlobs.size > 10000) this.textBlobs.clear();
    }
    return excluded;
  }

  // Read the same index versions used by version(), without starting two Git
  // processes per file. Missing entries still have to pass check-ignore.
  async versions(files: string[]) {
    const result = new Map<string, Anchor>();
    const ids = await this.indexIds(files);
    const missing = new Map<string, string>();
    const owners = new Map<string, number[]>();
    for (const [i, id] of ids.entries()) {
      if (id === 'missing') missing.set('./' + relative(this.root, files[i]), files[i]);
      const match = /^100(?:644|755) ([0-9a-f]{40,64})$/.exec(id);
      if (!match) continue;
      const oid = match[1];
      if (!owners.has(oid)) owners.set(oid, []);
      owners.get(oid)!.push(i);
    }
    if (missing.size) {
      const ignored = await this.read(
        ['check-ignore', '-z', '--stdin'],
        [...missing.keys()].join('\0') + '\0'
      ).catch((err) => {
        if (err.code === 1) return Buffer.alloc(0);
        throw err;
      });
      for (const name of ignored.toString('utf8').split('\0')) {
        if (name && !missing.delete(name)) throw new Error('无法核对 Git 忽略规则。');
      }
      for (const file of missing.values()) result.set(file, { id: 'missing', text: null });
    }
    if (owners.size)
      await this.classifyBlobs([...owners.keys()], (oid, text) => {
        for (const i of owners.get(oid)!) result.set(files[i], { id: ids[i], text });
      });
    return result;
  }

  private async classifyBlobs(ids: string[], visit?: (id: string, text: string) => void) {
    // Size the Git batches before requesting the actual blob contents.
    const info = (await this.read(['cat-file', '--batch-check'], ids.join('\n') + '\n'))
      .toString('ascii')
      .split('\n');
    let batch: string[] = [],
      size = 0;
    const flush = async () => {
      if (!batch.length) return;
      const bytes = await this.read(
        ['cat-file', '--batch'],
        batch.join('\n') + '\n',
        size + batch.length * 128
      );
      let pos = 0;
      for (const oid of batch) {
        const end = bytes.indexOf(10, pos);
        const [id, type, n] = bytes.toString('ascii', pos, end).split(' ');
        if (end < pos || id !== oid || type !== 'blob' || !/^\d+$/.test(n))
          throw new Error('无法读取 Git 文本版本。');
        const next = end + 1 + Number(n);
        if (bytes[next] !== 10) throw new Error('Git 数据不完整。');
        const data = bytes.subarray(end + 1, next);
        try {
          const text = decode(data);
          this.textBlobs.set(oid, data.length);
          visit?.(oid, text);
        } catch (e) {
          if (!(e instanceof UnsupportedContent)) throw e;
          this.textBlobs.set(oid, -1);
        }
        pos = next + 1;
      }
      batch = [];
      size = 0;
    };
    for (const [i, oid] of ids.entries()) {
      const [id, type, n] = (info[i] ?? '').split(' ');
      if (id !== oid || type !== 'blob' || !/^\d+$/.test(n)) throw new Error('无法读取 Git 文件大小。');
      // This is a batching target, never a file eligibility limit. A larger
      // blob occupies one batch of its own, including deleted files.
      if (size + Number(n) > 4 * 1024 * 1024) await flush();
      batch.push(oid);
      size += Number(n);
    }
    await flush();
  }

  // Request literal paths in bounded batches. --no-renames keeps each -z record self-contained.
  async numstat(files: string[]) {
    const result = new Map<string, LineCounts | null>();
    for (const batch of this.batches(files)) {
      const raw = await this.read([
        'diff',
        '--numstat',
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--ignore-cr-at-eol',
        'HEAD',
        '--',
        ...batch,
      ]);
      const counts = parseNumstat(raw.toString('utf8'));
      for (const name of batch)
        result.set(name, counts.has(name) ? counts.get(name)! : { added: 0, removed: 0 });
    }
    return files.map((file) => result.get(relative(this.root, file))!);
  }

  private *batches(files: string[]) {
    let names: string[] = [],
      len = 0;
    for (const file of files) {
      const name = relative(this.root, file);
      if (names.length && len + name.length > 12000) {
        yield names;
        names = [];
        len = 0;
      }
      names.push(name);
      len += name.length + 3;
    }
    if (names.length) yield names;
  }

  // Revalidate one round in batches instead of launching two Git processes per file.
  async cleanPaths(files: string[]) {
    const dirty = new Set<string>();
    for (const names of this.batches(files)) {
      const result = await this.read([
        'status',
        '--porcelain=v1',
        '--no-renames',
        '-z',
        '--untracked-files=all',
        '--',
        ...names,
      ]);
      for (const row of result.toString('utf8').split('\0')) if (row) dirty.add(row.slice(3));
    }
    return new Set(files.filter((file) => !dirty.has(relative(this.root, file))));
  }

  async indexIds(files: string[]) {
    const ids = new Map<string, string>();
    for (const names of this.batches(files)) {
      const data = await this.read(['ls-files', '--stage', '-z', '--', ...names]);
      for (const row of data.toString('utf8').split('\0')) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        const [mode, oid, stage] = row.slice(0, tab).split(' ');
        ids.set(row.slice(tab + 1), stage === '0' ? mode + ' ' + oid : 'conflict');
      }
    }
    return files.map((file) => ids.get(relative(this.root, file)) ?? 'missing');
  }

  private async ignored(name: string) {
    try {
      await this.read(['check-ignore', '-q', '--', './' + name]);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 1) return false;
      throw err;
    }
  }
}
