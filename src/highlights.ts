import * as v from 'vscode';
import { lineOf, lines, plain } from './review';
import { removedPreview } from './presentation';
import { changes, key, type Store, type FileRow } from './store';

function background(added: boolean) {
  return v.window.createTextEditorDecorationType({
    isWholeLine: true,
    rangeBehavior: v.DecorationRangeBehavior.ClosedClosed,
    light: { backgroundColor: added ? '#16a34a26' : '#dc262623' },
    dark: { backgroundColor: added ? '#35bc6533' : '#f5505636' },
    overviewRulerColor: added ? '#39b66fcc' : '#ec535bcc',
    overviewRulerLane: v.OverviewRulerLane.Left,
  });
}

function isDiff(editor: v.TextEditor) {
  const input = v.window.tabGroups.all.find((g) => g.viewColumn === editor.viewColumn)?.activeTab?.input;
  return input instanceof v.TabInputTextDiff && input.modified.toString() === editor.document.uri.toString();
}

function span(doc: v.TextDocument, start: number, count: number) {
  const first = Math.min(start, doc.lineCount - 1);
  return new v.Range(
    new v.Position(first, 0),
    doc.lineAt(Math.min(first + count - 1, doc.lineCount - 1)).range.end
  );
}

export class Highlights implements v.Disposable {
  private readonly green = background(true);
  private readonly red = background(false);
  private readonly tag = v.window.createTextEditorDecorationType({
    rangeBehavior: v.DecorationRangeBehavior.ClosedClosed,
    dark: { after: { backgroundColor: '#f8514940', color: '#ffb3b3', margin: '0 0 0 2em' } },
    light: { after: { backgroundColor: '#ffdddd', color: '#9c2026', margin: '0 0 0 2em' } },
    overviewRulerColor: '#ec535bcc',
    overviewRulerLane: v.OverviewRulerLane.Left,
  });
  private readonly deletion = v.window.createTextEditorDecorationType({
    isWholeLine: true,
    border: '1px solid #ef575fbb',
    borderWidth: '1px 0 0 0',
  });
  private readonly endDeletion = v.window.createTextEditorDecorationType({
    isWholeLine: true,
    border: '1px solid #ef575fbb',
    borderWidth: '0 0 1px 0',
  });
  private revision = 0;
  private readonly types = [this.green, this.red, this.tag, this.deletion, this.endDeletion];
  constructor(private readonly store: Store) {}

  dispose() {
    this.revision++;
    for (const t of this.types) t.dispose();
  }

  async paint(rows: Map<string, FileRow>) {
    const revision = ++this.revision;
    const enabled = v.workspace.getConfiguration('vibeReview').get('highlights', true);
    const snapshots = new Map<string, ReturnType<Store['snapshot']>>();
    await Promise.all(
      v.window.visibleTextEditors.map(async (editor) => {
        const doc = editor.document,
          version = doc.version;
        const left = doc.uri.scheme === 'vibe-review' && doc.uri.query === 'base';
        if (!left && doc.uri.scheme !== 'file') return;
        const uri = left ? doc.uri.with({ scheme: 'file', query: '' }) : doc.uri;
        const file = key(uri);
        const clear = () => {
          for (const t of this.types) editor.setDecorations(t, []);
        };
        if (!enabled || rows.get(file)?.state !== 'pending') {
          clear();
          return;
        }
        try {
          if (!snapshots.has(file)) snapshots.set(file, this.store.snapshot(uri));
          const s = await snapshots.get(file)!;
          if (revision !== this.revision || doc.isClosed || doc.version !== version) return;
          if (plain(doc.getText()) !== plain(left ? s.base : s.current)) {
            clear();
            return;
          }
          const added: v.Range[] = [],
            removed: v.Range[] = [],
            tags: v.DecorationOptions[] = [],
            marks: v.Range[] = [],
            ends: v.Range[] = [];
          const showPreview = !left && !isDiff(editor);
          const parts = changes(s);
          const before = showPreview ? lines(s.base, parts[0]?.wholeReason ? 20 : undefined) : [];
          for (const part of parts) {
            if (left) {
              if (part.removed) removed.push(span(doc, part.oldStart, part.removed));
              continue;
            }
            if (part.added) added.push(span(doc, part.newStart, part.added));
            if (!part.removed || !showPreview) continue;
            const line = lineOf(part, doc.lineCount);
            const range = doc.lineAt(line).range;
            const hover = new v.MarkdownString(
              part.csv || part.wholeReason ? '**改动说明**' : '**删除 ' + part.removed + ' 行**'
            );
            if (part.csv?.preview) hover.appendText('\n' + part.csv.preview.join('\n→ ') + '\n');
            if (part.wholeReason) hover.appendText(part.wholeReason + '，仅支持整文件处理。');
            const old = before.slice(part.oldStart, part.oldStart + Math.min(20, part.removed)).join('');
            hover.appendCodeblock(old.slice(0, 2400), doc.languageId);
            if (part.removed > 20 || old.length > 2400)
              hover.appendText('在改动总览或左右对比中查看完整内容。');
            tags.push({
              range,
              hoverMessage: hover,
              renderOptions: { after: { contentText: removedPreview(before, part) } },
            });
            if (!part.added) (part.newStart >= doc.lineCount ? ends : marks).push(range);
          }
          editor.setDecorations(this.green, added);
          editor.setDecorations(this.red, removed);
          editor.setDecorations(this.tag, tags);
          editor.setDecorations(this.deletion, marks);
          editor.setDecorations(this.endDeletion, ends);
        } catch {
          if (revision === this.revision && !doc.isClosed) clear();
        }
      })
    );
  }
}
