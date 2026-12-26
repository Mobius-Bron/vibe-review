export type ChangeKind = 'added' | 'modified' | 'deleted' | 'conflict';

type Change = {
  state: 'conflict' | 'staged' | 'reviewed' | 'pending';
  fresh: boolean;
  missing?: boolean;
};

export const categories = [
  { kind: 'added', label: '新增文件', icon: 'diff-added', color: 'gitDecoration.addedResourceForeground' },
  {
    kind: 'modified',
    label: '修改文件',
    icon: 'diff-modified',
    color: 'gitDecoration.modifiedResourceForeground',
  },
  {
    kind: 'deleted',
    label: '删除文件',
    icon: 'diff-removed',
    color: 'gitDecoration.deletedResourceForeground',
  },
  {
    kind: 'conflict',
    label: '合并冲突',
    icon: 'warning',
    color: 'gitDecoration.conflictingResourceForeground',
  },
] as const;

export function changeKind(row: Change): ChangeKind {
  if (row.state === 'conflict') return 'conflict';
  if (row.missing) return 'deleted';
  return row.fresh ? 'added' : 'modified';
}

export function groupFiles<T extends Change>(rows: T[], onlyPending = false) {
  return categories
    .map((category) => {
      const all = rows.filter((row) => changeKind(row) === category.kind);
      const waiting = all.filter((row) => row.state === 'pending');
      return { ...category, files: onlyPending ? waiting : all, pending: waiting.length };
    })
    .filter((group) => group.files.length > 0);
}
