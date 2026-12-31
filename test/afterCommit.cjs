const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const v = require('vscode');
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
        'commit.gpgSign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=local@example.invalid',
        ...args,
      ],
      { cwd: root, encoding: 'utf8', windowsHide: true }
    );
  const remote = path.join(root, '..', 'local.git');
  const push = () => {
    git('commit', '-qm', 'local changes');
    git('push', '-q', remote, 'HEAD:refs/heads/main');
  };
  try {
    const ext = v.extensions.getExtension('vscodetool.vibe-review');
    await ext.activate();
    log('Active ' + ext.packageJSON.version + ' ' + ext.extensionPath);
    const api = (await v.extensions.getExtension('vscode.git').activate()).getAPI(1);
    for (let n = 0; n < 100 && !api.getRepository(uri('example.txt')); n++)
      await new Promise((r) => setTimeout(r, 100));
    assert.ok(api.getRepository(uri('example.txt')));
    git('init', '--bare', '-q', remote);
    fs.mkdirSync(file('Generated'));
    const temp = Array.from({ length: 46 }, (_, i) => 'Generated/temporary-' + i + '.json');
    for (const name of temp) fs.writeFileSync(file(name), '{"id":1}\n');
    fs.writeFileSync(file('example.txt'), 'to commit\n');
    fs.writeFileSync(file('other.txt'), 'prior work\n');
    fs.writeFileSync(file('new.cpp'), 'int i;\n');
    assert.equal(await cmd('start'), 49);
    assert.equal(await cmd('selectAll'), 0);
    log('PASS pre-round files protected');
    for (const name of temp) fs.unlinkSync(file(name));
    git('add', '--', 'example.txt');
    push();
    fs.writeFileSync(file('new.cpp'), 'int i;\nint j;\n');
    fs.writeFileSync(file('new.h'), '#pragma once\n');
    await cmd('refresh');
    let state = await cmd('show');
    assert.deepEqual(state.files.slice().sort(), ['new.cpp', 'new.h', 'other.txt']);
    assert.deepEqual(state.groups, { added: 2, modified: 1 });
    assert.equal(await cmd('selectAll'), 2);
    assert.equal(await cmd('selectNone'), 0);
    assert.equal(await cmd('resumeFile', uri('other.txt')), true);
    assert.equal(await cmd('selectFile', uri('other.txt')), 1);
    assert.equal(await cmd('selectFile', uri('new.cpp')), 2);
    assert.equal(await cmd('selectFile', uri('other.txt')), 1);
    assert.equal(await cmd('selectAll'), 3);
    await cmd('refresh');
    assert.equal((await cmd('show')).selected, 3);
    assert.equal(await cmd('invert'), 0);
    log(
      'PASS partial commit and local push removed 46 stale JSON paths and retained real changes, single/multi/all checks'
    );
    const { Store } = require('../.test/src/store.js');
    const { ReviewTree } = require('../.test/src/views.js');
    const model = new Store(api);
    const review = new ReviewTree(model);
    const saved = new Map(temp.map((name) => [uri(name).fsPath, { id: 'missing', text: '{}\n' }]));
    saved.set(uri('example.txt').fsPath, {
      id: (await model.snapshot(uri('example.txt'), true)).id,
      text: 'stale baseline',
    });
    model.session.start(saved);
    model.invalidate();
    review.setRows(await model.rows());
    assert.equal(model.session.anchors.size, 0);
    assert.equal((await model.reviewRows()).size, 3);
    assert.equal(
      (await model.reviewRows([uri(temp[0]).fsPath])).size,
      4,
      'history may compare a disappeared path separately'
    );
    assert.equal((await model.rows()).size, 3, 'history must never add a vanished file to the review');
    for (const provider of [review, review.explorerProvider]) {
      const nodes = await provider.getChildren();
      const summary = nodes[0],
        group = nodes.find((n) => n.category === 'added');
      const files = await provider.getChildren(group);
      const checked = (node) => provider.getTreeItem(node).checkboxState?.state;
      assert.equal(checked(summary), v.TreeItemCheckboxState.Unchecked);
      assert.equal(checked(files[0]), v.TreeItemCheckboxState.Unchecked);
      review.check([files[0]], true);
      assert.equal(checked(files[0]), v.TreeItemCheckboxState.Checked);
      review.check(files, true);
      assert.equal(checked(group), v.TreeItemCheckboxState.Checked);
      assert.equal(checked(summary), v.TreeItemCheckboxState.Unchecked);
      review.check([summary], true);
      assert.equal(checked(summary), v.TreeItemCheckboxState.Checked);
      assert.equal(review.chosen.length, 3);
      review.check([summary], false);
      assert.equal(review.chosen.length, 0);
    }
    review.treeLayout = true;
    review.setRows(await model.rows());
    review.check([(await review.getChildren())[0]], true);
    assert.equal(review.chosen.length, 3);
    review.didChange.dispose();
    log('PASS stale session reconciliation and actual checkbox states in both tree providers');
    fs.writeFileSync(file(temp[0]), '{"id":1}\n');
    fs.writeFileSync(file('empty.txt'), '');
    await cmd('refresh');
    assert.equal(await cmd('selectAll'), 5);
    const doc = await v.workspace.openTextDocument(uri('gone.txt'));
    const ed = await v.window.showTextDocument(doc);
    await ed.edit((e) => e.insert(new v.Position(0, 0), 'unsaved\n'));
    git('add', '--', 'new.cpp', 'new.h', 'other.txt', 'Generated', 'empty.txt');
    push();
    await cmd('refresh');
    state = await cmd('show');
    assert.deepEqual(state.files, ['gone.txt']);
    assert.equal(state.selected, 0);
    assert.ok(doc.isDirty);
    assert.equal(await cmd('selectAll'), 1);
    assert.equal(fs.readFileSync(file('gone.txt'), 'utf8'), 'deleted line\n');
    await doc.save();
    git('add', '--', 'gone.txt');
    push();
    await cmd('refresh');
    state = await cmd('show');
    assert.deepEqual(state.files, []);
    assert.equal(state.selected, 0);
    assert.equal(await cmd('selectAll'), 0);
    log(
      'PASS deleted files can reappear, empty additions and dirty editors survive, submitted selections are pruned'
    );
    log('ALL HOST TESTS PASSED');
  } catch (e) {
    log('FAIL ' + e.stack);
    throw e;
  }
};
