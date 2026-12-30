import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { blocks, oldLines, advance, lines, plain, type Block } from '../src/review';
import { unify } from '../src/unified';
import { chunks, totals } from '../src/presentation';

const diff = (old: string, next: string) => blocks(old, next, 'Table.CSV');
function reject(old: string, next: string, part: Block) {
  if (part.csv?.column) return oldLines(old, part);
  const rows = lines(next);
  rows.splice(part.newStart, part.added, oldLines(old, part));
  return rows.join('');
}

test('UE-style table: 1,700 records, one default column and 35 unrelated value edits', () => {
  const prev = ['---,Kind,Description'],
    curr = ['---,Kind,Description,NewField'];
  for (let i = 0; i < 1700; i++) {
    const note = '"中文, ""quoted"" ' + '.'.repeat(450) + '"';
    prev.push(i + ',old,' + note);
    curr.push(i + ',' + (i % 49 === 0 ? 'changed' : 'old') + ',' + note + ',()');
  }
  const a = prev.join('\n') + '\n',
    b = '\uFEFF' + curr.join('\r\n') + '\r\n';
  const changes = diff(a, b);
  assert.equal(changes.length, 36);
  assert.equal(changes[0].csv?.column, true);
  assert.deepEqual(totals(changes), { added: 1701, removed: 1701, count: 36 });
  const preview = chunks(a, b, changes);
  assert.equal(preview.length, 36);
  assert.match(preview[0].rows[1][3], /NewField.*1700.*\(\)/);
  assert.equal(preview[1].rows[0][3], 'Kind = old');
  assert.equal(preview[1].rows[1][3], 'Kind = changed');
  assert.ok(!JSON.stringify(preview).includes('.'.repeat(450)));
  const inline = unify(a, b, new Set(), changes);
  assert.equal(inline.parts.length, 36);
  assert.ok(inline.text.includes('− 0,old,'));
  assert.ok(inline.text.includes(',()\n+ 0,changed,'));
  const firstColumn = advance(a, b, changes[0])!;
  assert.ok(firstColumn.startsWith('\uFEFF---,Kind,Description,NewField\r\n'));
  assert.equal(diff(firstColumn, b).length, 35);
  const recordFirst = advance(a, b, changes[1])!;
  assert.ok(recordFirst.startsWith('\uFEFF---,Kind,Description\r\n0,changed,'));
  assert.ok(
    advance(firstColumn, b, diff(firstColumn, b)[0]) === advance(recordFirst, b, diff(recordFirst, b)[0])
  );
  const noColumn = reject(a, b, changes[0]);
  assert.equal(diff(a, noColumn).length, 35);
  assert.ok(noColumn.startsWith('---,Kind,Description\n0,changed,'));
  const noRow = reject(a, b, changes[1]);
  assert.ok(noRow.startsWith('---,Kind,Description,NewField\n0,old,'));
  assert.ok(noRow.split('\n')[1].endsWith(',()'));
  assert.equal(diff(a, noRow).length, 35);
});

test('interior column insert and removal commute with row edits without changing quoted tokens', () => {
  const old = 'id,value\n"A,B","x""y"\nB,z';
  const next = 'id,extra,value\n"A,B","a,b",new\nB,"a,b",z';
  for (const [a, b] of [
    [old, next],
    [next, old],
  ]) {
    const [col, row] = diff(a, b);
    assert.ok(col.csv?.column);
    const base = advance(a, b, col)!;
    assert.equal(advance(base, b, diff(base, b)[0]), b);
    const rowOnly = advance(a, b, row)!;
    assert.equal(rowOnly, reject(a, b, col));
    assert.equal(base, reject(a, b, row));
    assert.equal(reject(a, rowOnly, diff(a, rowOnly)[0]), a);
  }
});

test('multiline fields remain intact, row offsets and terminal line breaks are reversible', () => {
  const a = 'id,value\n1,"a\nb"\n2,x\n3,z\n',
    b = 'id,value\n1,"a\nb\nc"\n2,y\n3,z\n';
  const parts = diff(a, b);
  assert.equal(parts.length, 2);
  assert.deepEqual(
    parts.map((p) => [p.oldStart, p.newStart, p.removed, p.added]),
    [
      [1, 1, 2, 3],
      [3, 4, 1, 1],
    ]
  );
  assert.equal(reject(a, b, parts[0]), 'id,value\n1,"a\nb"\n2,y\n3,z\n');
  assert.equal(advance(a, b, parts[1]), 'id,value\n1,"a\nb"\n2,y\n3,z\n');
  for (const [before, after] of [
    ['id,x\n1,v', 'id,x\n1,v\n2,y'],
    ['id,x\n1,v\n2,y', 'id,x\n1,v'],
  ]) {
    const changes = diff(before, after);
    assert.equal(changes.length, 1);
    assert.equal(advance(before, after, changes[0]), after);
    assert.equal(reject(before, after, changes[0]), before);
  }
});

test('ambiguous structural, reordered and malformed tables require explicit whole file decisions', () => {
  const a = 'id,x\n1,a\n2,b\n';
  for (const b of ['id,x,y\n1,a,1\n2,b,2\n', 'id,x\n2,b\n1,a\n', 'id,x\n1,"oops\n', 'id,x\n1,a,z\n2,b\n']) {
    const changes = diff(a, b);
    assert.equal(changes.length, 1);
    assert.ok(changes[0].wholeReason);
    assert.throws(() => advance(a, b, changes[0]));
    assert.equal(advance(a, b), b);
    assert.ok(chunks(a, b, changes)[0].wholeReason);
  }
});
test('large non-CSV replacements retain whole-file review when bounded diff stops', () => {
  const a = 'base\n'.repeat(1800),
    b = 'other\n'.repeat(1800);
  const changes = blocks(a, b);
  assert.equal(changes.length, 1);
  assert.ok(changes[0].wholeReason);
  assert.equal(plain(advance(a, b)), b);
});
