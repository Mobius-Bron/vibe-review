import * as v from 'vscode';
import { basename } from 'node:path';
import { changed, restoreMissing } from './git';
import { advance, breaks, compactPreview, oldLines, plain, same, type Block } from './review';
import {
  assertFresh,
  changes,
  docFor,
  key,
  Store,
  type GitExtension,
  type FileRow,
  type Repository,
  type Snapshot,
} from './store';
import { activeReview, currentFile, Editors, ReviewTree, type ReviewNode } from './views';
import { Highlights } from './highlights';
import { Overview } from './overview';
import { History, type HistoryNode } from './history';
import { Inline, inlineScheme } from './inline';
import { adjacent, surrounding, type Direction } from './navigation';

type Argument = v.Uri | { uri: v.Uri; stamp?: string; index?: number } | undefined;

function target(arg: Argument) {
  if (arg && 'uri' in arg) return { ...arg, uri: currentFile(arg.uri) };
  return { uri: currentFile(arg), stamp: undefined, index: undefined };
}

function startOf(doc: v.TextDocument, line: number) {
  return line >= doc.lineCount ? doc.lineAt(doc.lineCount - 1).range.end : new v.Position(line, 0);
}

function cursorSide(s: Snapshot) {
  const editor = v.window.activeTextEditor;
  if (!editor || key(currentFile(editor.document.uri)) !== key(s.uri))
    throw new Error('请先在对比页面中选择一处改动。');
  const left =
    editor.document.uri.scheme === 'vibe-review' && ['base', 'deleted'].includes(editor.document.uri.query);
  if (plain(editor.document.getText()) !== plain(left ? s.base : s.current)) throw new Error(changed);
  return {
    line: editor.selection.active.line,
    first: (b: Block) => Math.min(left ? b.oldStart : b.newStart, editor.document.lineCount - 1),
    count: (b: Block) => (left ? b.removed : b.added),
  };
}

function findBlock(s: Snapshot, index?: number) {
  const parts = changes(s);
  if (!parts.length) throw new Error('当前文件没有待审文本改动。');
  if (index !== undefined) {
    if (!Number.isInteger(index) || !parts[index]) throw new Error(changed);
    return parts[index];
  }
  const { line, first, count } = cursorSide(s);
  const block = parts.find((b) => line >= first(b) && line < first(b) + Math.max(1, count(b)));
  if (!block) throw new Error('请把光标移到一处改动，或在“改动审查”中展开文件选择。');
  return block;
}

class Workbench {
  readonly history: History;
  private readonly inline: Inline;
  private scope = '';
  private readonly store: Store;
  private readonly tree: ReviewTree;
  private readonly editors: Editors;
  private readonly highlights: Highlights;
  private readonly overview: Overview;
  private readonly view: v.TreeView<ReviewNode>;
  private readonly explorer: v.TreeView<ReviewNode>;
  private readonly status = v.window.createStatusBarItem('vibeReview.status', v.StatusBarAlignment.Left, 45);
  private readonly repos = new Map<string, v.Disposable>();
  private timer?: NodeJS.Timeout;
  private readonly reloadTimers = new Map<string, NodeJS.Timeout>();
  private running?: Promise<void>;
  private queued?: Promise<void>;
  private decisions = 0;
  private counting?: { rows: ReviewTree['rows']; done: Promise<void> };
  private busy = false;
  private disposed = false;

  constructor(context: v.ExtensionContext, api: ReturnType<GitExtension['getAPI']>) {
    this.store = new Store(api);
    this.history = new History(context, this.store);
    this.inline = new Inline(this.store, context);
    this.tree = new ReviewTree(this.store);
    this.editors = new Editors(this.store, this.tree);
    this.editors.install(context);
    this.highlights = new Highlights(this.store);
    this.overview = new Overview(context.extensionUri, this.store, this.tree);
    this.view = v.window.createTreeView('vibeReview.files', {
      treeDataProvider: this.tree,
      canSelectMany: true,
      manageCheckboxStateManually: true,
      showCollapseAll: true,
    });
    this.explorer = v.window.createTreeView('vibeReview.explorer', {
      treeDataProvider: this.tree.explorerProvider,
      canSelectMany: true,
      manageCheckboxStateManually: true,
      showCollapseAll: true,
    });
    this.status.command = 'vibeReview.show';
    for (const view of [this.view, this.explorer]) {
      let lastSelection: string[] = [];
      context.subscriptions.push(
        view.onDidChangeCheckboxState((e) => {
          for (const [node, state] of e.items)
            this.tree.check([node], state === v.TreeItemCheckboxState.Checked);
          this.selectionChanged();
        }),
        view.onDidChangeSelection((e) => {
          const nodes = e.selection.filter(
            (n) => n.kind === 'file' || n.kind === 'directory' || n.kind === 'group'
          );
          const ids = nodes.map((n) => this.tree.getTreeItem(n).id!);
          if (ids.length === lastSelection.length && ids.every((id, i) => id === lastSelection[i])) return;
          lastSelection = ids;
          if (nodes.length < 2) return;
          this.tree.selected.clear();
          this.tree.check(nodes, true);
          this.selectionChanged();
        })
      );
    }
    this.status.name = 'Vibe Review · 侧栏文件列表';
    const attach = (repo: Repository) => {
      this.repos.get(repo.rootUri.fsPath)?.dispose();
      this.repos.set(
        repo.rootUri.fsPath,
        repo.state.onDidChange(() => this.schedule(true))
      );
      this.schedule(true);
    };
    const buttons = ['accept', 'reject'].map((id, index) => {
      const item = v.window.createStatusBarItem('vibeReview.' + id, v.StatusBarAlignment.Left, 44 - index);
      item.name = 'Vibe Review · ' + (index ? '打回' : '确认');
      item.text = index ? '$(discard) 打回此处' : '$(check) 确认此处';
      item.tooltip = index ? '恢复光标所在代码块' : '保留光标所在代码块，不暂存';
      item.command = 'vibeReview.' + id;
      return item;
    });
    const fileButtons = [
      ['prev', '$(arrow-up) 上一处', '上一处待审改动'],
      ['next', '$(arrow-down) 下一处', '下一处待审改动'],
      ['acceptFile', '$(check-all) 确认本文件', '只确认当前文件的全部待审改动'],
      ['rejectFile', '$(discard) 打回本文件', '只打回当前文件的全部待审改动，操作前自动备份'],
    ].map(([id, text, tooltip], i) => {
      const item = v.window.createStatusBarItem('vibeReview.' + id, v.StatusBarAlignment.Left, 42 - i);
      item.name = 'Vibe Review · ' + tooltip;
      item.text = text;
      item.tooltip = tooltip;
      item.command = 'vibeReview.' + id;
      return item;
    });
    const contextChanged = () => {
      const review = activeReview();
      const doc = v.window.activeTextEditor?.document;
      const inline = doc?.uri.scheme === inlineScheme;
      const current =
        review ??
        (doc &&
        (inline ||
          doc.uri.scheme === 'file' ||
          (doc.uri.scheme === 'vibe-review' && doc.uri.query === 'deleted'))
          ? currentFile(doc.uri)
          : undefined);
      const pending = !!current && this.tree.rows.get(key(current))?.state === 'pending';
      for (const item of fileButtons) pending ? item.show() : item.hide();
      void v.commands.executeCommand('setContext', 'vibeReview.currentPending', pending);
      void v.commands.executeCommand('setContext', 'vibeReview.inInline', inline);
      for (const b of buttons) {
        if (review && this.tree.rows.get(key(review))?.state === 'pending') b.show();
        else b.hide();
      }
      void v.commands.executeCommand('setContext', 'vibeReview.inReview', !!review);
    };
    context.subscriptions.push(
      this,
      this.view,
      this.explorer,
      this.highlights,
      this.overview,
      this.status,
      this.tree.didChange,
      ...buttons,
      ...fileButtons,
      this.tree.didChange.event(contextChanged),
      this.explorer.onDidChangeVisibility(({ visible }) => {
        if (visible) void this.countFiles();
      }),
      this.view.onDidChangeVisibility(({ visible }) => {
        if (visible) void this.countFiles();
      }),
      api.onDidOpenRepository(attach),
      api.onDidCloseRepository((repo) => {
        const root = repo.rootUri.fsPath;
        clearTimeout(this.reloadTimers.get(root));
        this.reloadTimers.delete(root);
        this.repos.get(root)?.dispose();
        this.repos.delete(root);
        // Closing a repository during host shutdown must not erase persisted decisions.
        this.schedule(true);
      }),
      v.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme === 'file' && e.contentChanges.length) this.store.touch(e.document.uri);
        if (e.document.uri.scheme === 'file') this.schedule();
        if (e.contentChanges.length && !e.document.isDirty) this.afterDiskChange(e.document.uri);
        if (e.document.uri.scheme === 'vibe-review' && e.document.uri.query === 'base')
          void this.highlights.paint(this.tree.rows);
      }),
      v.workspace.onDidSaveTextDocument((d) => {
        if (d.uri.scheme === 'file') {
          this.schedule(true);
          this.afterDiskChange(d.uri);
        }
      }),
      v.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.scheme === 'file') this.schedule();
      }),
      v.workspace.onDidChangeWorkspaceFolders(() => this.schedule(true)),
      v.window.onDidChangeWindowState(({ focused }) => {
        if (focused && (this.tree.rows.size || this.store.session.anchors.size)) {
          for (const repo of api.repositories) this.afterDiskChange(repo.rootUri);
        }
      }),
      v.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('vibeReview')) {
          this.store.preferences.reset();
          this.schedule(true);
        }
      }),
      v.window.tabGroups.onDidChangeTabs(contextChanged),
      v.window.tabGroups.onDidChangeTabGroups(contextChanged),
      v.window.onDidChangeVisibleTextEditors(() => void this.highlights.paint(this.tree.rows)),
      v.window.onDidChangeActiveTextEditor(contextChanged)
    );
    contextChanged();
    for (const repo of api.repositories) attach(repo);

    const command = (id: string, run: (arg: Argument, line?: number) => unknown, exclusive = false) => {
      context.subscriptions.push(
        v.commands.registerCommand('vibeReview.' + id, async (arg: Argument, line?: number) => {
          if (exclusive && this.busy) {
            void v.window.showInformationMessage('Vibe Review · 上一次操作尚未完成，请稍后重试。');
            return;
          }
          if (exclusive) this.busy = true;
          try {
            if (exclusive) await this.history.sync();
            return await run(arg, line);
          } catch (e) {
            void v.window.showWarningMessage('Vibe Review · ' + (e instanceof Error ? e.message : String(e)));
            this.schedule(true);
            return false;
          } finally {
            if (exclusive) {
              try {
                await this.history.persist();
              } catch (e) {
                void v.window.showErrorMessage('审查记录保存失败 · ' + String(e));
              }
              this.busy = false;
            }
          }
        })
      );
    };
    command('show', async () => {
      if (!this.tree.rows.size) await this.render();
      const uri = activeReview() ?? v.window.activeTextEditor?.document.uri;
      await v.commands.executeCommand('vibeReview.explorer.focus');
      await this.countFiles();
      const row = uri && this.tree.rows.get(key(uri));
      if (row && this.tree.getParent(row)) {
        // A second refresh can replace the row between focus and reveal.
        try {
          await this.explorer.reveal(row, { select: true, focus: true });
        } catch {
          /* The list is already open. */
        }
      }
      // Git may have replaced the rows while the Explorer was revealing the active file.
      for (let retry = 0; retry < 3; retry++) {
        const rows = this.tree.rows;
        await this.countFiles();
        if (rows === this.tree.rows) break;
      }
      const groups = (await this.tree.getChildren()).filter((n) => n.kind === 'group');
      return {
        visible: this.explorer.visible,
        selected: this.tree.chosen.length,
        files: this.tree.visibleFiles.map((f) => v.workspace.asRelativePath(f.uri)),
        roots: (await this.tree.getChildren()).filter((n) => n.kind === 'directory').map((n) => n.name),
        tree: this.tree.treeLayout,
        recent: this.tree.recent,
        groups: Object.fromEntries(groups.map((g) => [g.category, g.files.length])),
        lineCounts: Object.fromEntries(groups.map((g) => [g.category, this.tree.getTreeItem(g).description])),
      };
    });
    const filter = (onlyPending: boolean) => {
      this.tree.onlyPending = onlyPending;
      this.tree.setRows(this.tree.rows);
      this.updateTitles();
      return v.commands.executeCommand('setContext', 'vibeReview.onlyPending', onlyPending);
    };
    command('pendingOnly', () => filter(true));
    command('allFiles', () => filter(false));
    command('toggleTree', async () => {
      this.tree.treeLayout = !this.tree.treeLayout;
      await this.history.saveLayout(this.tree.treeLayout, this.tree.recent);
      await this.render();
      return this.tree.treeLayout;
    });
    command('toggleSort', async () => {
      this.tree.recent = !this.tree.recent;
      await this.history.saveLayout(this.tree.treeLayout, this.tree.recent);
      await this.render();
      this.notice(this.tree.recent ? '按最近修改排序' : '按名称排序');
      return this.tree.recent;
    });
    command('ignore', async (arg) => {
      await this.store.preferences.exclude(target(arg).uri);
      await this.render();
    });
    command('ignoreRules', () =>
      v.commands.executeCommand('workbench.action.openSettings', 'vibeReview.ignore')
    );
    command('openAll', async () => {
      if (!this.tree.rows.size) await this.render();
      const files = this.tree.visibleFiles;
      let count = 0;
      for (const row of files) {
        try {
          await this.editors.source(row.uri);
          count++;
        } catch {
          continue;
        }
      }
      this.notice('已打开 ' + count + ' / ' + files.length + ' 个改动文件');
      return count;
    });
    command('closeOthers', () => this.closeOthers());
    command('selectAll', async () => {
      if (!this.tree.rows.size) await this.render();
      this.tree.check(this.tree.visibleFiles, true);
      return this.selectionChanged();
    });
    command('selectNone', () => {
      this.tree.selected.clear();
      return this.selectionChanged();
    });
    command('invert', () => {
      for (const row of this.tree.visibleFiles) this.tree.check([row], !this.tree.selected.has(key(row.uri)));
      return this.selectionChanged();
    });
    command('selectFile', (arg) => {
      const file = key(target(arg).uri),
        row = this.tree.rows.get(file);
      if (row) this.tree.check([row], !this.tree.selected.has(file));
      return this.selectionChanged();
    });
    command(
      'resumeFile',
      async (arg) => {
        const uri = target(arg).uri;
        const file = key(uri);
        if (this.tree.rows.get(file)?.state !== 'reviewed' || !this.store.session.anchors.has(file)) {
          this.notice('当前文件没有可解除的本轮保留记录。');
          return false;
        }
        this.store.session.forget(file);
        await this.render();
        this.notice('已重新与 Git 暂存区比较 · ' + basename(file));
        return true;
      },
      true
    );
    command('setSelection', (arg) => {
      if (!Array.isArray(arg)) return;
      const selected = new Set(arg.filter((x) => x instanceof v.Uri).map(key));
      this.tree.selected.clear();
      this.tree.check(
        this.tree.visibleFiles.filter((f) => selected.has(key(f.uri))),
        true
      );
      return this.selectionChanged();
    });
    command('acceptSelected', () => this.acceptAll({ files: this.tree.chosen }), true);
    command(
      'rejectSelected',
      async () => {
        const n = await this.history.rejectSelected(this.tree.chosen);
        await this.render();
        return n;
      },
      true
    );
    command('history', async () => {
      await this.history.sync();
      await v.commands.executeCommand('vibeReview.history.focus');
      return this.history.summary();
    });
    command(
      'snapshot',
      (arg) =>
        this.history.create(
          typeof arg === 'string' ? arg : undefined,
          typeof arg === 'string' ? '' : undefined
        ),
      true
    );
    command('snapshotDiff', (arg) => this.history.open(arg as unknown as HistoryNode));
    command('annotateSnapshot', (arg) => this.history.annotate(arg as unknown as HistoryNode), true);
    command('compareSnapshots', () => this.history.compare());
    for (const side of ['before', 'after'] as const)
      command(
        side === 'before' ? 'revertSnapshot' : 'restoreSnapshot',
        async (arg) => {
          const n = await this.history.restore(arg as unknown as HistoryNode, side);
          await this.render();
          return n;
        },
        true
      );
    command('inline', async (arg) => {
      const { uri, index, stamp } = target(arg);
      const s = await this.store.snapshot(uri, true);
      assertFresh(s, stamp);
      if (compactPreview(s.base, s.current)) return this.editors.open(s, index);
      await this.inline.open(s, index);
    });
    command('fold', (arg) => {
      const { uri, index, stamp } = target(arg);
      return this.inline.fold(uri, index, stamp);
    });
    command('editSource', () => {
      const t = this.inline.target();
      if (t) return this.editors.source(t.uri, t.line);
    });
    command('toggleHighlights', async () => {
      const config = v.workspace.getConfiguration('vibeReview');
      await config.update('highlights', !config.get('highlights', true), v.ConfigurationTarget.Workspace);
    });
    command('overview', async () => {
      const initial = activeReview() ?? v.window.activeTextEditor?.document.uri;
      if (!this.tree.rows.size) await this.render();
      this.overview.show(initial);
    });
    command('open', (arg) => this.open(arg));
    command('compare', (arg) => this.editors.compare(target(arg).uri));
    command('source', (arg, line) => this.editors.source(target(arg).uri, line));
    command('refresh', async () => {
      await this.store.refresh();
      await this.render();
    });
    command('start', () => this.start(), true);
    command('acceptAll', (arg) => this.acceptAll(arg), true);
    command('acceptGroup', (arg) => this.acceptAll(arg, true), true);
    command(
      'undo',
      async () => {
        const files = this.store.session.undo();
        if (!files.length) {
          this.notice('没有可撤销的确认。打回的文本可用 Ctrl+Z 撤销。');
          return;
        }
        await this.render();
        this.notice('已撤销确认 · ' + (files.length === 1 ? basename(files[0]) : files.length + ' 个文件'));
        return files.length;
      },
      true
    );
    command(
      'reset',
      async () => {
        this.store.session.reset();
        this.store.invalidate();
        await this.render();
        this.notice('已恢复与 Git 暂存区对比，文件内容保持不变。');
      },
      true
    );
    for (const accept of [true, false])
      for (const whole of [true, false])
        command(
          (accept ? 'accept' : 'reject') + (whole ? 'File' : ''),
          (arg) => this.decide(arg, accept, whole),
          true
        );
    command('rejectAll', (arg) => this.rejectAll(arg), true);
    command('nextFile', () => this.navigate(1, undefined, true));
    command('prevFile', () => this.navigate(-1, undefined, true));
    command('next', (arg) => this.navigate(1, arg));
    command('prev', (arg) => this.navigate(-1, arg));
    this.schedule();
  }

  private notice(text: string) {
    v.window.setStatusBarMessage('$(checklist) ' + text, 4000);
  }

  private selectionChanged() {
    this.tree.didChange.fire();
    this.updateTitles();
    this.overview.syncSelection();
    return this.tree.chosen.length;
  }

  private async closeOthers() {
    if (!this.tree.rows.size) await this.render();
    const keep = this.tree.rows;
    if (!keep.size) {
      this.notice('当前没有改动文件，已保留所有标签页。');
      return 0;
    }
    const tabs = v.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((tab) => {
        if (tab.isDirty || tab.isPinned) return false;
        const uri =
          tab.input instanceof v.TabInputText
            ? tab.input.uri
            : tab.input instanceof v.TabInputTextDiff
              ? tab.input.modified
              : undefined;
        return (
          !!uri &&
          ['file', 'vibe-review', inlineScheme].includes(uri.scheme) &&
          !keep.has(key(uri)) &&
          !docFor(uri)?.isDirty
        );
      });
    if (tabs.length) await v.window.tabGroups.close(tabs, true);
    return tabs.length;
  }

  private schedule(git = false) {
    if (git) this.store.invalidate();
    if (git) this.history.schedule();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.render().catch((e) => console.error('Vibe Review', e)), 250);
  }

  // Catch early disk reloads and external commits made while the window was in the background.
  private afterDiskChange(uri: v.Uri) {
    if (uri.scheme !== 'file' || !v.workspace.getConfiguration('git').get('autorefresh', true)) return;
    const repo = this.store.api.getRepository(uri);
    if (!repo) return;
    const root = repo.rootUri.fsPath;
    clearTimeout(this.reloadTimers.get(root));
    this.reloadTimers.set(
      root,
      setTimeout(() => {
        this.reloadTimers.delete(root);
        void repo.status().catch((e) => console.warn('Vibe Review · Git 刷新失败', e));
      }, 850)
    );
  }

  private render(): Promise<void> {
    clearTimeout(this.timer);
    // Keep at most one scan and one follow-up. A continuous stream of Git events
    // must neither launch parallel scans nor keep a command waiting forever.
    if (this.queued) return this.queued;
    if (this.running) {
      this.queued = this.running
        .catch(() => {})
        .then(() => {
          this.queued = undefined;
          return this.render();
        });
      return this.queued;
    }
    if (this.disposed) return Promise.resolve();
    this.running = this.scan().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async scan(): Promise<void> {
    await this.history.sync();
    if (this.scope !== this.store.scope()) {
      this.tree.selected.clear();
      this.scope = this.store.scope();
      const options = await this.history.layout();
      this.tree.treeLayout = options.tree;
      this.tree.recent = options.recent;
    }
    const revision = this.decisions;
    const rows = await this.store.rows();
    if (this.disposed) return;
    if (this.scope !== this.store.scope() || revision !== this.decisions) {
      // A decision or a branch change supersedes this scan. Refresh from the
      // new baseline, never put a confirmed file back from stale results.
      if (!this.queued) this.schedule();
      return;
    }
    await this.publish(rows);
  }

  private async confirmed(files: string[]) {
    if (!files.length) return this.render();
    this.decisions++;
    const remaining = new Map(this.tree.rows);
    for (const file of files) remaining.delete(file);
    // The decision was validated against this exact revision. Publish it before
    // scanning the rest of the workspace, then pick up any concurrent edits.
    this.schedule();
    await this.publish(remaining);
  }

  private async publish(rows: Map<string, FileRow>) {
    this.tree.setRows(rows);
    if (this.view.visible || this.explorer.visible) void this.countFiles();
    this.editors.lenses.fire();
    this.updateTitles();
    this.overview.update();
    await this.history.persist();
    await this.inline.sync();
    await this.editors.syncOpen();
    if (!this.disposed) await this.highlights.paint(this.tree.rows);
  }

  private countFiles() {
    const rows = this.tree.rows;
    if (this.counting?.rows === rows) return this.counting.done;
    const cancelled = () => this.disposed || rows !== this.tree.rows;
    const done = this.store
      .countFiles(rows, cancelled)
      .then(() => {
        if (!cancelled()) this.tree.didChange.fire();
      })
      .catch((e) => console.error('Vibe Review · 无法统计行数', e));
    this.counting = { rows, done };
    return done;
  }

  private updateTitles() {
    const rows = this.tree.rows;
    const total = [...rows.values()].filter((x) => x.state === 'pending').length;
    const active = this.store.api.repositories.length > 0;
    const started = this.store.session.started;
    this.view.description = active
      ? (started ? '本轮 · ' : '') + total + (this.tree.onlyPending ? ' 仅待审' : ' 待审')
      : undefined;
    this.explorer.description = active
      ? (this.tree.onlyPending ? '仅待审 ' : '') + total + '/' + rows.size
      : undefined;
    const selected = this.tree.chosen.length;
    if (selected) this.explorer.description = this.view.description = '已选 ' + selected + ' / ' + total;
    void v.commands.executeCommand('setContext', 'vibeReview.selected', selected > 0);
    void v.commands.executeCommand('setContext', 'vibeReview.allSelected', total > 0 && selected === total);
    void v.commands.executeCommand('setContext', 'vibeReview.treeLayout', this.tree.treeLayout);
    void v.commands.executeCommand('setContext', 'vibeReview.recent', this.tree.recent);
    this.view.badge = total ? { value: total, tooltip: total + ' 个文件待审' } : undefined;
    this.status.text = '$(diff-multiple) ' + rows.size + ' 文件 · ' + total + ' 待审';
    this.status.tooltip = '在资源管理器中显示改动文件 · 共 ' + rows.size + ' 个文件，' + total + ' 个待审';
    if (active && v.workspace.getConfiguration('vibeReview').get('showStatusBar', true)) this.status.show();
    else this.status.hide();
    void v.commands.executeCommand('setContext', 'vibeReview.hasRepo', active);
    void v.commands.executeCommand('setContext', 'vibeReview.hasPending', total > 0);
    void v.commands.executeCommand('setContext', 'vibeReview.canUndo', this.store.session.canUndo);
  }

  private async acceptAll(arg: Argument | { files: FileRow[] }, group = false) {
    const subset =
      arg && typeof arg === 'object' && 'files' in arg
        ? (arg as { files: FileRow[]; expected?: Map<string, string> })
        : undefined;
    if (group && !subset) throw new Error('请在文件分组标题上选择确认。');
    if (!this.tree.rows.size && !subset) await this.render();
    const allowed = subset ? new Set(subset.files.map((row) => key(row.uri))) : undefined;
    const rows = [...this.tree.rows.values()].filter(
      (row) => row.state === 'pending' && (!allowed || allowed.has(key(row.uri)))
    );
    if (!rows.length) {
      this.notice('没有待确认的改动。');
      return { accepted: 0, skipped: 0 };
    }
    const { files, ...result } = await v.window.withProgress(
      {
        location: rows.length > 20 ? v.ProgressLocation.Notification : v.ProgressLocation.Window,
        title: '正在确认 ' + rows.length + ' 个文件',
      },
      (progress) =>
        this.store.acceptBatch(rows, subset?.expected, (phase, done, total) => {
          if (rows.length > 20) progress.report({ message: phase + ' ' + done + ' / ' + total });
        })
    );
    await this.confirmed(files);
    if (result.skipped) {
      void v.window.showWarningMessage(
        '已确认 ' +
          result.accepted +
          ' 个文件，另有 ' +
          result.skipped +
          ' 个文件已变化或无法读取，仍保留在列表中。'
      );
    } else
      this.notice(
        result.accepted ? '已确认 ' + result.accepted + ' 个文件 · 可撤销本次确认' : '没有待确认的文本改动。'
      );
    return result;
  }

  private async start() {
    const count = await v.window.withProgress(
      { location: v.ProgressLocation.Notification, title: 'Vibe Review · 正在记录现有改动' },
      () => this.store.start()
    );
    await this.render();
    this.notice('已开始本轮审查，保留了 ' + count + ' 个文件的现有改动。');
    return count;
  }

  private async open(arg: Argument) {
    const { uri, stamp, index } = target(arg);
    const s = await this.store.snapshot(uri, true);
    assertFresh(s, stamp);
    if (!changes(s).length) {
      if (this.tree.rows.has(key(uri))) return this.editors.compare(uri);
      this.notice('此文件没有待审改动。');
      return;
    }
    await this.editors.open(s, index ?? 0);
    this.schedule();
  }

  private async rejectAll(arg: Argument) {
    const subset =
      arg && typeof arg === 'object' && 'files' in arg
        ? (arg as { files: FileRow[]; expected?: Map<string, string> })
        : undefined;
    if (!this.tree.rows.size && !subset) await this.render();
    const allowed = subset ? new Set(subset.files.map((r) => key(r.uri))) : undefined;
    const pending = this.tree.pendingOrder();
    const rows = pending.filter((r) => !allowed || allowed.has(key(r.uri)));
    if (!rows.length) {
      this.notice('没有待打回的文件。');
      return 0;
    }
    const title =
      rows.length === pending.length
        ? '打回全部待审改动'
        : rows.every((r) => this.tree.selected.has(key(r.uri)))
          ? '打回选中文件'
          : '打回匹配文件';
    try {
      const n = await this.history.rejectSelected(rows, title, subset?.expected);
      if (n) this.notice('已打回 ' + n + ' 个文件 · 可在修改历史中恢复操作前备份。');
      return n;
    } finally {
      await this.render();
    }
  }

  private async navigate(direction: Direction, arg?: Argument, byFile = false) {
    if (this.overview.active) {
      this.overview.navigate(direction, byFile);
      return;
    }
    if (!this.tree.rows.size) await this.render();
    const pending = this.tree.pendingOrder();
    const review = activeReview();
    const editor = v.window.activeTextEditor;
    const inline = editor?.document.uri.scheme === inlineScheme;
    const uri = review ?? (editor ? currentFile(editor.document.uri) : undefined);
    const from = uri ? pending.findIndex((r) => key(r.uri) === key(uri)) : -1;
    const openAt = async (s: Snapshot, index: number, parts: Block[]) => {
      if (review || (inline && compactPreview(s.base, s.current))) await this.editors.open(s, index);
      else if (inline) {
        if (uri && key(uri) === key(s.uri)) this.inline.advance(s.uri, index);
        else await this.inline.open(s, index);
      } else {
        const part = parts[index];
        const pos = s.current === null ? part.oldStart : part.newStart;
        const line = Math.min(pos, breaks(s.current ?? s.base));
        if (
          editor &&
          editor.document.uri.fsPath === key(s.uri) &&
          editor.document.uri.scheme === 'file' &&
          s.current !== null
        ) {
          editor.selection = new v.Selection(line, 0, line, 0);
          editor.revealRange(editor.selection, v.TextEditorRevealType.InCenterIfOutsideViewport);
        } else await this.editors.source(s.uri, line);
      }
      this.notice(basename(key(s.uri)) + ' · 第 ' + (index + 1) + ' / ' + parts.length + ' 处');
    };
    let wrap: (() => Promise<void>) | undefined;
    if (!byFile && uri && from >= 0 && editor) {
      const focus = this.inline.target();
      const t = arg && 'uri' in arg ? arg : undefined;
      let current: Snapshot | undefined;
      let parts: Block[] = [];
      try {
        current = await this.store.snapshot(uri, true);
        parts = changes(current);
      } catch {
        /* Skip unsupported documents. */
      }
      if (current && parts.length) {
        const s = current;
        assertFresh(s, t?.stamp ?? focus?.stamp);
        const side = focus ? undefined : cursorSide(s);
        const stops = focus?.stops ?? parts.map((b) => ({ line: side!.first(b), count: side!.count(b) }));
        const index = adjacent(stops, focus?.cursor ?? side!.line, direction, t?.index);
        if (index !== undefined) return openAt(s, index, parts);
        wrap = () => openAt(s, direction === 1 ? 0 : parts.length - 1, parts);
      }
    }
    for (const other of surrounding(pending, from, direction)) {
      let next: Snapshot, parts: Block[];
      try {
        next = await this.store.snapshot(other.uri, true);
        parts = changes(next);
      } catch {
        continue;
      }
      if (parts.length) return openAt(next, direction === 1 ? 0 : parts.length - 1, parts);
    }
    if (wrap) return wrap();
    this.notice(byFile ? '没有其他待审文件。' : '没有可跳转的待审改动。');
  }

  private async decide(arg: Argument, accept: boolean, whole: boolean) {
    const inline = this.inline.target();
    const { uri, stamp, index } = target(
      inline && (!arg || !('uri' in arg)) && (!arg || arg.scheme === inlineScheme) ? inline : arg
    );
    if (inline && index === undefined && !whole) throw new Error('请将光标放在红绿改动行上。');
    const file = key(uri);
    const current = activeReview();
    const onReview = current && key(current) === file;
    const expected = stamp ?? (onReview ? this.editors.stamps.get(file) : undefined);
    if (onReview && !expected) throw new Error(changed);
    const s = await this.store.snapshot(uri, true);
    assertFresh(s, expected);
    if (same(s.base, s.current)) throw new Error('没有待审的文本改动。');
    const block = whole ? undefined : findBlock(s, index);
    if (block?.wholeReason) throw new Error(block.wholeReason + '。请核对后使用“确认本文件”或“打回本文件”。');
    let complete = false;
    if (accept) {
      const text = advance(s.base, s.current, block);
      this.store.session.accept(file, { id: s.id, text });
      complete = same(text, s.current);
      this.notice(
        '已确认' +
          (whole ? '整个文件' : block?.csv?.column ? '整列改动' : '此处改动') +
          ' · ' +
          basename(file)
      );
    } else if (!(await this.reject(s, block))) return false;
    if (complete) await this.confirmed([file]);
    else await this.render();
    if (inline && index !== undefined) this.inline.advance(uri, index);
    return true;
  }

  private async reject(s: Snapshot, block?: Block) {
    const uri = s.uri,
      file = key(uri);
    const newFile = s.base === null;
    const deleted = s.current === null;
    const column = block?.csv?.column;
    if (newFile && (s.dirty || s.disk === null))
      throw new Error('新增文件含有未保存内容，请先保存并重新检查。');
    if (!block || newFile || deleted || column) {
      const label = column ? '打回整列' : newFile ? '移到回收站' : deleted ? '恢复文件' : '打回待审改动';
      const detail = column
        ? '将先备份，再对表头和所有记录撤销「' + block.csv!.title + '」，保留其他字段修改。'
        : newFile
          ? '将移除整个新增文件。请先确认当前系统支持回收站。'
          : deleted
            ? '将从审查基准恢复此文件。已有同名文件时会停止。'
            : '将先备份，再仅恢复本文件的待审代码块。本轮已确认的内容会保留，文本编辑可用 Ctrl+Z 撤销。';
      const choice = await v.window.showWarningMessage(
        label + ' · ' + v.workspace.asRelativePath(uri, true),
        { modal: true, detail },
        label
      );
      if (choice !== label) return false;
    }

    if (!block || newFile || deleted || column) {
      const fresh = await this.store.snapshot(uri, true);
      assertFresh(fresh, s.stamp);
      await this.history.backupFile(fresh);
    }
    if (newFile || deleted) {
      const now = await this.store.snapshot(uri, true);
      assertFresh(now, s.stamp);
      if (newFile) {
        if (now.dirty || now.disk === null) throw new Error(changed);
        await v.workspace.fs.delete(uri, { useTrash: true, recursive: false });
      } else {
        await restoreMissing(now.root, file, s.base!);
      }
      await this.store.refresh();
      this.notice((newFile ? '已移除新增文件' : '已恢复文件') + ' · ' + basename(file));
      return true;
    }

    const doc = docFor(uri) ?? (await v.workspace.openTextDocument(uri));
    if (
      !this.overview.active &&
      !this.inline.target() &&
      !v.window.visibleTextEditors.some((editor) => editor.document === doc)
    )
      await v.window.showTextDocument(doc, { preview: false });
    const now = await this.store.snapshot(uri, true);
    assertFresh(now, s.stamp);
    if (doc.isClosed || plain(doc.getText()) !== plain(s.current)) throw new Error(changed);
    const edit = new v.WorkspaceEdit();
    const from = block && !column ? block.newStart : 0;
    const to = block && !column ? from + block.added : doc.lineCount;
    const replacement = block ? oldLines(s.base, block) : plain(s.base);
    edit.replace(uri, new v.Range(startOf(doc, from), startOf(doc, to)), replacement);
    if (!(await v.workspace.applyEdit(edit))) throw new Error(changed);
    this.notice(
      this.overview.active
        ? '已打回 · 可打开 ' + basename(file) + ' 检查并保存。'
        : '已打回 · Ctrl+Z 可撤销，按 Ctrl+S 保存。'
    );
    return true;
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.reloadTimers.values()) clearTimeout(timer);
    clearTimeout(this.timer);
    for (const listener of this.repos.values()) listener.dispose();
  }
}

let activeWorkbench: Workbench | undefined;
export async function deactivate() {
  await activeWorkbench?.history.flush();
}
export async function activate(context: v.ExtensionContext) {
  const git = v.extensions.getExtension<GitExtension>('vscode.git');
  if (!git) throw new Error('请启用 VS Code 内置 Git 扩展。');
  const api = (await git.activate()).getAPI(1);
  activeWorkbench = new Workbench(context, api);
  await activeWorkbench.history.sync();
}
