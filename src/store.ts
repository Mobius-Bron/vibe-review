import * as v from 'vscode';
import { lstat } from 'node:fs/promises';
import { Git, readDisk, token, changed, type LineCounts } from './git';
import { decode, supportsBytes, UnsupportedContent } from './content';
import { fileCounts } from './presentation';
import { Preferences } from './options';
import { Session, type Anchor, type Content, same, withStyle, plain, blocks } from './review';

// Only the public portion of vscode.git API v1 used here.
interface Change {
  readonly uri: v.Uri;
  readonly status: number;
}
const enum GitStatus {
  AddedToIndex = 1,
  DeletedFromIndex = 2,
  Deleted = 6,
  Untracked = 7,
}
export interface Repository {
  rootUri: v.Uri;
  state: {
    workingTreeChanges: readonly Change[];
    untrackedChanges?: readonly Change[];
    indexChanges: readonly Change[];
    mergeChanges: readonly Change[];
    onDidChange: v.Event<void>;
    HEAD?: { commit?: string; name?: string };
  };
  status(): Promise<void>;
}
export interface GitAPI {
  git: { path: string };
  repositories: Repository[];
  onDidOpenRepository: v.Event<Repository>;
  onDidCloseRepository: v.Event<Repository>;
  getRepository(uri: v.Uri): Repository | null;
}
export interface GitExtension {
  getAPI(version: 1): GitAPI;
}

export interface FileRow {
  kind: 'file';
  uri: v.Uri;
  state: 'pending' | 'staged' | 'reviewed' | 'conflict';
  dirty: boolean;
  fresh: boolean;
  missing?: boolean;
  staged?: boolean;
  stats?: LineCounts | null;
  modified?: number;
}

export function key(uri: v.Uri) {
  return uri.fsPath;
}
export function docFor(uri: v.Uri) {
  return v.workspace.textDocuments.find(
    (d) => d.uri.scheme === 'file' && key(d.uri) === key(uri) && !d.isClosed
  );
}

export interface Snapshot {
  uri: v.Uri;
  id: string;
  base: Content;
  current: Content;
  disk: Content;
  stamp: string;
  version?: number;
  dirty: boolean;
  root: string;
}
export function assertFresh(snapshot: Snapshot, expected?: string) {
  const doc = docFor(snapshot.uri);
  if ((expected && expected !== snapshot.stamp) || snapshot.version !== doc?.version)
    throw new Error(changed);
}

export class Store {
  readonly session = new Session();
  readonly preferences = new Preferences();
  private cache = new Map<string, Promise<Anchor>>();
  private savedCounts = new Map<string, LineCounts | null>();
  private readonly touched = new Map<string, number>();
  private readonly mtimes = new Map<string, number>();
  // vscode.git can return a different facade on every getRepository() call.
  // Use one client per working tree for batching and immutable blob caches.
  private readonly clients = new Map<string, Git>();
  private diskText = new Map<string, boolean>();
  private gitText = new Map<string, boolean>();
  touch(uri: v.Uri) {
    this.diskText.delete(key(uri));
    if (uri.scheme === 'file' && !this.preferences.ignored(uri)) this.touched.set(key(uri), Date.now());
  }
  private checkAnchors = false;
  constructor(readonly api: GitAPI) {}

  invalidate() {
    this.diskText = new Map();
    this.gitText = new Map();
    this.mtimes.clear();
    this.cache.clear();
    this.savedCounts = new Map();
    this.checkAnchors = true;
  }

  scope() {
    return JSON.stringify(
      this.api.repositories
        .map((r) => [r.rootUri.fsPath, r.state.HEAD?.name || r.state.HEAD?.commit || 'unborn'])
        .sort()
    );
  }
  headKey() {
    return JSON.stringify(
      this.api.repositories.map((r) => [r.rootUri.fsPath, r.state.HEAD?.commit || '']).sort()
    );
  }
  private grouped(files: Iterable<string>) {
    const repos = new Map<Git, string[]>();
    for (const file of files) {
      const repo = this.api.getRepository(v.Uri.file(file));
      if (!repo) continue;
      const git = this.git(repo);
      if (!repos.has(git)) repos.set(git, []);
      repos.get(git)!.push(file);
    }
    return repos;
  }
  async indexVersions(files: string[]) {
    const out = new Map<string, Anchor>();
    for (const [git, paths] of this.grouped(files)) {
      for (const [file, anchor] of await git.versions(paths)) out.set(file, anchor);
    }
    return out;
  }
  async indexIds(files: string[]) {
    const out = new Map<string, string>();
    for (const [git, paths] of this.grouped(files)) {
      const ids = await git.indexIds(paths);
      paths.forEach((p, i) => out.set(p, ids[i]));
    }
    return out;
  }

  private async validateAnchors(live: ReadonlyMap<string, FileRow>) {
    if (!this.checkAnchors) return;
    this.checkAnchors = false;
    const groups = this.grouped(this.session.anchors.keys());
    for (const [git, files] of groups) {
      const seen = files.map((f) => this.session.anchors.get(f));
      try {
        const ids = await git.indexIds(files);
        const candidates = files.filter(
          (file, i) =>
            ids[i] === seen[i]?.id && !live.has(file) && !this.preferences.ignored(v.Uri.file(file))
        );
        // The Git extension can still be scanning when a persisted session loads.
        // An absent UI row alone is not evidence that the worktree is clean.
        const clean = await git.cleanPaths(candidates);
        files.forEach((file, i) => {
          if (seen[i] !== this.session.anchors.get(file)) return;
          if (ids[i] !== seen[i]?.id || (clean.has(file) && !docFor(v.Uri.file(file))?.isDirty))
            this.session.forget(file);
        });
      } catch {
        this.checkAnchors = true;
      }
    }
  }

  repo(uri: v.Uri) {
    if (uri.scheme !== 'file' || !v.workspace.getWorkspaceFolder(uri))
      throw new Error('请选择工作区中的本地文件。');
    const repo = this.api.getRepository(uri);
    if (!repo || repo.rootUri.scheme !== 'file') throw new Error('请在受信任的 Git 仓库中打开该文件。');
    return repo;
  }

  private git(repo: Repository) {
    const root = repo.rootUri.fsPath;
    let git = this.clients.get(root);
    if (!git || git.executable !== this.api.git.path) {
      git = new Git(this.api.git.path, root);
      this.clients.set(root, git);
    }
    return git;
  }

  async head(uri: v.Uri) {
    const repo = this.repo(uri);
    if (!repo.state.HEAD?.commit) return null;
    return (await this.git(repo).version(key(uri), true)).text;
  }

  async deletedText(uri: v.Uri) {
    const repo = this.repo(uri),
      file = key(uri);
    const index = await this.index(repo, uri, true);
    const anchor = this.session.anchors.get(file);
    const previous = (anchor?.id === index.id ? anchor.text : null) ?? index.text ?? (await this.head(uri));
    if (previous === null) throw new Error('找不到此文件删除前的文本。');
    return plain(previous);
  }

  // The file list measures the whole change from HEAD. Review actions only move the session baseline.
  async countFiles(rows: Map<string, FileRow>, cancelled: () => boolean) {
    const saved = this.savedCounts;
    const tracked = new Map<Git, FileRow[]>(),
      local: FileRow[] = [];
    for (const row of rows.values()) {
      const file = key(row.uri);
      const repo = this.api.getRepository(row.uri);
      if (!repo || row.state === 'conflict') {
        row.stats = null;
        continue;
      }
      if (!row.dirty && saved.has(file)) {
        row.stats = saved.get(file);
        continue;
      }
      if (row.dirty || !repo.state.HEAD?.commit || (row.fresh && !row.staged)) {
        local.push(row);
        continue;
      }
      const git = this.git(repo);
      if (!tracked.has(git)) tracked.set(git, []);
      tracked.get(git)!.push(row);
    }
    const record = (row: FileRow, value: LineCounts | null) => {
      row.stats = value;
      if (!row.dirty && !cancelled()) saved.set(key(row.uri), value);
    };
    for (const [git, batch] of tracked) {
      if (cancelled()) return;
      try {
        const counts = await git.numstat(batch.map((r) => key(r.uri)));
        batch.forEach((row, i) => record(row, counts[i]));
      } catch {
        for (const row of batch) row.stats = null;
      }
    }
    await inBatches(local, async (row) => {
      if (cancelled()) return;
      try {
        const doc = docFor(row.uri);
        const base = row.dirty ? await this.head(row.uri) : null;
        const current = doc?.isDirty
          ? doc.getText()
          : await readDisk(this.repo(row.uri).rootUri.fsPath, key(row.uri));
        if (current?.includes('\0')) throw new Error('二进制文件');
        record(row, fileCounts(base, current, key(row.uri)));
      } catch {
        row.stats = null;
      }
    });
  }

  private index(repo: Repository, uri: v.Uri, fresh: boolean) {
    const file = key(uri);
    if (!fresh && this.cache.has(file)) return this.cache.get(file)!;
    const promise = this.git(repo).version(file);
    if (this.cache.size >= 80) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(file, promise);
    promise.catch(() => {
      if (this.cache.get(file) === promise) this.cache.delete(file);
    });
    return promise;
  }

  async snapshot(uri: v.Uri, fresh = false, version?: Anchor): Promise<Snapshot> {
    if (this.preferences.ignored(uri)) throw new Error('已按忽略规则跳过文件。');
    if (this.gitText.get(key(uri)) === false) throw new UnsupportedContent('该文件不参与文本审查。');
    const repo = this.repo(uri);
    const file = key(uri),
      root = repo.rootUri.fsPath;
    const cached = this.session.anchors.get(file);
    const [git, disk] = await Promise.all([
      version ?? (!fresh && cached ? cached : this.index(repo, uri, fresh)),
      readDisk(root, file),
    ]);
    let anchor = this.session.anchors.get(file);
    if (!fresh && cached !== anchor) return this.snapshot(uri, true);
    if (anchor && anchor.id !== git.id) {
      if (!fresh) return this.snapshot(uri, true);
      this.session.forget(file);
      anchor = undefined;
    }
    const base = anchor ? anchor.text : git.text;
    const doc = docFor(uri);
    let current = disk;
    if (doc?.isDirty) {
      const text = decode(Buffer.from(doc.getText()));
      current = withStyle(
        plain(text),
        text.startsWith('\uFEFF') ? text : (disk?.startsWith('\uFEFF') ? '\uFEFF' : '') + text
      );
    } else if (doc && disk !== null && plain(disk) !== plain(doc.getText())) {
      throw new Error('磁盘与编辑器内容不同，请等待文件重新载入或检查文件编码。');
    }
    return {
      uri,
      id: git.id,
      base,
      current,
      disk,
      version: doc?.version,
      dirty: !!doc?.isDirty,
      root,
      stamp: token(git.id, base, current, disk),
    };
  }

  private rawRows(previous?: Iterable<string>) {
    const result = new Map<string, FileRow>();
    const add = (uri: v.Uri, state: FileRow['state'], fresh = false, missing = false) => {
      if (this.preferences.ignored(uri)) return;
      const file = key(uri),
        prev = result.get(file);
      if (prev?.state === 'conflict') return;
      result.set(file, {
        kind: 'file',
        uri,
        state,
        fresh: prev?.fresh || fresh,
        missing,
        staged: state === 'staged' || prev?.staged,
        dirty: false,
      });
    };
    for (const repo of this.api.repositories) {
      const { indexChanges, workingTreeChanges, untrackedChanges, mergeChanges } = repo.state;
      for (const change of indexChanges)
        add(
          change.uri,
          'staged',
          change.status === GitStatus.AddedToIndex,
          change.status === GitStatus.DeletedFromIndex
        );
      for (const change of workingTreeChanges)
        add(
          change.uri,
          'pending',
          change.status === GitStatus.Untracked,
          change.status === GitStatus.Deleted
        );
      for (const change of untrackedChanges ?? []) add(change.uri, 'pending', true);
      for (const change of mergeChanges) add(change.uri, 'conflict');
    }
    // Review anchors are comparison data, not a source of changed file paths.
    // In particular, a transient untracked file can disappear without any Git event.
    for (const doc of v.workspace.textDocuments) {
      if (doc.uri.scheme !== 'file' || !doc.isDirty || !this.api.getRepository(doc.uri)) continue;
      add(doc.uri, 'pending');
      const row = result.get(key(doc.uri));
      if (row) row.dirty = true;
    }
    // Include files which reverted since the last automatic snapshot, but put
    // them through exactly the same content checks as the live tree.
    if (previous) for (const file of previous) if (!result.has(file)) add(v.Uri.file(file), 'pending');
    return result;
  }

  async reviewRows(previous?: Iterable<string>) {
    const rows = this.rawRows(previous);
    const disk = this.diskText,
      git = this.gitText;
    const tasks = new Map<Git, string[]>();
    const heads = new Set<string>();
    await inBatches([...rows.values()], async (row) => {
      const file = key(row.uri),
        repo = this.api.getRepository(row.uri);
      if (!repo) {
        rows.delete(file);
        return;
      }
      if (!disk.has(file)) {
        try {
          await readDisk(repo.rootUri.fsPath, file);
          disk.set(file, true);
        } catch (e) {
          // A temporary access error must not silently turn into a permanent exclusion.
          if (e instanceof UnsupportedContent) disk.set(file, false);
        }
      }
      const doc = row.dirty ? docFor(row.uri) : undefined;
      if (
        disk.get(file) === false ||
        git.get(file) === false ||
        (doc && !supportsBytes(Buffer.from(doc.getText())))
      ) {
        rows.delete(file);
        return;
      }
      if (!git.has(file)) {
        const client = this.git(repo);
        if (!tasks.has(client)) tasks.set(client, []);
        tasks.get(client)!.push(file);
        if (repo.state.HEAD?.commit && (row.staged || row.state === 'conflict')) heads.add(file);
      }
    });
    for (const [client, files] of tasks) {
      const excluded = await client.excludedFiles(files, heads);
      for (const file of files) {
        git.set(file, !excluded.has(file));
        if (excluded.has(file)) rows.delete(file);
      }
    }
    return rows;
  }

  async rows() {
    const rows = await this.reviewRows();
    await this.validateAnchors(rows);
    const checks = [...rows.values()].filter(
      (r) => r.state !== 'conflict' && (r.dirty || this.session.anchors.has(key(r.uri)))
    );
    await inBatches(checks, async (row) => {
      const file = key(row.uri);
      try {
        const s = await this.snapshot(row.uri);
        row.missing = s.current === null;
        if (!same(s.base, s.current)) row.state = 'pending';
        else if (this.session.anchors.get(file)?.accepted) rows.delete(file);
        else if (this.session.anchors.has(file) || (s.dirty && !same(s.disk, s.current)))
          row.state = 'reviewed';
        else if (this.repo(row.uri).state.indexChanges.some((c) => key(c.uri) === file)) row.state = 'staged';
        else rows.delete(file);
      } catch (e) {
        if (e instanceof UnsupportedContent || (e instanceof Error && e.message.includes('被 Git 忽略')))
          rows.delete(file);
      }
    });
    // Check plain modifications against HEAD before publishing the list. A Git
    // status refresh can report paths for which no line changes remain. Do not
    // remove empty additions/deletions or staged changes cancelled in the worktree.
    const modified = new Map(
      [...rows].filter(
        ([, r]) =>
          r.state !== 'conflict' && !(r.staged && r.state === 'pending') && !r.missing && !r.fresh && !r.dirty
      )
    );
    await this.countFiles(modified, () => false);
    for (const [file, row] of modified) {
      if (row.stats?.added === 0 && row.stats.removed === 0) rows.delete(file);
    }
    for (const file of this.touched.keys()) if (!rows.has(file)) this.touched.delete(file);
    await inBatches([...rows.values()], async (row) => {
      const file = key(row.uri);
      if (row.missing && !this.touched.has(file)) this.touched.set(file, Date.now());
      const mtime =
        this.mtimes.get(file) ??
        (await lstat(file).then(
          (s) => s.mtimeMs,
          () => 0
        ));
      this.mtimes.set(file, mtime);
      row.modified = Math.max(mtime, this.touched.get(file) ?? 0);
    });
    return rows;
  }

  async refresh() {
    await Promise.all(this.api.repositories.map((r) => r.status()));
    this.invalidate();
  }

  // Limit the lifetime of decoded blobs. A failed/missing bulk lookup falls
  // back to the strict single-file reader, never to an empty baseline.
  private async withVersions(files: FileRow[], fn: (row: FileRow, anchor?: Anchor) => Promise<void>) {
    for (let i = 0; i < files.length; i += 48) {
      const batch = files.slice(i, i + 48);
      const versions = await this.indexVersions(batch.map((r) => key(r.uri)));
      await inBatches(batch, (row) => fn(row, versions.get(key(row.uri))));
    }
  }

  // Only compare the selected revisions. Never write files or stage anything here.
  async acceptBatch(rows: FileRow[], expected: ReadonlyMap<string, string> = new Map()) {
    const selected = rows.filter((row) => row.state === 'pending');
    if (selected.length > 500) throw new Error('本次超过 500 个文件，请按分组或路径分批确认。');
    const candidates = new Map<
      string,
      { uri: v.Uri; version?: number; disk: string; anchor: Anchor; previous?: Anchor }
    >();
    const repos = new Map<Git, string[]>();
    const skipped = new Set<string>();
    let chars = 0;
    await this.withVersions(selected, async (row, version) => {
      const file = key(row.uri);
      try {
        const previous = this.session.anchors.get(file);
        if (previous && previous.id !== version?.id) throw new Error(changed);
        const s = await this.snapshot(row.uri, true, version);
        assertFresh(s, expected.get(file));
        if (same(s.base, s.current)) return;
        chars += s.current?.length ?? 0;
        if (chars > 16 * 1024 * 1024) return;
        const repo = this.git(this.repo(row.uri));
        if (!repos.has(repo)) repos.set(repo, []);
        repos.get(repo)!.push(file);
        candidates.set(file, {
          uri: row.uri,
          version: s.version,
          disk: token(s.disk),
          anchor: { id: s.id, text: s.current },
          previous,
        });
      } catch {
        skipped.add(file);
      }
    });
    if (chars > 16 * 1024 * 1024) throw new Error('本次内容超过 16M 字符，未确认任何文件。');
    for (const [repo, files] of repos) {
      const ids = await repo.indexIds(files);
      await inBatches(
        files.map((file, i) => ({ file, id: ids[i] })),
        async ({ file, id }) => {
          const candidate = candidates.get(file)!;
          try {
            if (candidate.anchor.id !== id || candidate.disk !== token(await readDisk(repo.root, file)))
              skipped.add(file);
          } catch {
            skipped.add(file);
          }
        }
      );
    }
    const accepted = new Map<string, Anchor>();
    for (const [file, c] of candidates) {
      if (
        docFor(c.uri)?.version !== c.version ||
        this.session.anchors.get(file) !== c.previous ||
        !this.api.getRepository(c.uri)
      )
        skipped.add(file);
      if (!skipped.has(file)) accepted.set(file, c.anchor);
    }
    this.session.acceptMany(accepted);
    return { accepted: accepted.size, skipped: skipped.size, files: [...accepted.keys()] };
  }

  async start() {
    await this.refresh();
    const files = [...(await this.reviewRows()).values()].filter(
      (x) => x.state === 'pending' || x.state === 'reviewed'
    );
    if (files.length > 500) throw new Error('有超过 500 个改动文件，请先在 Git 中整理改动。');
    const snapshots = new Map<string, Anchor>();
    const skipped: string[] = [];
    let size = 0;
    await this.withVersions(files, async (row, version) => {
      try {
        const s = await this.snapshot(row.uri, true, version);
        assertFresh(s);
        size += s.current?.length ?? 0;
        const file = key(row.uri);
        const accepted = !!this.session.anchors.get(file)?.accepted && same(s.base, s.current);
        if (size <= 16 * 1024 * 1024) snapshots.set(file, { id: s.id, text: s.current, accepted });
      } catch (e) {
        if (e instanceof Error && e.message.includes('被 Git 忽略')) return;
        skipped.push(v.workspace.asRelativePath(row.uri));
      }
    });
    if (size > 16 * 1024 * 1024) throw new Error('本轮快照超过 16M 字符，保留原审查基准。');
    if (skipped.length)
      throw new Error(
        '未开始新一轮，无法读取 ' +
          skipped.length +
          ' 个文件（如 ' +
          skipped[0] +
          '）。请先处理大文件、二进制文件或编码问题。'
      );
    this.session.start(snapshots);
    return snapshots.size;
  }
}

// Reuse the same decision boundaries for lenses, navigation, preview and the
// eventual click. Bound memory even when several large tables are open.
const recentPlans = new Map<string, ReturnType<typeof blocks>>();
export function changes(s: Snapshot) {
  const name = key(s.uri);
  const id = name + '\0' + s.stamp;
  const previous = recentPlans.get(id);
  if (previous) return previous;
  const plan = blocks(s.base, s.current, name);
  if (recentPlans.size >= 4) recentPlans.delete(recentPlans.keys().next().value!);
  recentPlans.set(id, plan);
  return plan;
}

async function inBatches<T>(items: T[], fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 4) await Promise.all(items.slice(i, i + 4).map(fn));
}
