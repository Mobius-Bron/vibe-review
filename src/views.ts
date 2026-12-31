import * as path from 'node:path';
import * as v from 'vscode';
import { changes, key, docFor, Store, type FileRow, type Snapshot } from './store';
import { label, lineOf, plain, type Block } from './review';
import { countLabel } from './presentation';
import { groupFiles, type ChangeKind } from './groups';
import { inlineScheme } from './inline';

const scheme = 'vibe-review';
export function virtual(uri: v.Uri, role: string) {
  return uri.with({ scheme, query: role });
}
function fileUri(uri: v.Uri) {
  return uri.with({ scheme: 'file', query: '' });
}
export function activeReview() {
  const tab = v.window.tabGroups.activeTabGroup.activeTab?.input;
  if (tab instanceof v.TabInputTextDiff && tab.original.scheme === scheme && tab.original.query === 'base')
    return fileUri(tab.original);
}
export function currentFile(uri?: v.Uri) {
  const target = uri ?? activeReview() ?? v.window.activeTextEditor?.document.uri;
  if (!target) throw new Error('请先打开要审查的文件。');
  return target.scheme === scheme || target.scheme === inlineScheme ? fileUri(target) : target;
}

export interface Target {
  uri: v.Uri;
  stamp: string;
  index: number;
}
interface Hunk extends Target {
  kind: 'hunk';
  block: Block;
  line: number;
}
interface Group {
  kind: 'group';
  category: ChangeKind;
  icon: string;
  color: string;
  pending: number;
  label: string;
  files: FileRow[];
}
interface Info {
  kind: 'info';
  message: string;
}
interface Directory {
  kind: 'directory';
  name: string;
  path: string;
  files: FileRow[];
  children: (FileRow | Directory)[];
}
interface Summary {
  kind: 'summary';
  total: number;
  pending: number;
}
export type ReviewNode = FileRow | Hunk | Group | Info | Summary | Directory;

function action(name: string, title: string, ...args: unknown[]): v.Command {
  return { command: 'vibeReview.' + name, title, arguments: args };
}
function description(file: FileRow) {
  const folder = path.dirname(v.workspace.asRelativePath(file.uri, true));
  return [
    countLabel([file]),
    file.dirty ? '未保存' : '',
    file.state === 'staged'
      ? '已暂存'
      : file.state === 'reviewed'
        ? '已保留'
        : file.staged && file.state === 'pending'
          ? '含暂存'
          : '',
    folder === '.' ? '' : folder,
  ]
    .filter(Boolean)
    .join(' · ');
}

export class ReviewTree implements v.TreeDataProvider<ReviewNode> {
  readonly didChange = new v.EventEmitter<void>();
  readonly onDidChangeTreeData = this.didChange.event;
  rows = new Map<string, FileRow>();
  onlyPending = false;
  private groups: Group[] = [];
  readonly selected = new Set<string>();
  private parents = new Map<ReviewNode, ReviewNode>();
  private roots: (Directory | FileRow)[] = [];
  treeLayout = false;
  recent = false;
  get visibleFiles() {
    return [...this.rows.values()].filter((f) => !this.onlyPending || f.state === 'pending');
  }
  pendingOrder() {
    const files: FileRow[] = [];
    const visit = (node: FileRow | Directory) => {
      if (node.kind === 'directory') node.children.forEach(visit);
      else if (node.state === 'pending') files.push(node);
    };
    if (this.treeLayout) this.roots.forEach(visit);
    else for (const group of this.groups) group.files.forEach(visit);
    return files;
  }
  get chosen() {
    return [...this.rows.values()].filter((f) => f.state === 'pending' && this.selected.has(key(f.uri)));
  }

  check(nodes: readonly ReviewNode[], checked: boolean) {
    for (const node of nodes) {
      const files =
        node.kind === 'summary'
          ? this.visibleFiles
          : node.kind === 'file'
            ? [node]
            : 'files' in node
              ? node.files
              : [];
      for (const row of files) {
        if (this.rows.get(key(row.uri))?.state !== 'pending') continue;
        if (checked) this.selected.add(key(row.uri));
        else this.selected.delete(key(row.uri));
      }
    }
  }
  private checkbox(item: v.TreeItem, files: FileRow[]) {
    const pending = files.filter((f) => f.state === 'pending');
    if (!pending.length) return;
    const selected = pending.filter((f) => this.selected.has(key(f.uri))).length;
    const all = selected === pending.length;
    const scope = files.length === 1 ? path.basename(key(files[0].uri)) : pending.length + ' 个待审文件';
    const tooltip = (all ? '取消勾选 ' : '勾选 ') + scope + '（已选 ' + selected + '）';
    item.checkboxState = {
      state: all ? v.TreeItemCheckboxState.Checked : v.TreeItemCheckboxState.Unchecked,
      tooltip,
      accessibilityInformation: { label: tooltip },
    };
  }

  private directories(files: FileRow[]) {
    this.roots = [];
    this.parents.clear();
    const dirs = new Map<string, Directory>();
    for (const file of files) {
      let children = this.roots,
        parent: Directory | undefined,
        full = '';
      const parts = v.workspace.asRelativePath(file.uri).split(/[\\/]/);
      parts.pop();
      for (const name of parts) {
        full += '/' + name;
        let dir = dirs.get(full);
        if (!dir) {
          dir = { kind: 'directory', name, path: full, files: [], children: [] };
          dirs.set(full, dir);
          children.push(dir);
          if (parent) this.parents.set(dir, parent);
        }
        dir.files.push(file);
        parent = dir;
        children = dir.children;
      }
      children.push(file);
      if (parent) this.parents.set(file, parent);
    }
    if (!this.recent) {
      const sort = (a: Directory | FileRow, b: Directory | FileRow) =>
        Number(a.kind === 'file') - Number(b.kind === 'file') ||
        (a.kind === 'directory' ? a.name : path.basename(key(a.uri))).localeCompare(
          b.kind === 'directory' ? b.name : path.basename(key(b.uri))
        );
      this.roots.sort(sort);
      for (const dir of dirs.values()) dir.children.sort(sort);
    }
  }
  constructor(readonly store: Store) {}

  // The Explorer list has leaf files, so normal clicks always open a source editor.
  readonly explorerProvider: v.TreeDataProvider<ReviewNode> = {
    onDidChangeTreeData: this.onDidChangeTreeData,
    getTreeItem: (node) => {
      const item = this.getTreeItem(node);
      if (node.kind === 'file') {
        item.collapsibleState = v.TreeItemCollapsibleState.None;
        item.contextValue =
          node.state === 'pending'
            ? 'sourcePending'
            : node.state === 'reviewed' && this.store.session.anchors.has(key(node.uri))
              ? 'sourceHeld'
              : 'sourceFile';
      }
      return item;
    },
    getChildren: (node) => (node?.kind === 'file' ? [] : this.getChildren(node)),
    getParent: (node) => this.getParent(node),
  };

  setRows(rows: Map<string, FileRow>) {
    for (const file of this.selected) if (rows.get(file)?.state !== 'pending') this.selected.delete(file);
    const files = [...rows.values()].sort(
      (a, b) =>
        (this.recent ? (b.modified ?? 0) - (a.modified ?? 0) : 0) ||
        Number(b.state === 'pending') - Number(a.state === 'pending') ||
        Number(b.dirty) - Number(a.dirty) ||
        path.basename(key(a.uri)).localeCompare(path.basename(key(b.uri)), undefined, { numeric: true }) ||
        key(a.uri).localeCompare(key(b.uri))
    );
    this.rows = new Map(files.map((f) => [key(f.uri), f]));
    this.directories(this.treeLayout ? this.visibleFiles : []);
    this.groups = groupFiles(files, this.onlyPending).map(({ kind, ...group }) => ({
      ...group,
      kind: 'group',
      category: kind,
    }));
    this.didChange.fire();
  }

  getParent(node: ReviewNode) {
    if (node.kind === 'hunk') return this.rows.get(key(node.uri));
    if (this.treeLayout) return this.parents.get(node);
    if (node.kind === 'file') return this.groups.find((g) => g.files.includes(node));
    return undefined;
  }

  getTreeItem(node: ReviewNode): v.TreeItem {
    if (node.kind === 'directory') {
      const item = new v.TreeItem(node.name, v.TreeItemCollapsibleState.Expanded);
      item.id = 'dir:' + node.path;
      item.iconPath = v.ThemeIcon.Folder;
      item.description = node.files.length + ' 文件 · ' + countLabel(node.files);
      if (node.files.some((f) => f.state === 'pending')) item.contextValue = 'pendingGroup';
      this.checkbox(item, node.files);
      return item;
    }
    if (node.kind === 'summary') {
      const item = new v.TreeItem('改动总览');
      item.id = 'overview';
      const visible = this.groups.flatMap((g) => g.files);
      this.checkbox(item, visible);
      item.description = countLabel(visible) + ' · ' + visible.length + ' 文件';
      item.iconPath = new v.ThemeIcon('diff-multiple', new v.ThemeColor('textLink.foreground'));
      item.command = action('overview', '打开改动总览');
      item.tooltip =
        node.total +
        ' 个文件 · ' +
        node.pending +
        ' 待审\n勾选左侧复选框全选或取消全选待审文件，点击文字打开总览。';
      return item;
    }
    if (node.kind === 'group') {
      const item = new v.TreeItem(
        node.label + ' (' + node.files.length + ')',
        v.TreeItemCollapsibleState.Expanded
      );
      item.id = 'group:' + node.category;
      this.checkbox(item, node.files);
      if (node.pending) item.contextValue = 'pendingGroup';
      item.description = countLabel(node.files);
      item.iconPath = new v.ThemeIcon(node.icon, new v.ThemeColor(node.color));
      item.tooltip =
        node.label +
        ' · ' +
        node.files.length +
        ' 个文件 · ' +
        node.pending +
        ' 待审\n' +
        countLabel(node.files);
      return item;
    }
    if (node.kind === 'info') {
      const item = new v.TreeItem(node.message);
      item.tooltip = node.message;
      item.iconPath = new v.ThemeIcon('info');
      return item;
    }
    if (node.kind === 'hunk') {
      const item = new v.TreeItem('第 ' + node.line + ' 行');
      item.id = 'hunk:' + key(node.uri) + ':' + node.index;
      item.iconPath = new v.ThemeIcon(
        node.block.added ? (node.block.removed ? 'diff-modified' : 'diff-added') : 'diff-removed'
      );
      item.description = label(node.block);
      item.contextValue = 'hunk';
      item.command = action('source', '定位到源文件', node.uri, node.line - 1);
      return item;
    }
    const pending = node.state === 'pending';
    const item = new v.TreeItem(
      node.uri,
      pending ? v.TreeItemCollapsibleState.Collapsed : v.TreeItemCollapsibleState.None
    );
    item.id = 'file:' + key(node.uri);
    this.checkbox(item, [node]);
    item.description =
      (this.treeLayout ? (node.missing ? 'D ' : node.fresh ? 'A ' : 'M ') : '') + description(node);
    item.contextValue = node.state + (node.missing ? 'Deleted' : '');
    item.iconPath = v.ThemeIcon.File;
    item.tooltip =
      v.workspace.asRelativePath(node.uri, true) +
      '\n' +
      (node.stats
        ? '相对 HEAD · 新增 ' + node.stats.added + ' 行，删除 ' + node.stats.removed + ' 行'
        : countLabel([node])) +
      '\n' +
      (node.missing ? '查看删除前的只读内容' : '打开源文件') +
      (node.state === 'reviewed' ? '\n本轮开始前的改动已受保护。可右键选择“重新审查此文件”。' : '');
    item.command = action('source', '打开文件', node.uri);
    return item;
  }

  async getChildren(node?: ReviewNode): Promise<ReviewNode[]> {
    if (!node) {
      if (!this.rows.size) return [];
      const pending = this.groups.reduce((sum, g) => sum + g.pending, 0);
      const summary: Summary = { kind: 'summary', total: this.rows.size, pending };
      if (this.onlyPending && !pending)
        return [summary, { kind: 'info', message: '待审已清空，点击上方筛选按钮显示全部文件。' }];
      return [summary, ...(this.treeLayout ? this.roots : this.groups)];
    }
    if (node.kind === 'directory') return node.children;
    if (node.kind === 'group') return node.files;
    if (node.kind !== 'file' || node.state !== 'pending') return [];
    try {
      const s = await this.store.snapshot(node.uri);
      const lineCount = plain(s.current).split('\n').length;
      const parts = changes(s);
      if (parts[0]?.wholeReason)
        return [{ kind: 'info', message: parts[0].wholeReason + '，请按整文件处理。' }];
      if (!parts.length)
        return [{ kind: 'info', message: '无待审文本差异（可能只更改了文件属性或换行符）。' }];
      return parts.map((block, index) => ({
        kind: 'hunk',
        uri: node.uri,
        block,
        index,
        stamp: s.stamp,
        line: lineOf(block, lineCount) + 1,
      }));
    } catch (e) {
      return [{ kind: 'info', message: (e as Error).message }];
    }
  }
}

export class Editors implements v.CodeLensProvider, v.TextDocumentContentProvider {
  readonly lenses = new v.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lenses.event;
  readonly updated = new v.EventEmitter<v.Uri>();
  readonly onDidChange = this.updated.event;
  private readonly buffers = new Map<string, string>();
  readonly stamps = new Map<string, string>();
  constructor(
    readonly store: Store,
    readonly tree: ReviewTree
  ) {}

  install(context: v.ExtensionContext) {
    context.subscriptions.push(
      this.lenses,
      this.updated,
      v.workspace.registerTextDocumentContentProvider(scheme, this),
      v.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme }], this),
      v.workspace.onDidCloseTextDocument((doc) => {
        if (doc.uri.scheme !== scheme) return;
        this.buffers.delete(doc.uri.toString());
        if (doc.uri.query === 'base') this.stamps.delete(key(fileUri(doc.uri)));
      })
    );
  }

  private put(uri: v.Uri, text: string) {
    const name = uri.toString();
    if (this.buffers.get(name) === text) return;
    this.buffers.set(name, text);
    this.updated.fire(uri);
  }

  async provideTextDocumentContent(uri: v.Uri) {
    const saved = this.buffers.get(uri.toString());
    if (saved !== undefined) return saved;
    if (uri.query === 'empty') return '';
    const file = fileUri(uri);
    if (uri.query === 'deleted') return this.store.deletedText(file);
    if (uri.query === 'head') return plain(await this.store.head(file));
    const s = await this.store.snapshot(file);
    return plain(uri.query === 'base' ? s.base : s.current);
  }

  update(s: Snapshot) {
    this.put(virtual(s.uri, 'base'), plain(s.base));
    this.stamps.set(key(s.uri), s.stamp);
  }

  async syncOpen() {
    for (const doc of v.workspace.textDocuments) {
      if (doc.uri.scheme !== scheme || doc.uri.query !== 'base') continue;
      const file = fileUri(doc.uri);
      try {
        const s = await this.store.snapshot(file);
        if (!doc.isClosed) this.update(s);
      } catch {
        this.stamps.delete(key(file));
      }
    }
  }

  async open(s: Snapshot, index?: number) {
    const left = virtual(s.uri, 'base');
    const right = s.current === null ? virtual(s.uri, 'empty') : s.uri;
    this.update(s);
    const title =
      path.basename(key(s.uri)) +
      ' · ' +
      (s.current === null ? '已删除' : s.base === null ? '新增文件' : '待审改动') +
      ' · Vibe Review';
    const options: v.TextDocumentShowOptions = { preview: true, preserveFocus: false };
    if (index !== undefined) {
      const block = changes(s)[index];
      if (block) {
        const n = lineOf(block, plain(s.current).split('\n').length);
        options.selection = new v.Range(n, 0, n, 0);
      }
    }
    await v.commands.executeCommand('vscode.diff', left, right, title, options);
  }

  async source(uri: v.Uri, line?: number) {
    const options: v.TextDocumentShowOptions = { preview: false };
    if (Number.isInteger(line) && line! >= 0) options.selection = new v.Range(line!, 0, line!, 0);
    if (!docFor(uri)?.isDirty) {
      try {
        await v.workspace.fs.stat(uri);
      } catch (error) {
        if (!(error instanceof v.FileSystemError) || error.code !== 'FileNotFound') throw error;
        const previous = await this.store.deletedText(uri);
        const old = virtual(uri, 'deleted');
        this.put(old, previous);
        await v.window.showTextDocument(old, options);
        return;
      }
    }
    await v.commands.executeCommand('vscode.open', uri, options);
  }

  async compare(uri: v.Uri) {
    const [s, head] = await Promise.all([this.store.snapshot(uri, true), this.store.head(uri)]);
    const left = virtual(uri, 'head'),
      right = virtual(uri, 'current');
    this.put(left, plain(head));
    this.put(right, plain(s.current));
    await v.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      path.basename(key(uri)) + ' · HEAD ↔ 当前快照（只读）',
      { preview: true }
    );
  }

  async provideCodeLenses(doc: v.TextDocument, cancel: v.CancellationToken) {
    if (!v.workspace.getConfiguration('vibeReview').get('codeLens', true)) return [];
    const empty = doc.uri.scheme === scheme && ['empty', 'deleted'].includes(doc.uri.query);
    if (doc.uri.scheme !== 'file' && !empty) return [];
    const uri = empty ? fileUri(doc.uri) : doc.uri;
    if (this.tree.rows.get(key(uri))?.state !== 'pending') return [];
    try {
      const s = await this.store.snapshot(uri);
      if (cancel.isCancellationRequested || doc.isClosed || (s.current === null) !== empty) return [];
      const parts = changes(s);
      const result: v.CodeLens[] = [];
      for (const [index, part] of parts.slice(0, 300).entries()) {
        const target: Target = { uri, index, stamp: s.stamp };
        const n = lineOf(part, doc.lineCount);
        const range = new v.Range(n, 0, n, 0);
        const count = label(part);
        const accept = part.wholeReason
          ? '确认本文件'
          : part.csv?.column
            ? '确认整列'
            : s.current === null
              ? '确认删除'
              : '确认';
        const reject = part.wholeReason
          ? '打回本文件'
          : part.csv?.column
            ? '打回整列'
            : s.current === null
              ? '恢复文件'
              : s.base === null
                ? '打回新增文件'
                : '打回';
        result.push(
          new v.CodeLens(range, action('inline', '$(diff-single) 行内对比 ' + count, target)),
          new v.CodeLens(
            range,
            action(part.wholeReason ? 'acceptFile' : 'accept', '$(check) ' + accept, target)
          ),
          new v.CodeLens(
            range,
            action(part.wholeReason ? 'rejectFile' : 'reject', '$(discard) ' + reject, target)
          ),
          new v.CodeLens(range, action('prev', '$(arrow-up) 上一处', target)),
          new v.CodeLens(
            range,
            action('next', '$(arrow-down) 下一处  ' + (index + 1) + '/' + parts.length, target)
          )
        );
      }
      return result;
    } catch {
      return [];
    }
  }
}
