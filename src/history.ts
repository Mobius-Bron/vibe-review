import * as v from 'vscode';
import * as path from 'node:path';
import {
  Archive,
  checkpoint,
  changesSince,
  comparePoints,
  fingerprint,
  retain,
  type Checkpoint,
  type FileVersion,
  type State,
} from './archive';
import { Store, key, type Snapshot, type FileRow } from './store';
import { recover, rejectionPlan, type Plan } from './recovery';
import { readDisk, changed, token } from './git';
import { plain, same, type Content } from './review';
import { countLabel, fileCounts } from './presentation';

export type HistoryNode = { entry: Checkpoint; item?: FileVersion };
const cfg = () => v.workspace.getConfiguration('vibeReview');
const fmt = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false });
const label = (file: string) => v.workspace.asRelativePath(v.Uri.file(file));
export class History implements v.TreeDataProvider<HistoryNode>, v.Disposable {
  private readonly vault: Archive;
  private active = '';
  private state: State = { entries: [] };
  private loaded = Promise.resolve();
  private saved = -1;
  private previous = new Map<string, FileVersion>();
  private timer?: NodeJS.Timeout;
  private cycle = 0;
  private readonly buffers = new Map<string, string>();
  private readonly changed = new v.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: v.TreeView<HistoryNode>;
  constructor(
    context: v.ExtensionContext,
    private readonly store: Store
  ) {
    const root = context.storageUri ?? context.globalStorageUri;
    this.vault = new Archive(path.join(root.fsPath, 'review-data'));
    this.view = v.window.createTreeView('vibeReview.history', {
      treeDataProvider: this,
      showCollapseAll: true,
    });
    context.subscriptions.push(
      this,
      this.view,
      this.changed,
      v.workspace.registerTextDocumentContentProvider('vibe-history', {
        provideTextDocumentContent: (uri) => this.buffers.get(uri.toString()) ?? '',
      }),
      v.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.scheme === 'vibe-history') this.buffers.delete(d.uri.toString());
      })
    );
  }

  sync() {
    const job = this.loaded.then(async () => {
      const scope = this.store.scope();
      if (scope === this.active) return;
      await this.persist();
      const state = await this.vault.read(scope);
      if (scope !== this.store.scope()) return;
      this.store.session.load(state.review);
      this.saved = this.store.session.revision;
      this.active = scope;
      this.state = state;
      this.previous.clear();
      for (const entry of state.entries) {
        if (entry.kind !== 'auto') continue;
        for (const f of entry.point ?? entry.files)
          if (!this.previous.has(f.file) && state.last?.[f.file] === fingerprint(f))
            this.previous.set(f.file, f);
      }
      this.store.invalidate();
      this.changed.fire();
    });
    this.loaded = job.catch(() => {});
    return job;
  }

  async persist(force = false) {
    const session = this.store.session;
    if (!this.active || (!force && this.saved === session.revision)) return;
    this.state.review = session.serialize();
    this.saved = session.revision;
    try {
      await this.vault.write(this.active, this.state);
    } catch (e) {
      this.saved = -1;
      throw e;
    }
  }

  async flush() {
    await this.loaded;
    await this.persist();
    await this.vault.flush();
  }
  async layout() {
    return (await this.vault.read('view-preferences')).layout ?? { tree: false, recent: false };
  }
  async saveLayout(tree: boolean, recent: boolean) {
    await this.vault.write('view-preferences', { entries: [], layout: { tree, recent } });
  }
  dispose() {
    clearTimeout(this.timer);
    this.cycle++;
  }

  schedule() {
    const cycle = ++this.cycle;
    clearTimeout(this.timer);
    const seconds = cfg().get('snapshotDelay', 6);
    if (!cfg().get('autoSnapshots', true) || !this.store.api.repositories.length) return;
    this.timer = setTimeout(
      () => void this.auto(cycle).catch((e) => console.warn('Vibe Review · 自动快照', e)),
      Math.max(1, seconds) * 1000
    );
  }

  private async collect(manual: boolean, cycle?: number) {
    const rows = await this.store.reviewRows(manual ? undefined : this.previous.keys());
    const names = new Set(
      [...rows.values()].filter((r) => r.state !== 'staged' && r.state !== 'conflict').map((r) => key(r.uri))
    );
    const result = new Map<string, FileVersion>();
    const items = [...names];
    if (items.length > 500) throw new Error('修改文件超过 500 个，请先配置忽略规则。');
    const ids = await this.store.indexIds(items);
    const skipped: string[] = [];
    let size = 0;
    for (let i = 0; i < items.length; i += 48) {
      if (cycle !== undefined && cycle !== this.cycle) break;
      const batch = items.slice(i, i + 48);
      const versions = await this.store.indexVersions(
        batch.filter((file) => {
          const row = rows.get(file);
          const id = ids.get(file);
          return (
            this.previous.get(file)?.id !== id &&
            !(!manual && id === 'missing' && row?.fresh && !row.staged && !row.dirty)
          );
        })
      );
      await Promise.all(
        batch.map(async (file) => {
          try {
            const uri = v.Uri.file(file);
            if (this.store.preferences.ignored(uri)) return;
            const repo = this.store.repo(uri);
            const row = rows.get(file);
            const old = this.previous.get(file);
            const id = ids.get(file);
            const base =
              old && old.id === id
                ? { id: old.id, text: old.before }
                : !manual && id === 'missing' && row?.fresh && !row.staged && !row.dirty
                  ? { id: 'missing', text: null }
                  : versions.get(file);
            if (!base || base.id !== id) throw new Error(changed);
            const after = manual
              ? (await this.store.snapshot(uri, false, base)).current
              : await readDisk(repo.rootUri.fsPath, file);
            if (manual && same(base.text, after)) return;
            size += (base.text?.length ?? 0) + (after?.length ?? 0);
            if (size <= 32 * 1024 * 1024) result.set(file, { file, id: base.id, before: base.text, after });
          } catch {
            skipped.push(file);
          }
        })
      );
      if (size > 32 * 1024 * 1024) throw new Error('快照内容超过 32M 字符，请先配置忽略规则。');
    }
    if (manual && skipped.length)
      throw new Error(
        '快照未创建，有 ' +
          skipped.length +
          ' 个文件无法读取，例如 ' +
          label(skipped[0]) +
          '。请先配置忽略规则。'
      );
    return result;
  }

  async auto(cycle = this.cycle) {
    await this.sync();
    const head = this.store.headKey(),
      scope = this.active;
    if (cycle !== this.cycle) return;
    const next = await this.collect(false, cycle);
    if (
      cycle !== this.cycle ||
      scope !== this.store.scope() ||
      head !== this.store.headKey() ||
      scope !== this.active
    )
      return;
    const changedHead = !!this.state.lastHead && this.state.lastHead !== head;
    const files = changesSince(this.previous, next, changedHead).filter(
      (f) => this.state.last?.[f.file] !== fingerprint(f)
    );
    this.previous = new Map([...next].filter(([, f]) => !same(f.before, f.after)));
    const last = Object.fromEntries([...this.previous].map(([name, f]) => [name, fingerprint(f)]));
    const different =
      head !== this.state.lastHead || JSON.stringify(last) !== JSON.stringify(this.state.last);
    this.state.last = last;
    this.state.lastHead = head;
    if (files.length) {
      const entry = checkpoint('auto', '本地修改', '', files);
      entry.point = [...this.previous.values()];
      await this.add(entry);
    } else if (different) await this.persist(true);
  }

  private async add(entry: Checkpoint) {
    if (this.active !== this.store.scope()) throw new Error(changed);
    entry.head = this.store.headKey();
    const old = this.state.entries;
    this.state.entries = retain([entry, ...old], Math.max(1, cfg().get('snapshotLimit', 30)));
    try {
      await this.persist(true);
    } catch (e) {
      this.state.entries = old;
      throw e;
    }
    this.changed.fire();
    return entry;
  }

  async create(title?: string, note?: string) {
    const name =
      title ?? (await v.window.showInputBox({ prompt: '快照名称', value: '手动快照 · ' + fmt(Date.now()) }));
    if (!name?.trim()) return;
    const comment = note ?? (await v.window.showInputBox({ prompt: '备注（可留空，按 Enter 保存）' }));
    if (comment === undefined) return;
    await this.store.refresh();
    await this.sync();
    const head = this.store.headKey(),
      scope = this.active;
    const files = await this.collect(true);
    if (scope !== this.store.scope() || scope !== this.active || head !== this.store.headKey())
      throw new Error(changed);
    const entry = await this.add(checkpoint('manual', name.trim(), comment, [...files.values()]));
    v.window.setStatusBarMessage(
      '$(history) 已保存快照 · ' + entry.title + ' · ' + files.size + ' 个文件',
      4500
    );
    return entry.id;
  }

  getChildren(node?: HistoryNode): HistoryNode[] {
    if (node?.item) return [];
    if (node)
      return node.entry.files
        .filter((f) => !this.store.preferences.ignored(v.Uri.file(f.file)))
        .map((item) => ({ entry: node.entry, item }));
    return this.state.entries.map((entry) => ({ entry }));
  }
  getTreeItem(node: HistoryNode) {
    const { entry, item } = node;
    if (item) {
      const row = new v.TreeItem(path.basename(item.file));
      row.id = entry.id + ':' + item.file;
      row.contextValue = 'checkpointFile';
      row.iconPath = new v.ThemeIcon(
        item.before === null ? 'diff-added' : item.after === null ? 'diff-removed' : 'diff-modified'
      );
      try {
        row.description =
          countLabel([{ stats: fileCounts(item.before, item.after, item.file) }]) + ' · ' + label(item.file);
      } catch {
        row.description = label(item.file);
      }
      row.tooltip = label(item.file) + ' · 查看此批次前后差异';
      row.command = { command: 'vibeReview.snapshotDiff', title: '查看快照差异', arguments: [node] };
      return row;
    }
    const row = new v.TreeItem(
      entry.title,
      entry.files.length ? v.TreeItemCollapsibleState.Collapsed : v.TreeItemCollapsibleState.None
    );
    row.id = entry.id;
    row.contextValue = 'checkpoint';
    row.iconPath = new v.ThemeIcon(
      entry.kind === 'auto' ? 'history' : entry.kind === 'manual' ? 'bookmark' : 'shield'
    );
    row.description = fmt(entry.time) + ' · ' + entry.files.length + ' 个文件';
    row.tooltip = [entry.title, row.description, entry.note].filter(Boolean).join('\n');
    return row;
  }
  summary() {
    return this.state.entries.map(({ id, title, time, kind, files }) => ({
      id,
      title,
      time,
      kind,
      files: files.map((f) => label(f.file)),
    }));
  }

  private async pick(title: string, omit?: string) {
    const items = this.state.entries
      .filter((e) => e.id !== omit)
      .map((entry) => ({ label: entry.title, description: fmt(entry.time), detail: entry.note, entry }));
    if (!items.length) throw new Error('没有可选的历史快照。');
    return (await v.window.showQuickPick(items, { title }))?.entry;
  }
  private async diff(a: Content, b: Content, file: string, title: string) {
    const uri = (value: Content, side: string) => {
      const u = v.Uri.file(file).with({ scheme: 'vibe-history', query: token(value, side, file) });
      this.buffers.set(u.toString(), plain(value));
      return u;
    };
    await v.commands.executeCommand('vscode.diff', uri(a, 'old'), uri(b, 'new'), title, { preview: true });
  }
  private resolve(node: HistoryNode) {
    const entry = this.state.entries.find((e) => e.id === node?.entry?.id);
    if (!entry) throw new Error(changed);
    const item = entry.files.find((f) => f.file === node.item?.file);
    if (node.item && !item) throw new Error(changed);
    return { entry, item };
  }
  async annotate(node: HistoryNode) {
    const { entry } = this.resolve(node);
    const title = await v.window.showInputBox({ prompt: '快照名称', value: entry.title });
    if (!title?.trim()) return;
    const note = await v.window.showInputBox({ prompt: '快照备注', value: entry.note });
    if (note === undefined) return;
    if (this.active !== this.store.scope() || !this.state.entries.includes(entry)) throw new Error(changed);
    entry.title = title.trim();
    entry.note = note;
    await this.persist(true);
    this.changed.fire();
  }
  async open(node: HistoryNode) {
    const { entry, item: f } = this.resolve(node);
    if (!f) return;
    if (this.store.preferences.ignored(v.Uri.file(f.file))) return;
    await this.diff(f.before, f.after, f.file, path.basename(f.file) + ' · ' + entry.title);
  }
  async compare() {
    const a = await this.pick('选择较早的快照');
    if (!a) return;
    const b = await this.pick('选择另一个快照', a.id);
    if (!b) return;
    const choices = comparePoints(a, b)
      .filter((f) => !this.store.preferences.ignored(v.Uri.file(f.file)))
      .map((f) => ({ ...f, label: label(f.file) }));
    if (!choices.length) {
      void v.window.showInformationMessage('所选快照中没有文本差异。');
      return;
    }
    const choice =
      choices.length === 1
        ? choices[0]
        : await v.window.showQuickPick(choices, { title: '选择要比较的文件' });
    if (choice)
      await this.diff(
        choice.before,
        choice.after,
        choice.file,
        a.title + ' ↔ ' + b.title + ' · ' + path.basename(choice.file)
      );
  }

  async restore(node: HistoryNode | undefined, side: 'before' | 'after') {
    const target = node?.entry ? this.resolve(node) : undefined;
    const entry =
      target?.entry ?? (await this.pick(side === 'before' ? '选择要回退的批次' : '选择要恢复的快照'));
    if (!entry) return;
    if (!this.state.entries.includes(entry)) throw new Error(changed);
    const files = target?.item ? [target.item] : [...entry.files];
    if (entry.kind === 'manual' && !target?.item && side === 'after') {
      if (entry.head !== this.store.headKey()) throw new Error('Git 提交已变化，请按文件核对并恢复。');
      await this.store.refresh();
      for (const f of (await this.collect(true)).values())
        if (!files.some((x) => x.file === f.file)) files.push({ ...f, after: f.before });
    }
    const plan: Plan[] = [];
    for (const file of files) {
      const uri = v.Uri.file(file.file);
      const s = await this.store.snapshot(uri, true);
      if (s.id !== file.id) throw new Error(label(file.file) + ' 的 Git 基准已改变，已停止恢复。');
      if (!same(s.current, file[side])) plan.push({ s, desired: file[side] });
    }
    return this.apply(plan, side === 'before' ? '回退到修改前' : '恢复快照');
  }

  async backupFile(s: Snapshot) {
    const file = key(s.uri);
    await this.add(
      checkpoint('backup', '打回前备份 · ' + path.basename(file), '恢复此快照可找回操作前的内容。', [
        { file, id: s.id, before: s.base, after: s.current },
      ])
    );
  }

  async rejectSelected(rows: FileRow[], action = '打回选中改动', expected?: ReadonlyMap<string, string>) {
    const plan = await rejectionPlan(this.store, rows, expected);
    return this.apply(plan, action);
  }

  private async apply(plan: Plan[], action: string) {
    const scope = this.active;
    return recover(
      this.store,
      plan,
      action,
      async (title, detail) =>
        (await v.window.showWarningMessage(title, { modal: true, detail }, action)) === action,
      async (entry) => {
        if (this.active !== scope) throw new Error(changed);
        await this.add(entry);
      }
    );
  }
}
