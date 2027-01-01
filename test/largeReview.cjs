const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const v = require('vscode');
const { Git } = require('../.test/src/git.js');
const { Store } = require('../.test/src/store.js');
const cmd = (name, ...args) => v.commands.executeCommand('vibeReview.' + name, ...args);

exports.run = async function () {
  const root = v.workspace.workspaceFolders[0].uri.fsPath;
  const file = (name) => path.join(root, name);
  const uri = (name) => v.Uri.file(file(name));
  assert.equal(path.basename(root), 'ReviewProbe');
  assert.equal(fs.readFileSync(file('.probe-marker'), 'utf8'), 'temporary-vibe-review-tests');
  const log = (msg) => fs.appendFileSync(path.join(root, '..', 'test.log'), msg + '\n');
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=.empty-hooks',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: root, windowsHide: true, encoding: 'utf8' }
    );
  try {
    const ext = v.extensions.getExtension('vscodetool.vibe-review');
    await ext.activate();
    log('Active ' + ext.packageJSON.version + ' ' + ext.extensionPath);
    const api = (await v.extensions.getExtension('vscode.git').activate()).getAPI(1);
    for (let n = 0; n < 100 && !api.getRepository(uri('example.txt')); n++)
      await new Promise((r) => setTimeout(r, 100));
    assert.ok(api.getRepository(uri('example.txt')));
    for (let i = 0; i < 226; i++) fs.writeFileSync(file('test' + i + '.cpp'), 'int old = ' + i + ';\n');
    const largeText = (prefix) => prefix + '\n' + '0123456789abcdef'.repeat(1114112) + '\n';
    fs.writeFileSync(file('large.txt'), largeText('baseline'));
    fs.writeFileSync(file('.gitignore'), 'ignore-me.h\n');
    git('add', '.');
    git('commit', '-qm', 'large baseline');
    for (let i = 0; i < 215; i++) fs.writeFileSync(file('test' + i + '.cpp'), 'int changed = ' + i + ';\n');
    for (let i = 215; i < 226; i++) fs.unlinkSync(file('test' + i + '.cpp'));
    for (let i = 0; i < 155; i++) fs.writeFileSync(file('added' + i + '.h'), 'int added = ' + i + ';\n');
    fs.writeFileSync(file('ignore-me.h'), 'ignored\n');
    const before = git('status', '--porcelain=v1', '-z', '-uall');
    await cmd('refresh');
    const initial = await cmd('show');
    assert.equal(initial.files.length, 381);
    assert.deepEqual(initial.groups, { modified: 215, added: 155, deleted: 11 });
    // Force a fresh facade per lookup even on hosts which reuse repository objects.
    const store = new Store({
      git: api.git,
      repositories: api.repositories,
      getRepository: (u) => {
        const r = api.getRepository(u);
        return r ? { rootUri: r.rootUri, state: r.state } : null;
      },
    });
    const read = Git.prototype.read;
    let calls = 0;
    Git.prototype.read = function (...args) {
      calls++;
      return read.apply(this, args);
    };
    try {
      store.invalidate();
      const rows = await store.rows();
      assert.equal(rows.size, 381);
      assert.ok(calls <= 8, 'scans should batch by root: ' + calls);
      log('PASS 381 files scanned with ' + calls + ' Git calls across distinct repository wrappers');
      const versions = await store.indexVersions([uri('added0.h').fsPath, uri('ignore-me.h').fsPath]);
      assert.equal(versions.get(uri('added0.h').fsPath).id, 'missing');
      assert.equal(versions.has(uri('ignore-me.h').fsPath), false);
    } finally {
      Git.prototype.read = read;
    }
    assert.equal(await cmd('acceptFile', uri('test0.cpp')), true);
    let state = await cmd('show');
    assert.equal(state.files.length, 380);
    assert.ok(!state.files.includes('test0.cpp'));
    assert.equal(await cmd('selectFile', uri('added0.h')), 1);
    assert.equal(await cmd('selectFile', uri('test215.cpp')), 2);
    const scans = Promise.all([cmd('refresh'), cmd('refresh')]);
    assert.deepEqual(await cmd('acceptSelected'), { accepted: 2, skipped: 0 });
    await scans;
    state = await cmd('show');
    assert.equal(state.selected, 0);
    assert.equal(state.files.length, 378);
    for (const f of ['added0.h', 'test215.cpp', 'test0.cpp']) assert.ok(!state.files.includes(f));
    log('PASS single and checked files stay removed across overlapping Git refreshes');
    assert.equal(await cmd('undo'), 2);
    assert.equal(await cmd('selectAll'), 380);
    const start = Date.now();
    assert.deepEqual(await cmd('acceptSelected'), { accepted: 380, skipped: 0 });
    log('PASS accepted 380 in ' + (Date.now() - start) + ' ms');
    await cmd('refresh');
    state = await cmd('show');
    assert.deepEqual(state.files, []);
    assert.equal(state.selected, 0);
    assert.equal(git('status', '--porcelain=v1', '-z', '-uall'), before);
    fs.appendFileSync(file('test0.cpp'), 'int next;\n');
    await cmd('refresh');
    assert.deepEqual((await cmd('show')).files, ['test0.cpp']);
    log('PASS accept clears list without altering Git, subsequent edit reappears alone');
    // Exactly 500 distinct confirmed paths, followed by a one-file action.
    for (let i = 0; i < 119; i++) fs.writeFileSync(file('more' + i + '.h'), 'int next;\n');
    await cmd('refresh');
    assert.deepEqual(await cmd('acceptAll'), { accepted: 120, skipped: 0 });
    fs.writeFileSync(file('single501.txt'), 'one\n');
    await cmd('refresh');
    assert.equal(await cmd('acceptFile', uri('single501.txt')), true);
    assert.deepEqual((await cmd('show')).files, []);
    log('PASS the 501st file can be accepted individually');
    for (let i = 0; i < 600; i++) fs.writeFileSync(file('batch' + i + '.h'), 'int value = ' + i + ';\n');
    fs.writeFileSync(file('large.txt'), largeText('changed'));
    await cmd('refresh');
    assert.equal((await cmd('show')).files.length, 601);
    const status = git('status', '--porcelain=v1', '-z', '-uall');
    const point = await cmd('snapshot', 'over 32M characters');
    const snap = (await cmd('history')).find((x) => x.id === point);
    assert.equal(snap.files.length, 1102);
    assert.ok(snap.files.includes('large.txt'));
    log('PASS 1102-file manual snapshot with a 17 MiB tracked file');
    const { rejectionPlan, recover } = require('../.test/src/recovery.js');
    const check = new Store(api);
    const group = [...(await check.rows()).values()].filter((r) =>
      /^(batch\d+\.h|large\.txt)$/.test(path.basename(r.uri.fsPath))
    );
    const plan = await rejectionPlan(check, group);
    assert.equal(plan.length, 601);
    await assert.rejects(
      recover(
        check,
        plan,
        'test backup',
        async () => true,
        async (entry) => {
          assert.equal(entry.files.length, 601);
          throw Error('simulated backup failure');
        }
      ),
      /simulated backup failure/
    );
    assert.equal(git('status', '--porcelain=v1', '-z', '-uall'), status);
    log('PASS 601-file reject preflight, backup failure leaves all files intact');
    assert.equal(await cmd('selectAll'), 601);
    assert.deepEqual(await cmd('acceptSelected'), { accepted: 601, skipped: 0 });
    assert.deepEqual((await cmd('show')).files, []);
    assert.equal(await cmd('undo'), 601);
    assert.equal((await cmd('show')).files.length, 601);
    assert.equal(await cmd('start'), 1102);
    assert.equal(await cmd('selectAll'), 0);
    assert.equal(git('status', '--porcelain=v1', '-z', '-uall'), status);
    assert.equal(fs.readFileSync(file('large.txt'), 'utf8'), largeText('changed'));
    log('PASS 601-file selection and one undo, new round protects 1102 files, Git unchanged');
    log('ALL HOST TESTS PASSED');
  } catch (e) {
    log('FAIL ' + e.stack);
    throw e;
  }
};
