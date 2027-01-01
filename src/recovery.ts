import * as v from 'vscode';
import { checkpoint, type Checkpoint } from './archive';
import { changed, restoreMissing, readDisk } from './git';
import { type Anchor, type Content, plain, same } from './review';
import { Store, assertFresh, key, docFor, type FileRow, type Snapshot } from './store';

export interface Plan {
  s: Snapshot;
  desired: Content;
}
type Confirm = (title: string, detail: string) => Promise<boolean>;
const label = (s: Snapshot) => v.workspace.asRelativePath(s.uri);

// The planned destination is the review baseline, never HEAD. This keeps staged
// edits, the round's starting point and already accepted blocks intact.
export async function rejectionPlan(store: Store, rows: FileRow[], expected?: ReadonlyMap<string, string>) {
  const files = Array.from(
    new Map(rows.filter((row) => row.state === 'pending').map((row) => [key(row.uri), row])).values()
  );
  const scope = store.scope(),
    head = store.headKey();
  const planned = new Map<FileRow, Plan>();
  await store.withVersions(files, async (row, version) => {
    try {
      const s = await store.snapshot(row.uri, true, version);
      assertFresh(s, expected?.get(key(row.uri)));
      if (!same(s.base, s.current)) planned.set(row, { s, desired: s.base });
    } catch (e) {
      throw new Error(
        v.workspace.asRelativePath(row.uri) +
          ' 无法安全打回，尚未改动文件。请刷新或只勾选其他文件。' +
          (e as Error).message
      );
    }
  });
  if (store.scope() !== scope || store.headKey() !== head) throw new Error(changed);
  return files.filter((row) => planned.has(row)).map((row) => planned.get(row)!);
}

export async function recover(
  store: Store,
  plan: Plan[],
  action: string,
  confirm: Confirm,
  backup: (entry: Checkpoint) => Promise<void>
) {
  if (!plan.length) {
    v.window.setStatusBarMessage('没有需要恢复的差异。', 3000);
    return 0;
  }
  const scope = store.scope(),
    head = store.headKey();
  const dirty = plan.find((p) => p.s.dirty);
  if (dirty) throw new Error(label(dirty.s) + ' 尚未保存，请先保存后再操作。');
  const names = plan.map(
    ({ s, desired }) =>
      (desired === null ? '移到回收站 ' : s.current === null ? '新建 ' : '替换并保存 ') + label(s)
  );
  const drops = plan.filter((x) => x.desired === null).length;
  const detail =
    '将先备份当前版本，然后把结果写入磁盘。' +
    (action.startsWith('打回') ? '只处理待审部分，保留已确认的代码和 Git 暂存区。' : '') +
    (drops ? ' 其中 ' + drops + ' 个文件将移到回收站。' : '') +
    '\n\n' +
    names.join('\n');
  if (!(await confirm(action + ' · ' + plan.length + ' 个文件', detail))) return 0;
  const checkScope = () => {
    if (scope !== store.scope() || head !== store.headKey()) throw new Error(changed);
  };
  const check = async (s: Snapshot, version?: Anchor) => {
    checkScope();
    const now = await store.snapshot(s.uri, true, version);
    assertFresh(now, s.stamp);
    if (now.dirty) throw new Error(changed);
  };
  // Preflight the entire set before a single backup or write. The write loop
  // below rechecks the live index and disk separately immediately before each edit.
  for (const batch of store.versionBatches(plan, (p) => key(p.s.uri))) {
    const versions = await store.indexVersions(batch.map((p) => key(p.s.uri)));
    for (const { s } of batch) await check(s, versions.get(key(s.uri)));
  }
  await backup(
    checkpoint(
      'backup',
      action + '前备份',
      '恢复此快照可找回操作前的内容。',
      plan.map(({ s, desired }) => ({ file: key(s.uri), id: s.id, before: desired, after: s.current }))
    )
  );
  let count = 0;
  try {
    for (const { s, desired } of plan) {
      if (s.current === null || desired === null) {
        await check(s);
        if (desired === null) await v.workspace.fs.delete(s.uri, { recursive: false, useTrash: true });
        else await restoreMissing(s.root, key(s.uri), desired);
      } else {
        const doc = docFor(s.uri) ?? (await v.workspace.openTextDocument(s.uri));
        await check(s);
        const edit = new v.WorkspaceEdit();
        edit.replace(s.uri, new v.Range(0, 0, doc.lineCount, 0), plain(desired));
        if (!(await v.workspace.applyEdit(edit))) throw new Error(changed);
        const version = doc.version;
        const disk = await readDisk(s.root, key(s.uri));
        checkScope();
        if (
          doc.isClosed ||
          doc.version !== version ||
          !same(desired, doc.getText()) ||
          (disk !== s.disk && !same(desired, disk))
        )
          throw new Error(changed);
        if (doc.isDirty && !(await doc.save())) throw new Error('保存失败。');
        if (!same(await readDisk(s.root, key(s.uri)), desired))
          throw new Error('保存时文件内容被修改，请检查保存时格式化设置。');
      }
      count++;
    }
  } catch (e) {
    throw new Error('已处理 ' + count + ' 个文件后停止，操作前备份已保留。' + String(e));
  } finally {
    await store.refresh();
  }
  return count;
}
