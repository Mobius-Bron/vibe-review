import * as v from 'vscode';
import { unify } from './unified';
import { key, Store, changes, type Snapshot } from './store';
import { label } from './review';
import { changed } from './git';

export const inlineScheme = 'vibe-inline';
interface Model {
  stamp: string;
  uri: v.Uri;
  folded: Set<number>;
  data: ReturnType<typeof unify>;
}
function color(added: boolean, word: boolean) {
  return v.window.createTextEditorDecorationType({
    isWholeLine: !word,
    backgroundColor: added ? (word ? '#29c75e57' : '#28b65e35') : word ? '#f447535b' : '#f0455035',
    overviewRulerColor: word ? undefined : added ? '#36b768' : '#ee5555',
    overviewRulerLane: v.OverviewRulerLane.Left,
  });
}
export class Inline implements v.TextDocumentContentProvider, v.CodeLensProvider {
  private models = new Map<string, Model>();
  private changed = new v.EventEmitter<v.Uri>();
  private lenses = new v.EventEmitter<void>();
  private types = [color(false, false), color(true, false), color(false, true), color(true, true)];
  readonly onDidChange = this.changed.event;
  readonly onDidChangeCodeLenses = this.lenses.event;
  constructor(
    private store: Store,
    context: v.ExtensionContext
  ) {
    context.subscriptions.push(
      this.changed,
      this.lenses,
      ...this.types,
      v.workspace.registerTextDocumentContentProvider(inlineScheme, this),
      v.languages.registerCodeLensProvider({ scheme: inlineScheme }, this),
      v.window.onDidChangeVisibleTextEditors(() => this.paint()),
      v.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme === inlineScheme) this.paint();
      }),
      v.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.scheme === inlineScheme) this.models.delete(key(d.uri));
      })
    );
  }
  private set(s: Snapshot, folded = new Set<number>()) {
    const model = { uri: s.uri, stamp: s.stamp, folded, data: unify(s.base, s.current, folded, changes(s)) };
    this.models.set(key(s.uri), model);
    return model;
  }
  async provideTextDocumentContent(uri: v.Uri) {
    const model = this.models.get(key(uri)) ?? this.set(await this.store.snapshot(v.Uri.file(uri.fsPath)));
    return model.data.text;
  }
  async open(s: Snapshot, index = 0) {
    const uri = s.uri.with({ scheme: inlineScheme });
    const model = this.set(s);
    this.changed.fire(uri);
    const line = model.data.parts[index]?.start ?? 0;
    await v.window.showTextDocument(uri, { preview: false, selection: new v.Range(line, 0, line, 0) });
    this.paint();
    this.lenses.fire();
  }
  async sync() {
    for (const doc of v.workspace.textDocuments) {
      if (doc.uri.scheme !== inlineScheme) continue;
      try {
        const s = await this.store.snapshot(v.Uri.file(doc.uri.fsPath));
        if (doc.isClosed || this.models.get(key(doc.uri))?.stamp === s.stamp) continue;
        this.set(s);
        this.changed.fire(doc.uri);
      } catch {
        this.models.delete(key(doc.uri));
      }
    }
    this.paint();
    this.lenses.fire();
  }
  private paint() {
    for (const editor of v.window.visibleTextEditors) {
      const doc = editor.document;
      if (doc.uri.scheme !== inlineScheme) continue;
      const ranges: v.Range[][] = [[], [], [], []];
      const data = this.models.get(key(doc.uri))?.data;
      if (data && v.workspace.getConfiguration('vibeReview').get('highlights', true)) {
        for (const part of data.parts) {
          const mid = part.start + part.oldRows;
          const span = (start: number, end: number) =>
            new v.Range(new v.Position(start, 0), doc.lineAt(Math.min(doc.lineCount - 1, end)).range.end);
          if (part.oldRows) ranges[0].push(span(part.start, mid - 1));
          if (part.added) ranges[1].push(span(mid, part.end - 1));
          if (!part.added && !part.removed)
            ranges[data.text.startsWith('+') ? 1 : 0].push(new v.Range(part.start, 0, part.start, 0));
        }
        for (const m of data.marks) ranges[m.added ? 3 : 2].push(new v.Range(m.line, m.start, m.line, m.end));
      }
      this.types.forEach((type, i) => editor.setDecorations(type, ranges[i]));
    }
  }
  provideCodeLenses(doc: v.TextDocument) {
    const m = this.models.get(key(doc.uri));
    if (!m || !v.workspace.getConfiguration('vibeReview').get('codeLens', true)) return [];
    const result: v.CodeLens[] = [];
    const entry = (line: number, id: string, title: string, ...args: unknown[]) =>
      result.push(
        new v.CodeLens(new v.Range(line, 0, line, 0), { command: 'vibeReview.' + id, title, arguments: args })
      );
    if (!m.data.parts.length) entry(0, 'source', '$(check-all) 无待审改动 · 返回源码', m.uri);
    for (const [index, p] of m.data.parts.entries()) {
      const target = { uri: m.uri, index, stamp: m.stamp };
      entry(p.start, 'source', '$(go-to-file) 编辑源码  ' + label(p), m.uri, p.newStart);
      entry(
        p.start,
        p.wholeReason ? 'acceptFile' : 'accept',
        '$(check) 确认' + (p.wholeReason ? '本文件' : p.csv?.column ? '整列' : ''),
        target
      );
      entry(
        p.start,
        p.wholeReason ? 'rejectFile' : 'reject',
        '$(discard) 打回' + (p.wholeReason ? '本文件' : p.csv?.column ? '整列' : ''),
        target
      );
      if (p.removed) entry(p.start, 'fold', p.folded ? '展开删除' : '折叠删除', target);
      entry(p.start, 'prev', '$(arrow-up) 上一处', target);
      entry(p.start, 'next', '$(arrow-down) 下一处', target);
    }
    return result;
  }
  fold(uri: v.Uri, index?: number, stamp?: string) {
    const m = this.models.get(key(uri));
    if (!m || m.stamp !== stamp || index === undefined) throw new Error(changed);
    if (m.folded.has(index)) m.folded.delete(index);
    else m.folded.add(index);
    return this.store.snapshot(uri).then((s) => {
      if (s.stamp !== stamp) throw new Error(changed);
      this.set(s, m.folded);
      this.changed.fire(uri.with({ scheme: inlineScheme }));
      this.lenses.fire();
    });
  }
  target() {
    const editor = v.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== inlineScheme) return;
    const m = this.models.get(key(editor.document.uri));
    if (!m) throw new Error(changed);
    const line = editor.selection.active.line;
    const index = m.data.parts.findIndex((p) => p.start <= line && p.end > line);
    return {
      uri: m.uri,
      stamp: m.stamp,
      index: index < 0 ? undefined : index,
      line: m.data.source[line] ?? 0,
      cursor: line,
      stops: m.data.parts.map((p) => ({ line: p.start, count: p.end - p.start })),
    };
  }
  advance(uri: v.Uri, index: number) {
    const m = this.models.get(key(uri)),
      editor = v.window.activeTextEditor;
    if (!m || !editor || editor.document.uri.scheme !== inlineScheme || key(editor.document.uri) !== key(uri))
      return;
    const line = (m.data.parts[index] ?? m.data.parts[0])?.start;
    if (line === undefined) return;
    editor.selection = new v.Selection(line, 0, line, 0);
    editor.revealRange(editor.selection, v.TextEditorRevealType.InCenterIfOutsideViewport);
  }
}
