import { test } from 'node:test';
import { adjacent, surrounding } from '../src/navigation';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Session, advance, blocks, lineOf, oldLines, plain, same, withStyle, lines } from '../src/review';
import { chunks, totals, removedPreview, fileCounts, countLabel } from '../src/presentation';
import { parseNumstat } from '../src/git';
import { isBinaryPath, supportsBytes } from '../src/content';

test('skip UE packages and binary images, keep editable project and shader sources', () => {
  for (const file of [
    'BP_主角.UASSET',
    'Level.umap',
    'mesh.uexp',
    'x.ubulk',
    'x.uptnl',
    'chunk.ucas',
    'chunk.utoc',
    'logo.PNG',
    'x.jpeg',
    'x.webp',
    'icon.ico',
    'x.exr',
    'Albedo.tga',
  ])
    assert.ok(isBinaryPath(file), file);
  for (const file of [
    'Game.uproject',
    'Plugin.uplugin',
    'Shader.ush',
    'Shader.usf',
    'A.cpp',
    'A.h',
    'Build.cs',
    'Default.ini',
    'Logo.svg',
    'README',
    'example.png.txt',
  ])
    assert.ok(!isBinaryPath(file), file);
});

test('detect unexpected binary content without relying on a filename or NUL in the prefix', () => {
  for (const data of [
    Buffer.from([1, 2, 3]),
    Buffer.from([255, 254, 130]),
    Buffer.from('x'.repeat(15000) + '\0'),
    Buffer.from('GIF89a'),
    Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:123\n'),
    Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 65), Buffer.from([0])]),
  ])
    assert.ok(!supportsBytes(data));
  for (const text of ['', '\t中文😀\r\n', '<svg/>', '\uFEFF# 测试\n', '{}', 'contains the word binary'])
    assert.ok(supportsBytes(Buffer.from(text)));
});

test('whole-file totals count logical lines and preserve blank lines without a phantom last line', () => {
  for (const [text, expected] of [
    ['', 0],
    ['\n', 1],
    ['hello', 1],
    ['1\r\n2\r\n', 2],
    ['\uFEFF1\n\n3', 3],
    ['😀\n末行', 2],
  ] as const) {
    assert.deepEqual(fileCounts(null, text), { added: expected, removed: 0 });
    assert.deepEqual(fileCounts(text, null), { added: 0, removed: expected });
  }
  assert.deepEqual(fileCounts('first\nlast\n', 'first\nnew\nmore\n'), { added: 2, removed: 1 });
  assert.equal(
    countLabel([{ stats: fileCounts(null, 'x\ny') }, { stats: fileCounts('file\n', null) }]),
    '+2  −1'
  );
  assert.equal(countLabel([{ stats: null }]), '未统计');
  assert.equal(countLabel([{ stats: null }, { stats: fileCounts(null, '') }]), '+0  −0 · 1 未统计');
});

test('numstat accepts Chinese names, tabs and binary markers', () => {
  const raw = '2\t3\t示例 [1].txt\0-\t-\tbinary\0' + '10\t2\twith\ttab\0';
  const got = parseNumstat(raw);
  assert.deepEqual(got.get('示例 [1].txt'), { added: 2, removed: 3 });
  assert.equal(got.get('binary'), null);
  assert.deepEqual(got.get('with\ttab'), { added: 10, removed: 2 });
});
import { Git, decode, readDisk, relative, restoreMissing, token } from '../src/git';
import { groupFiles } from '../src/groups';

test('sidebars preserve change types across staging, review and filtering without duplicates', () => {
  const rows = [
    { state: 'pending', fresh: true },
    { state: 'staged', fresh: true },
    { state: 'reviewed', fresh: false, missing: true },
    { state: 'pending', fresh: false },
    { state: 'pending', fresh: true, missing: true },
    { state: 'conflict', fresh: false, missing: true },
  ] as const;
  const all = groupFiles([...rows]);
  assert.deepEqual(
    all.map((g) => [g.kind, g.files.length, g.pending]),
    [
      ['added', 2, 1],
      ['modified', 1, 1],
      ['deleted', 2, 1],
      ['conflict', 1, 0],
    ]
  );
  assert.equal(new Set(all.flatMap((g) => g.files)).size, rows.length);
  assert.deepEqual(
    groupFiles([...rows], true).map((g) => [g.kind, g.files.length]),
    [
      ['added', 1],
      ['modified', 1],
      ['deleted', 1],
    ]
  );
  assert.deepEqual(groupFiles([]), []);
});

test('overview numbers and stacked red / green lines follow the pending baseline', () => {
  const old = 'before\nuntouched\nremove\ntail\n';
  const current = 'after\ntwo\nuntouched\ntail\n';
  const parts = blocks(old, current);
  assert.deepEqual(totals(parts), { added: 2, removed: 2, count: 2 });
  const diff = chunks(old, current, parts);
  assert.deepEqual(diff[0].rows, [
    [1, null, '-', 'before'],
    [null, 1, '+', 'after'],
    [null, 2, '+', 'two'],
    [2, 3, ' ', 'untouched'],
  ]);
  assert.deepEqual(diff[1].rows, [
    [2, 3, ' ', 'untouched'],
    [3, null, '-', 'remove'],
    [4, 4, ' ', 'tail'],
  ]);
  assert.equal(removedPreview(lines(old), parts[1]).trim(), '−1  remove');
  const accepted = advance(old, current, parts[0]);
  assert.deepEqual(totals(blocks(accepted, current)), { added: 0, removed: 1, count: 1 });
});

test('new, empty, deleted, multiline and untrusted content render as literal rows', () => {
  const data = '<b>text</b>\n\nlast';
  const plus = chunks(null, data, blocks(null, data))[0];
  assert.deepEqual(plus.rows, [
    [null, 1, '+', '<b>text</b>'],
    [null, 2, '+', ''],
    [null, 3, '+', 'last  〔行尾无换行〕'],
  ]);
  const gone = chunks(data, null, blocks(data, null))[0];
  assert.equal(gone.rows.filter((r) => r[2] === '-').length, 3);
  assert.deepEqual(chunks('', null, blocks('', null))[0].rows, []);
  const large = 'abc\n'.repeat(1000);
  const capped = chunks(null, large, blocks(null, large))[0];
  assert.equal(capped.skipped, 600);
  assert.equal(capped.added, 1000);
});

test('separate changes, partially accept, reject and retain edits', () => {
  const old = 'alpha\nbeta\ngamma\ndelta\n';
  const current = 'inserted\nalpha\nBeta\ngamma\n';
  const hunks = blocks(old, current);
  assert.deepEqual(hunks, [
    { oldStart: 0, newStart: 0, removed: 0, added: 1 },
    { oldStart: 1, newStart: 2, removed: 1, added: 1 },
    { oldStart: 3, newStart: 4, removed: 1, added: 0 },
  ]);
  const next = advance(old, current, hunks[1]);
  assert.equal(next, 'alpha\nBeta\ngamma\ndelta\n');
  assert.equal(oldLines(next, blocks(next, current)[1]), 'delta\n');
  assert.equal(blocks(next, current).length, 2);
  assert.equal(lineOf(hunks[2], 4), 3);
});

test('BOM, CRLF and trailing line breaks', () => {
  const before = '\uFEFF甲\r\n乙\r\n丙\r\n';
  const after = '\uFEFFA\r\n乙\r\nC';
  const parts = blocks(before, after);
  assert.equal(parts.length, 2);
  assert.equal(advance(before, after, parts[0]), '\uFEFFA\r\n乙\r\n丙\r\n');
  assert.equal(plain(before), '甲\n乙\n丙\n');
  assert.equal(withStyle(plain(before), before), before);
  assert.equal(blocks(before, plain(before)).length, 0);
  assert.equal(blocks('last\n', 'last').length, 1);
  assert.equal(advance('last', 'last\n', blocks('last', 'last\n')[0]), 'last\n');
});

test('missing, empty and deleted files are distinct', () => {
  assert.ok(!same('', null));
  assert.equal(blocks(null, '').length, 1);
  assert.equal(blocks('', null).length, 1);
  assert.equal(blocks(null, null).length, 0);
  assert.equal(advance('a\n', null, blocks('a\n', null)[0]), null);
  assert.equal(advance(null, 'text', blocks(null, 'text')[0]), 'text');
});

test('accepting every hunk reaches the exact original target under repeated lines', () => {
  let seed = 55;
  const number = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const make = () =>
    Array.from({ length: number(26) }, () => ['', '😀', '一', 'one', 'two'][number(5)]).join('\n');
  for (let i = 0; i < 150; i++) {
    const a = make(),
      b = make();
    let base = a;
    for (let step = 0; step < 40 && base !== b; step++) {
      const parts = blocks(base, b);
      base = advance(base, b, parts[number(parts.length)])!;
    }
    assert.equal(base, b);
  }
});

test('undo confirmation only touches this session, preserving round anchors', () => {
  const session = new Session();
  const a = { id: 'old', text: 'kept' };
  session.start(new Map([['first', a]]));
  session.accept('first', { id: a.id, text: 'accepted' });
  session.accept('second', { id: 'none', text: null });
  assert.deepEqual(session.undo(), ['second']);
  assert.equal(session.anchors.has('second'), false);
  assert.deepEqual(session.undo(), ['first']);
  assert.equal(session.anchors.get('first'), a);
  session.accept('first', { id: 'old', text: 'x' });
  session.forget('first');
  assert.deepEqual(session.undo(), []);
  session.reset();
  assert.ok(!session.started);
});

test('a batch is one reversible change and keeps earlier partial decisions', () => {
  const session = new Session();
  const before = { id: 'old', text: 'saved' };
  session.start(new Map([['file', before]]));
  session.accept('file', { id: 'old', text: 'part' });
  session.acceptMany(
    new Map([
      ['file', { id: 'old', text: 'complete' }],
      ['new', { id: 'missing', text: 'new' }],
      ['gone', { id: 'deleted', text: null }],
    ])
  );
  assert.equal(session.anchors.get('gone')?.accepted, true);
  assert.equal(session.anchors.get('new')?.accepted, true);
  session.acceptMany(new Map());
  assert.deepEqual(session.undo(), ['file', 'new', 'gone']);
  assert.equal(session.anchors.size, 1);
  assert.equal(session.anchors.get('file')?.text, 'part');
  assert.deepEqual(session.undo(), ['file']);
  assert.equal(session.anchors.get('file'), before);
  assert.equal(session.canUndo, false);
});

test('single and bulk approvals after 500 anchors remain independent undo operations', () => {
  const session = new Session();
  const item = { id: 'a', text: 'text' };
  session.acceptMany(
    new Map([
      ['a', item],
      ['b', item],
    ])
  );
  session.forget('b');
  session.acceptMany(new Map(Array.from({ length: 499 }, (_, i) => [String(i), item])));
  assert.equal(session.anchors.size, 500);
  session.accept('one-more', item);
  assert.equal(session.anchors.size, 501);
  session.acceptMany(new Map(Array.from({ length: 2048 }, (_, i) => ['other' + i, item])));
  assert.equal(session.anchors.size, 2549);
  assert.equal(session.undo().length, 2048);
  assert.deepEqual(session.undo(), ['one-more']);
  assert.equal(session.undo().length, 499);
  assert.equal(session.anchors.size, 1);
  assert.deepEqual(session.undo(), ['a']);
  assert.equal(session.anchors.size, 0);
});

test('large UTF-8 content is supported while binary, invalid UTF-8, LFS and external paths are refused', () => {
  assert.throws(() => decode(Buffer.from('a\0b')));
  assert.throws(() => decode(Buffer.from([0x81, 0xfe])));
  assert.equal(decode(Buffer.alloc(1024 * 1024 + 1, 65)).length, 1024 * 1024 + 1);
  assert.throws(() => decode(Buffer.from('version https://git-lfs.github.com/spec/v1\n')));
  assert.throws(() => relative(process.cwd(), path.resolve('..', 'elsewhere.txt')));
  assert.throws(() => relative(process.cwd(), path.resolve('.git', 'config')));
  assert.notEqual(token('file', 'one', 'two'), token('file', 'one', 'three'));
  assert.notEqual(token('id', null, ''), token('id', '', null));
});

test('Git index differs from HEAD, literal Chinese paths, ignored files and restore safety', async () => {
  const folder = path.resolve('.test');
  const dir = await fs.mkdtemp(path.join(folder, 'probe-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=.empty-hooks', ...args], {
      cwd: dir,
      windowsHide: true,
      encoding: 'utf8',
    });
  const repo = new Git('git', dir);
  const name = '带 空格 [1].txt';
  const file = path.join(dir, name);
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    await fs.writeFile(file, 'from HEAD\n');
    await fs.writeFile(path.join(dir, '带 空格 1.txt'), 'other\n');
    await fs.writeFile(path.join(dir, '.gitignore'), 'skip.log\n');
    git('add', '.');
    git(
      '-c',
      'user.name=Local Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'test'
    );
    const saved = '\uFEFF暂存\r\n';
    await fs.writeFile(file, saved);
    git('add', '--', name);
    await fs.writeFile(file, 'unstaged\n');
    assert.equal((await repo.version(file, true)).text, 'from HEAD\n');
    const staged = await repo.version(file);
    assert.deepEqual(await repo.numstat([file, path.join(dir, '带 空格 1.txt')]), [
      { added: 1, removed: 1 },
      { added: 0, removed: 0 },
    ]);
    assert.deepEqual(await repo.indexIds([file, path.join(dir, '未跟踪.txt')]), [staged.id, 'missing']);
    assert.equal(staged.text, saved);
    assert.equal(await readDisk(dir, file), 'unstaged\n');
    assert.equal((await repo.version(path.join(dir, '未跟踪.txt'))).text, null);
    await assert.rejects(repo.version(path.join(dir, 'skip.log')), /忽略/);
    await fs.unlink(file);
    assert.deepEqual(await repo.numstat([file]), [{ added: 0, removed: 1 }]);
    await restoreMissing(dir, file, staged.text!);
    assert.equal(await readDisk(dir, file), saved);
    await assert.rejects(restoreMissing(dir, file, 'would clobber'));
    assert.equal(await readDisk(dir, file), saved);
    assert.equal((await repo.version(file)).id, staged.id);
    const samples = new Map<string, Buffer>([
      ['gone.unknown', Buffer.from('x'.repeat(16000) + '\0')],
      ['staged-deletion', Buffer.from([0xfe, 0x80])],
      ['text-over-binary', Buffer.from([0, 11, 1])],
      ['big.txt', Buffer.alloc(5 * 1024 * 1024 + 1, 32)],
      ['index-only', Buffer.from('text\n')],
      ['zero.txt', Buffer.alloc(0)],
      ['tracked.opaque', Buffer.from('printable bytes')],
      ['binary-pointer', Buffer.from('version https://git-lfs.github.com/spec/v1\n')],
      ['中文 [10].cpp', Buffer.from('int v = 1;\n')],
    ]);
    await fs.writeFile(path.join(dir, '.gitattributes'), '*.opaque binary\n*.special filter=lfs\n');
    for (const [name, bytes] of samples) await fs.writeFile(path.join(dir, name), bytes);
    git('add', '.');
    git(
      '-c',
      'user.name=Local Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'assets'
    );
    await fs.unlink(path.join(dir, 'gone.unknown'));
    await fs.unlink(path.join(dir, 'staged-deletion'));
    await fs.writeFile(path.join(dir, 'text-over-binary'), 'now text\n');
    await fs.writeFile(path.join(dir, 'index-only'), Buffer.from([1, 2, 0, 3]));
    git('add', '--', 'staged-deletion', 'index-only', 'text-over-binary');
    await fs.writeFile(path.join(dir, 'index-only'), 'changed back to text\n');
    const files = [...samples.keys(), 'new.special', 'new.txt'].map((n) => path.join(dir, n));
    const unsupported = await repo.excludedFiles(files, new Set(files));
    assert.deepEqual(
      [...unsupported].map((n) => path.basename(n)).sort(),
      [
        'gone.unknown',
        'staged-deletion',
        'text-over-binary',
        'index-only',
        'tracked.opaque',
        'binary-pointer',
        'new.special',
      ].sort()
    );
    assert.deepEqual(await repo.excludedFiles(files, new Set(files)), unsupported);
    const big = path.join(dir, 'big.txt');
    assert.equal((await repo.version(big)).text!.length, 5 * 1024 * 1024 + 1);
    assert.equal((await repo.versions([big])).get(big)?.text?.length, 5 * 1024 * 1024 + 1);
  } finally {
    if (path.dirname(dir) === folder && path.basename(dir).startsWith('probe-'))
      await fs.rm(dir, { recursive: true, force: true });
  }
});
test('change navigation respects multiline blocks, deleted lines, gaps and explicit lens position', () => {
  const stops = [
    { line: 2, count: 4 },
    { line: 8, count: 0 },
    { line: 12, count: 1 },
  ];
  assert.equal(adjacent(stops, 0, 1), 0);
  assert.equal(adjacent(stops, 4, 1), 1);
  assert.equal(adjacent(stops, 4, -1), undefined);
  assert.equal(adjacent(stops, 7, -1), 0);
  assert.equal(adjacent(stops, 8, -1), 0);
  assert.equal(adjacent(stops, 8, 1), 2);
  assert.equal(adjacent(stops, 12, 1), undefined);
  assert.equal(adjacent(stops, 12, 1, 0), 1);
  assert.equal(adjacent(stops, 0, -1, 2), 1);
});

test('file navigation wraps once and never revisits the starting file', () => {
  const files = ['a', 'b', 'c'];
  assert.deepEqual(surrounding(files, 1, 1), ['c', 'a']);
  assert.deepEqual(surrounding(files, 1, -1), ['a', 'c']);
  assert.deepEqual(surrounding(files, -1, -1), ['c', 'b', 'a']);
  assert.deepEqual(surrounding(['a'], 0, 1), []);
  assert.deepEqual(surrounding([], -1, 1), []);
});
