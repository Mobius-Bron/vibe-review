import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { token } from '../src/git';
import { Archive, checkpoint, changesSince, comparePoints, retain, type FileVersion } from '../src/archive';
import { blocks, Session } from '../src/review';
import { chunks } from '../src/presentation';
import { unify } from '../src/unified';

const initial = { id: 'abc', text: 'one' };
const f = (file: string, before: string | null, after: string | null, id = 'abc'): FileVersion => ({
  file,
  before,
  after,
  id,
});
test('compressed archive restores partial decisions, reopening and undo by branch', async () => {
  const root = path.resolve('.test');
  const dir = await fs.mkdtemp(path.join(root, 'archive-'));
  try {
    const store = new Archive(dir);
    const session = new Session();
    session.start(new Map([['a', initial]]));
    session.accept('a', { id: 'abc', text: 'two' });
    session.acceptMany(
      new Map([
        ['a', { id: 'abc', text: 'three' }],
        ['b', { id: 'missing', text: 'new' }],
      ])
    );
    const entry = checkpoint('manual', '检查点', '中文备注', [f('a', 'one', 'two')]);
    await store.write('main', { entries: [entry], review: session.serialize() });
    const restore = new Session();
    const reopened = await new Archive(dir).read('main');
    restore.load(reopened.review);
    assert.equal(restore.started, true);
    assert.equal(reopened.entries[0].note, '中文备注');
    assert.deepEqual(restore.undo(), ['a', 'b']);
    assert.equal(restore.anchors.get('a')?.text, 'two');
    assert.deepEqual(restore.undo(), ['a']);
    assert.deepEqual(restore.anchors.get('a'), initial);
    assert.deepEqual((await store.read('other')).entries, []);
    await Promise.all([store.write('main', { entries: [entry] }), store.write('main', { entries: [] })]);
    assert.deepEqual((await store.read('main')).entries, []);
  } finally {
    if (path.dirname(dir) === root && path.basename(dir).startsWith('archive-'))
      await fs.rm(dir, { recursive: true, force: true });
  }
});
test('migrate 500 saved approvals, then persist and undo a large single file and batch', async () => {
  const root = path.resolve('.test');
  const dir = await fs.mkdtemp(path.join(root, 'archive-'));
  try {
    const scope = 'legacy';
    const vault = new Archive(dir);
    const old = new Session();
    old.acceptMany(new Map(Array.from({ length: 500 }, (_, i) => [String(i), initial])));
    const legacy = { schema: 1, entries: [], review: old.serialize() };
    const legacyFile = path.join(
      dir,
      createHash('sha256')
        .update(JSON.stringify([scope]))
        .digest('hex') + '.json.gz'
    );
    await fs.writeFile(legacyFile, gzipSync(JSON.stringify(legacy)));
    const s = new Session();
    s.load((await vault.read(scope)).review);
    assert.equal(s.anchors.size, 500);
    const big = 'a'.repeat(256 * 1024 - 1) + '🙌\r\n"\\中文\n' + 'X'.repeat(17 * 1024 * 1024);
    assert.equal(
      token(big, null, ''),
      createHash('sha256')
        .update(JSON.stringify([big, null, '']))
        .digest('hex')
    );
    s.accept('large', { id: 'large', text: big });
    const batch = new Map(
      Array.from({ length: 1200 }, (_, i) => ['new' + i, { id: 'missing', text: 'line ' + i }])
    );
    batch.set('large', { id: 'large', text: 'new' });
    s.acceptMany(batch);
    const backup = checkpoint('backup', 'large', '中国', [
      f('large', big, big),
      f('empty', null, ''),
      ...Array.from(batch, ([name, a]) => f(name, null, a.text)),
    ]);
    backup.point = backup.files;
    const entries = retain([backup], 30);
    assert.equal(entries.length, 1);
    await vault.write(scope, { entries, review: s.serialize() });
    const read = await new Archive(dir).read(scope);
    assert.equal(read.entries[0].files[0].after, big);
    assert.equal(read.entries[0].files[1].after, '');
    assert.equal(read.entries[0].files[1].before, null);
    const reopened = new Session();
    reopened.load(read.review);
    assert.equal(reopened.anchors.size, 1701);
    assert.equal(reopened.undo().length, 1201);
    assert.equal(reopened.anchors.get('large')?.text, big);
    assert.deepEqual(reopened.undo(), ['large']);
    assert.equal(reopened.anchors.size, 500);
    assert.equal(reopened.undo().length, 500);
  } finally {
    if (path.dirname(dir) === root && path.basename(dir).startsWith('archive-'))
      await fs.rm(dir, { recursive: true, force: true });
  }
});

test('high line counts keep the original whole-file action with a bounded preview', () => {
  const text = 'x\n'.repeat(600000);
  const edits = blocks(null, text);
  assert.equal(edits[0].added, 600000);
  assert.ok(edits[0].wholeReason);
  const preview = chunks(null, text, edits)[0];
  assert.equal(preview.rows.length, 400);
  assert.equal(preview.skipped, 599600);
});

test('Git baseline changes stay out of history while concurrent local edits survive', () => {
  const old = new Map([
    ['a', f('a', 'old', 'edit')],
    ['b', f('b', 'v1', 'local')],
  ]);
  const next = new Map([
    ['a', f('a', 'pulled', 'pulled', 'new')],
    ['b', f('b', 'v1', 'local2')],
    ['c', f('c', 'fetched', 'fetched')],
    ['d', f('d', null, 'new')],
  ]);
  assert.deepEqual(changesSince(old, next, true), [f('b', 'local', 'local2'), f('d', null, 'new')]);
  assert.deepEqual(changesSince(next, next, false), []);
  assert.deepEqual(changesSince(old, new Map([['a', f('a', 'old', 'old')]]), false), [f('a', 'edit', 'old')]);
});
test('point comparison uses accumulated content including earlier batches', () => {
  const a = checkpoint('auto', 'first', '', [f('a', 'old', 'new')]);
  const b = checkpoint('auto', 'second', '', [f('b', null, 'added')]);
  b.point = [...a.files, ...b.files];
  assert.deepEqual(comparePoints(a, b), [{ file: 'b', before: null, after: 'added' }]);
  assert.deepEqual(retain([b, a], 1), [b]);
  assert.throws(() => checkpoint('backup', 'bad', '', []));
  assert.deepEqual(checkpoint('manual', 'clean', '', []).files, []);
});
test('inline rendering covers full old and new lines, character spans and source locations', () => {
  const lines = unify('head\nx = 5;\nremoved\nlast\n', 'head\nx = 7;\nlast\n');
  assert.equal(lines.text, '  head\n− x = 5;\n− removed\n+ x = 7;\n  last');
  assert.deepEqual(lines.source, [0, 1, 1, 1, 2]);
  assert.deepEqual(
    lines.marks.map((m) => [m.line, m.start, m.end, m.added]),
    [
      [1, 6, 7, false],
      [3, 6, 7, true],
    ]
  );
  const fold = unify('old1\nold2\n', 'new\n', new Set([0]));
  assert.match(fold.text, /已折叠 2 行/);
  assert.equal(fold.parts[0].oldRows, 1);
  assert.equal(unify(null, '').text, '+ 新增空文件');
  assert.equal(unify('', null).text, '− 删除空文件');
  const large = 'a\n'.repeat(2000);
  assert.equal(unify(null, large).text.split('\n').length, 2000);
});
