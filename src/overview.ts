import * as v from 'vscode';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { blocks, type Anchor } from './review';
import { readDisk, token } from './git';
import { categories, changeKind } from './groups';
import { chunks, totals, type Totals } from './presentation';
import { key, changes, type FileRow, type Store } from './store';
import type { ReviewTree } from './views';

interface Request {
  action: string;
  id?: number;
  version?: number;
  index?: number;
  stamp?: string;
  line?: number;
  ids?: number[];
}

function page(webview: v.Webview, media: v.Uri) {
  const nonce = randomBytes(18).toString('hex');
  const url = (file: string) => webview.asWebviewUri(v.Uri.joinPath(media, file)).toString();
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${url('overview.css')}">
<title>改动总览</title>
</head>
<body>
<header class="top">
  <div class="headline">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
      <path d="M11 21H4a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 4 3h15a1.5 1.5 0 0 1 1.5 1.5v7M11.5 3v13M5.5 9h3M14.5 9h3.5M16.25 7.25v3.5M14 18l2.75 2.75 5.5-6"/>
    </svg>
    <h1>改动总览</h1>
    <span id="scope"></span>
    <span id="counts"></span>
  </div>
  <div class="toolbar">
    <div id="summary" aria-live="polite"></div>
    <button id="acceptAll" class="primary" disabled>一键确认全部</button>
    <button id="rejectSelected" class="danger secondary" disabled>打回全部</button>
    <button id="undo" class="secondary" hidden>撤销确认</button>
    <button id="refresh" title="刷新 Git 文件状态" aria-label="刷新">
      <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 6A5.7 5.7 0 1 0 13 11M13.5 2v4h-4"/></svg>
    </button>
  </div>
</header>
<main>
  <aside>
    <div class="filters">
      <div class="tabs"><button id="all">全部</button><button id="pending">待审</button></div>
      <div class="search"><svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" stroke-width="1.4"><circle cx="6.5" cy="6.5" r="4.7"/><path d="M10 10l4.5 4.5"/></svg>
      <input type="search" id="query" placeholder="搜索文件名或路径" aria-label="搜索文件名或路径" autocomplete="off" spellcheck="false"></div>
      <div class="choose"><button id="selectAll">全选</button><button id="invert">反选</button><button id="selectNone">清空</button><button id="sort">最近修改</button></div>
    </div>
    <nav id="files" aria-label="改动文件"></nav>
  </aside>
  <section id="detail" aria-label="文件差异">
    <div id="filehead"></div>
    <div id="diff"></div>
  </section>
</main>
<script nonce="${nonce}" src="${url('overview.js')}"></script>
</body>
</html>`;
}

// File paths and commands never come from the page. Resolve short-lived row IDs on the host.
export class Overview implements v.Disposable {
  private panel?: v.WebviewPanel;
  private version = 0;
  private selected?: string;
  private selection = 0;
  private rows: FileRow[] = [];
  private currentStamp?: string;
  private ready = false;
  private readonly stats = new Map<string, { stamp: string; value: Totals }>();

  constructor(
    private readonly root: v.Uri,
    private readonly store: Store,
    private readonly tree: ReviewTree
  ) {}
  get active() {
    return !!this.panel?.active;
  }
  navigate(direction: number, byFile: boolean) {
    this.send({ kind: 'navigate', direction, byFile });
  }
  syncSelection() {
    // Selection changes must not invalidate subsequent clicks on the same list.
    const ids = this.rows.flatMap((row, i) => (this.tree.selected.has(key(row.uri)) ? [i] : []));
    this.send({ kind: 'checked', version: this.version, ids });
  }
  dispose() {
    this.panel?.dispose();
    this.stats.clear();
  }

  show(uri?: v.Uri) {
    if (uri && this.tree.rows.has(key(uri))) this.selected = key(uri);
    if (this.panel) {
      this.panel.reveal();
      this.update();
      return;
    }
    const media = v.Uri.joinPath(this.root, 'media');
    const panel = (this.panel = v.window.createWebviewPanel(
      'vibeReview.overview',
      '改动总览',
      v.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [media],
        retainContextWhenHidden: true,
      }
    ));
    panel.iconPath = v.Uri.joinPath(media, 'review.svg');
    const events = [
      panel.webview.onDidReceiveMessage(
        (msg: Request) =>
          void this.receive(msg).catch((e) => {
            void v.window.showWarningMessage('Vibe Review · ' + String(e));
          })
      ),
      panel.onDidChangeViewState(() => {
        if (panel.visible) this.update();
      }),
    ];
    panel.onDidDispose(() => {
      this.version++;
      this.ready = false;
      this.panel = undefined;
      this.rows = [];
      this.stats.clear();
      for (const e of events) e.dispose();
    });
    panel.webview.html = page(panel.webview, media);
  }

  private async receive(msg: Request) {
    if (!this.panel || !msg || typeof msg.action !== 'string') return;
    if (msg.action === 'ready') {
      this.ready = true;
      this.update();
      return;
    }
    if (!this.panel.visible) return;
    if (msg.action === 'rendered' && msg.version === this.version) {
      const pending = this.rows.filter((f) => f.state === 'pending').length;
      const title = '改动总览 · ' + pending + ' 待审';
      if (this.panel.title !== title) this.panel.title = title;
      return;
    }
    if (msg.action === 'refresh') return v.commands.executeCommand('vibeReview.refresh');
    if (msg.action === 'sort') return v.commands.executeCommand('vibeReview.toggleSort');
    if (msg.action === 'checkList' && msg.version === this.version && Array.isArray(msg.ids)) {
      const ids = new Set(msg.ids);
      return v.commands.executeCommand(
        'vibeReview.setSelection',
        this.rows.filter((_, i) => ids.has(i)).map((f) => f.uri)
      );
    }
    if (msg.action === 'acceptAll' || msg.action === 'rejectAll' || msg.action === 'undo') {
      try {
        if (msg.version !== this.version) return;
        if (msg.action === 'undo') return await v.commands.executeCommand('vibeReview.undo');
        if (!Array.isArray(msg.ids) || !msg.ids.length) return;
        const ids = new Set(msg.ids);
        const files = this.rows.filter((row, i) => ids.has(i) && row.state === 'pending');
        const expected = new Map<string, string>();
        for (const row of files) {
          const file = key(row.uri);
          const stamp =
            (file === this.selected ? this.currentStamp : undefined) ?? this.stats.get(file)?.stamp;
          if (stamp) expected.set(file, stamp);
        }
        if (files.length) await v.commands.executeCommand('vibeReview.' + msg.action, { files, expected });
      } finally {
        this.send({ kind: 'batchEnd' });
      }
      return;
    }
    if (msg.version !== this.version || !Number.isInteger(msg.id)) return;
    const row = this.rows[msg.id!];
    if (!row) return;
    if (msg.action === 'select') {
      this.selected = key(row.uri);
      await this.detail(msg.id!, this.version);
      return;
    }
    if (msg.action === 'compare')
      return v.commands.executeCommand(
        row.state === 'conflict'
          ? 'workbench.view.scm'
          : row.state === 'pending'
            ? 'vibeReview.open'
            : 'vibeReview.compare',
        row.uri
      );
    if (msg.action === 'source') return v.commands.executeCommand('vibeReview.source', row.uri, msg.line);
    if (msg.action === 'resumeFile' && row.state === 'reviewed')
      return v.commands.executeCommand('vibeReview.resumeFile', row.uri);
    if (
      row.state !== 'pending' ||
      this.selected !== key(row.uri) ||
      !this.currentStamp ||
      msg.stamp !== this.currentStamp
    )
      return;
    if (!['accept', 'reject', 'acceptFile', 'rejectFile', 'open'].includes(msg.action)) return;
    if (!msg.action.endsWith('File') && (!Number.isInteger(msg.index) || msg.index! < 0)) return;
    const result = await v.commands.executeCommand('vibeReview.' + msg.action, {
      uri: row.uri,
      stamp: msg.stamp,
      index: msg.index,
    });
    if (result === false) this.update();
  }

  private send(data: object) {
    if (this.panel?.visible) void this.panel.webview.postMessage(data);
  }

  update() {
    if (!this.panel?.visible || !this.ready) return;
    const version = ++this.version;
    const order = { pending: 0, conflict: 1, reviewed: 2, staged: 3 };
    this.rows = Array.from(this.tree.rows.values()).sort(
      (a, b) =>
        (this.tree.recent ? (b.modified ?? 0) - (a.modified ?? 0) : 0) ||
        order[a.state] - order[b.state] ||
        key(a.uri).localeCompare(key(b.uri))
    );
    for (const file of this.stats.keys()) if (!this.tree.rows.has(file)) this.stats.delete(file);
    const files = this.rows.map((row, id) => ({
      id,
      checked: this.tree.selected.has(key(row.uri)),
      canResume: row.state === 'reviewed' && this.store.session.anchors.has(key(row.uri)),
      name: path.basename(key(row.uri)),
      category: changeKind(row),
      path: v.workspace.asRelativePath(row.uri, true).split(path.sep).join('/'),
      state: row.state,
      dirty: row.dirty,
      fresh: row.fresh,
      missing: row.missing,
      staged: row.staged,
    }));
    const selected = Math.max(
      0,
      this.rows.findIndex((row) => key(row.uri) === this.selected)
    );
    this.selected = this.rows.length ? key(this.rows[selected].uri) : undefined;
    this.send({
      kind: 'files',
      recent: this.tree.recent,
      version,
      files,
      categories,
      selected,
      round: this.store.session.started,
      canUndo: this.store.session.canUndo,
    });
    if (this.rows.length) {
      void this.detail(selected, version);
      void this.scan(version);
    }
  }

  private async scan(version: number) {
    const rows = this.rows;
    const pending = rows.map((row, id) => ({ row, id })).filter((x) => x.row.state === 'pending');
    for (const batch of this.store.versionBatches(pending, ({ row }) => key(row.uri))) {
      if (version !== this.version || !this.panel?.visible) return;
      const paths = batch
        .filter(
          ({ row }) =>
            !(row.fresh && !row.dirty && !row.staged) && !this.store.session.anchors.has(key(row.uri))
        )
        .map(({ row }) => key(row.uri));
      const versions = await this.store.indexVersions(paths).catch(() => new Map<string, Anchor>());
      for (let i = 0; i < batch.length; i += 4) {
        if (version !== this.version || !this.panel?.visible) return;
        const list = await Promise.all(
          batch.slice(i, i + 4).map(async ({ row, id }) => {
            try {
              // Already classified as untracked by vscode.git. Actions still re-check the index.
              if (row.fresh && !row.dirty && !row.staged && !this.store.session.anchors.has(key(row.uri))) {
                const root = this.store.repo(row.uri).rootUri.fsPath;
                const disk = await readDisk(root, key(row.uri));
                const value = totals(blocks(null, disk));
                if (version === this.version)
                  this.stats.set(key(row.uri), { stamp: token('missing', null, disk, disk), value });
                return { id, value };
              }
              const s = await this.store.snapshot(row.uri, false, versions.get(key(row.uri)));
              const file = key(row.uri),
                cached = this.stats.get(file);
              const value = cached?.stamp === s.stamp ? cached.value : totals(changes(s));
              if (version === this.version) this.stats.set(file, { stamp: s.stamp, value });
              return { id, value };
            } catch {
              if (version === this.version) this.stats.delete(key(row.uri));
              return { id, value: null };
            }
          })
        );
        if (version === this.version) this.send({ kind: 'stats', version, list });
      }
    }
  }

  private async detail(id: number, version: number) {
    const row = this.rows[id];
    const selection = ++this.selection;
    this.currentStamp = undefined;
    const current = () => version === this.version && selection === this.selection;
    try {
      if (row.state === 'conflict') throw new Error('此文件存在合并冲突，请在源代码管理中解决。');
      const s = await this.store.snapshot(row.uri);
      const base = row.state === 'pending' ? s.base : await this.store.head(row.uri);
      if (!current()) return;
      const parts = row.state === 'pending' ? changes(s) : blocks(base, s.current, key(row.uri));
      const value = totals(parts);
      this.currentStamp = s.stamp;
      this.send({
        kind: 'detail',
        version,
        id,
        stamp: s.stamp,
        value,
        missing: s.current === null,
        fresh: base === null,
        parts: chunks(base, s.current, parts),
      });
    } catch (e) {
      if (current()) this.send({ kind: 'detail', version, id, error: (e as Error).message });
    }
  }
}
