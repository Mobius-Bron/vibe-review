import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Anchor, Content } from './review';

const execute = promisify(execFile);
const limit = 1024 * 1024;
export const changed = '文件或 Git 暂存区已更新，请重新查看差异后操作。';
export const tooLarge = '文件超过 1 MiB，请使用 VS Code 源代码管理查看。';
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

export function decode(data: Buffer) {
  if (data.length > limit) throw new Error(tooLarge);
  if (data.includes(0) || !isUtf8(data)) throw new Error('仅支持 UTF-8 文本，已跳过二进制文件或其他编码。');
  const value = data.toString('utf8');
  if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(value))
    throw new Error('Git LFS 指针不参与文本审查。');
  if (/\r(?!\n)/.test(value)) throw new Error('不支持单独使用 CR 换行的文件。');
  return value;
}

export function token(...values: (string | null)[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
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
    if (stat.isSymbolicLink()) throw new Error('跳过符号链接和目录联接。');
    if (cursor === path.normalize(file)) {
      if (!stat.isFile()) throw new Error('仅支持常规文件。');
      if (stat.size > limit) throw new Error(tooLarge);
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
  constructor(
    readonly executable: string,
    readonly root: string
  ) {}

  private async read(args: string[]) {
    try {
      const flags = args[0] === 'check-ignore' ? [] : ['--literal-pathspecs'];
      const { stdout } = await execute(
        this.executable,
        ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...flags, ...args],
        {
          cwd: this.root,
          encoding: 'buffer',
          windowsHide: true,
          maxBuffer: limit + 1,
          timeout: 10000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
        }
      );
      return stdout;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        throw new Error(tooLarge);
      throw e;
    }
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
