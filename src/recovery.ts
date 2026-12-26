import * as v from 'vscode';
import { checkpoint, type Checkpoint } from './archive';
import { changed, restoreMissing, readDisk } from './git';
import { type Content, plain, same } from './review';
import { Store, assertFresh, key, docFor, type Snapshot } from './store';

export interface Plan {
  s: Snapshot;
  desired: Content;
}
type Confirm = (title: string, detail: string) => Promise<boolean>;
const label = (s: Snapshot) => v.workspace.asRelativePath(s.uri);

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
  if (plan.length > 500) throw new Error('单次操作最多 500 个文件。');
  const names = plan.map(
    ({ s, desired }) =>
      (desired === null ? '移到回收站 ' : s.current === null ? '新建 ' : '替换并保存 ') + label(s)
  );
  const drops = plan.filter((x) => x.desired === null).length;
  const detail =
    '将先备份当前版本，然后把结果写入磁盘。' +
    (drops ? ' 其中 ' + drops + ' 个文件将移到回收站。' : '') +
    '\n\n' +
    names.join('\n');
  if (!(await confirm(action + ' · ' + plan.length + ' 个文件', detail))) return 0;
  const checkScope = () => {
    if (scope !== store.scope() || head !== store.headKey()) throw new Error(changed);
  };
  const check = async (s: Snapshot) => {
    checkScope();
    const now = await store.snapshot(s.uri, true);
    assertFresh(now, s.stamp);
    if (now.dirty) throw new Error(changed);
  };
  for (const { s } of plan) await check(s);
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
