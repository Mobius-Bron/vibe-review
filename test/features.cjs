const v = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const cmd = (name, ...args) => v.commands.executeCommand('vibeReview.' + name, ...args);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, what) {
  for (let i = 0; i < 75; i++) {
    const result = await test();
    if (result) return result;
    await wait(200);
  }
  throw new Error('Timeout: ' + what);
}
exports.run = async () => {
  const folder = v.workspace.workspaceFolders[0].uri.fsPath;
  const parent = path.dirname(folder);
  const log = (...msg) => fs.appendFileSync(path.join(parent, 'test.log'), msg.join(' ') + '\n');
  const file = (name) => path.join(folder, name);
  const uri = (name) => v.Uri.file(file(name));
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=.empty-hooks',
        '-c',
        'user.name=Local Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      { cwd, encoding: 'utf8', windowsHide: true }
    );
  const history = () => cmd('history');
  const auto = async () => (await history()).filter((x) => x.kind === 'auto');
  const active = () => v.window.activeTextEditor?.document;
  const lenses = async () => v.commands.executeCommand('vscode.executeCodeLensProvider', active().uri, 100);
  const user = uri('example.txt');
  const other = uri('other.txt');
  const extra = uri('Source/new.txt');
  const marker = path.join(parent, 'restart-marker');
  try {
    assert.equal(path.basename(folder), 'ReviewProbe');
    assert.equal(fs.readFileSync(file('.probe-marker'), 'utf8'), 'temporary-vibe-review-tests');
    const ext = v.extensions.getExtension('vscodetool.vibe-review');
    await ext.activate();
    log('Version', ext.packageJSON.version, 'path', ext.extensionPath);
    const api = (await v.extensions.getExtension('vscode.git').activate()).getAPI(1);
    const repo = await until(() => api.getRepository(user), 'repository');
    await repo.status();
    const branch = git(folder, 'branch', '--show-current').trim();
    if (fs.existsSync(marker)) {
      await cmd('refresh');
      const shown = await cmd('show');
      assert.ok(!shown.files.includes('example.txt'), JSON.stringify(shown));
      assert.equal(shown.tree, true);
      assert.equal(shown.recent, true);
      assert.ok((await history()).some((x) => x.title === 'checkpoint test'));
      log('PASS persistent review, snapshot, layout and sort after fresh VS Code process');
      git(folder, 'switch', '-q', '-c', 'separate-review');
      await cmd('refresh');
      assert.ok((await cmd('show')).files.includes('example.txt'));
      assert.ok(!(await history()).some((x) => x.title === 'checkpoint test'));
      git(folder, 'switch', '-q', branch);
      await cmd('refresh');
      assert.ok(!(await cmd('show')).files.includes('example.txt'));
      assert.ok((await history()).some((x) => x.title === 'checkpoint test'));
      log('PASS branch isolation and returning to original branch');
      const remote = path.join(parent, 'upstream');
      git(parent, 'clone', '--quiet', '--no-hardlinks', folder, remote);
      fs.mkdirSync(path.join(remote, 'incoming'));
      for (let i = 0; i < 16; i++)
        fs.writeFileSync(path.join(remote, 'incoming', i + '.txt'), 'remote ' + i + '\n');
      fs.writeFileSync(path.join(remote, 'gone.txt'), 'remote release\n');
      git(remote, 'add', '.');
      git(remote, 'commit', '-qm', 'incoming');
      const prior = (await auto()).length;
      git(folder, 'pull', '--ff-only', remote, branch);
      await cmd('refresh');
      await wait(2900);
      const after = await cmd('show');
      assert.equal(fs.readFileSync(file('incoming/10.txt'), 'utf8'), 'remote 10\n');
      assert.ok(
        !after.files.some((f) => f.includes('incoming') || f === 'gone.txt' || f === 'example.txt'),
        JSON.stringify(after)
      );
      assert.ok(after.files.includes('other.txt'));
      assert.equal((await auto()).length, prior);
      assert.equal(fs.readFileSync(other.fsPath, 'utf8'), 'different\n');
      log(
        'PASS real git pull --ff-only of 17 files; no incoming changes or extra snapshot; local work preserved'
      );
      assert.equal(await cmd('undo'), 1);
      assert.ok((await cmd('show')).files.includes('example.txt'));
      log('PASS persisted undo and Git refresh');
      // Run the same recovery engine inside the real host. Only the modal and backup sink
      // are substituted here, exclusively in the disposable fixture.
      const { Store } = require('../.test/src/store.js');
      const { recover, rejectionPlan } = require('../.test/src/recovery.js');
      const model = new Store(api);
      const tree = git(folder, 'write-tree');
      const backup = [];
      const run = (
        plan,
        approve = async () => true,
        sink = async (e) => {
          backup.push(e);
        }
      ) => recover(model, plan, 'restore fixture', approve, sink);
      const p = async (uri, desired) => ({ s: await model.snapshot(uri, true), desired });
      const orig = fs.readFileSync(other.fsPath, 'utf8');
      assert.equal(await run([await p(other, 'cancelled\n')], async () => false), 0);
      assert.equal(backup.length, 0);
      await assert.rejects(
        run(
          [await p(other, 'should not save\n')],
          async () => true,
          async () => {
            throw new Error('backup failed');
          }
        ),
        /backup failed/
      );
      assert.equal(fs.readFileSync(other.fsPath, 'utf8'), orig);
      const newFile = uri('restored.txt');
      assert.equal(await run([await p(other, 'restored text\n'), await p(newFile, 'restored file\n')]), 2);
      assert.equal(backup[0].files[0].after, orig);
      assert.equal(fs.readFileSync(other.fsPath, 'utf8'), 'restored text\n');
      assert.equal(fs.readFileSync(newFile.fsPath, 'utf8'), 'restored file\n');
      assert.equal(await run([await p(other, backup[0].files[0].after)]), 1);
      assert.equal(fs.readFileSync(other.fsPath, 'utf8'), orig);
      const oldName = uri('freshly-written.txt');
      await assert.rejects(
        run([await p(oldName, 'wrong\n')], async () => {
          fs.writeFileSync(oldName.fsPath, 'parallel write\n');
          return true;
        })
      );
      assert.equal(fs.readFileSync(oldName.fsPath, 'utf8'), 'parallel write\n');
      assert.equal(git(folder, 'write-tree'), tree);
      log(
        'PASS recovery: cancel, backup failure, two-file restore, undo from backup, concurrent edits and index protection'
      );
      const modified = uri('incoming/0.txt'),
        gone = uri('incoming/1.txt'),
        staged = uri('incoming/2.txt');
      fs.writeFileSync(modified.fsPath, 'first\nmiddle\nlast\n');
      fs.writeFileSync(staged.fsPath, 'only staged\n');
      git(folder, 'add', '--', 'incoming/0.txt', 'incoming/2.txt');
      const beforeTree = git(folder, 'write-tree');
      fs.writeFileSync(modified.fsPath, 'accepted\nmiddle\nreject me\n');
      fs.unlinkSync(gone.fsPath);
      const baseline = await model.snapshot(modified, true);
      model.session.accept(modified.fsPath, { id: baseline.id, text: 'accepted\nmiddle\nlast\n' });
      await model.refresh();
      const rows = await model.rows();
      const sample = [modified, gone, staged, newFile].map((u) => rows.get(u.fsPath));
      assert.equal(sample[2].state, 'staged');
      const reject = await rejectionPlan(model, sample);
      assert.equal(reject.length, 3);
      assert.equal(reject.find((p) => p.s.uri.fsPath === newFile.fsPath).desired, null);
      await assert.rejects(rejectionPlan(model, sample, new Map([[modified.fsPath, 'stale']])));
      assert.equal(await run(reject, async () => false), 0);
      assert.equal(fs.existsSync(newFile.fsPath), true);
      assert.equal(await run(reject.slice(0, 1)), 1);
      assert.equal(fs.readFileSync(modified.fsPath, 'utf8'), 'accepted\nmiddle\nlast\n');
      assert.equal(fs.existsSync(gone.fsPath), false);
      assert.equal(await run(reject.slice(1)), 2);
      assert.equal(fs.readFileSync(gone.fsPath, 'utf8'), 'remote 1\n');
      assert.equal(fs.existsSync(newFile.fsPath), false);
      assert.equal(backup.at(-1).files.find((f) => f.file === newFile.fsPath).after, 'restored file\n');
      assert.equal(fs.readFileSync(staged.fsPath, 'utf8'), 'only staged\n');
      assert.equal(git(folder, 'write-tree'), beforeTree);
      log('PASS reject scope, new file removal, deletion restoration, accepted block and staging protection');
      log('ALL HOST TESTS PASSED');
      return;
    }
    const cfg = v.workspace.getConfiguration('vibeReview');
    await cfg.update('ignore', ['**/Generated/**', '*.skip'], v.ConfigurationTarget.Global);
    await cfg.update('snapshotDelay', 1, v.ConfigurationTarget.Global);
    fs.mkdirSync(file('Source/Generated'), { recursive: true });
    fs.writeFileSync(file('Source/Generated/a.cpp'), 'ignored');
    fs.writeFileSync(file('a.skip'), 'ignored');
    fs.writeFileSync(file('Source/BP_Player.uasset'), 'UE asset placeholder');
    fs.writeFileSync(file('Source/Avatar.png'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(file('Source/opaque-data'), Buffer.from([0, 1, 2]));
    fs.writeFileSync(user.fsPath, 'alpha\nbeta\nc\nd\nold changed\n');
    fs.writeFileSync(extra.fsPath, 'new\n');
    fs.writeFileSync(other.fsPath, 'different\n');
    fs.utimesSync(extra.fsPath, new Date(Date.now() - 30000), new Date(Date.now() - 30000));
    await cmd('refresh');
    let shown = await cmd('show');
    assert.equal(shown.files.length, 3, JSON.stringify(shown));
    assert.ok(!shown.files.some((f) => /skip|Generated/.test(f)));
    await cmd('toggleTree');
    await cmd('toggleSort');
    shown = await cmd('show');
    assert.ok(shown.roots.includes('Source'), JSON.stringify(shown));
    assert.equal(shown.recent, true);
    assert.match(shown.files.at(-1), /new.txt$/);
    log('PASS ignore patterns, tree folders and recent sorting');
    assert.equal(await cmd('selectFile', user), 1);
    assert.equal(await cmd('selectFile', extra), 2);
    assert.equal(await cmd('invert'), 1);
    assert.equal(await cmd('selectAll'), 3);
    assert.equal(await cmd('selectNone'), 0);
    assert.equal(await cmd('setSelection', [user, extra]), 2);
    assert.deepEqual(await cmd('acceptSelected'), { accepted: 2, skipped: 0 });
    assert.deepEqual((await cmd('show')).files, ['other.txt']);
    assert.equal(await cmd('undo'), 2);
    log('PASS manual checkbox subset, select all, invert, accept and undo');
    await cmd('inline', user);
    await until(() => active()?.uri.scheme === 'vibe-inline', 'unified doc');
    assert.ok(
      active()
        .getText()
        .replace(/\r/g, '')
        .includes('− a\n− b\n+ alpha\n+ beta\n  c\n  d\n− e\n+ old changed')
    );
    const getLens = async (name) => (await lenses()).find((x) => x.command?.command === 'vibeReview.' + name);
    const runLens = (l) => v.commands.executeCommand(l.command.command, ...l.command.arguments);
    await cmd('next');
    assert.equal(v.window.activeTextEditor.selection.active.line, 6);
    await cmd('prev');
    assert.equal(v.window.activeTextEditor.selection.active.line, 0);
    await cmd('nextFile');
    await until(
      () => active()?.uri.scheme === 'vibe-inline' && active().uri.fsPath !== user.fsPath,
      'inline next file'
    );
    await cmd('prevFile');
    await until(
      () => active()?.uri.fsPath === user.fsPath && active().uri.scheme === 'vibe-inline',
      'inline previous file'
    );
    await cmd('prev');
    log('PASS quick navigation within and between unified editors');
    await runLens(await getLens('fold'));
    await until(() => active().getText().includes('已折叠 2 行'), 'fold old lines');
    await runLens(await getLens('fold'));
    await until(() => active().getText().includes('− a'), 'expand lines');
    await runLens(await getLens('accept'));
    await until(
      () => !active().getText().includes('− a') && active().getText().includes('− e'),
      'inline accept'
    );
    await cmd('undo');
    await cmd('editSource');
    assert.equal(active().uri.scheme, 'file');
    log('PASS unified all-lines editor, CodeLens, collapse, accept, source mapping');
    await v.window.showTextDocument(uri('gone.txt'), { preview: false });
    assert.equal(await cmd('openAll'), 3);
    const tabs = () => v.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => t.input?.uri?.fsPath);
    assert.ok(tabs().includes(extra.fsPath) && tabs().includes(user.fsPath) && tabs().includes(other.fsPath));
    assert.ok((await cmd('closeOthers')) >= 1);
    await until(() => !tabs().includes(file('gone.txt')), 'close unrelated');
    assert.ok(tabs().includes(extra.fsPath));
    log('PASS open all modified and close unrelated tabs');
    await until(async () => (await auto()).some((x) => x.files.includes('example.txt')), 'auto batch');
    const manual = await cmd('snapshot', 'checkpoint test');
    assert.ok(manual);
    assert.ok((await history()).find((e) => e.id === manual)?.files.length === 3);
    await cmd('snapshotDiff', { entry: { id: manual }, item: { file: user.fsPath } });
    const diff = await until(() => {
      const input = v.window.tabGroups.activeTabGroup.activeTab?.input;
      return input?.original?.scheme === 'vibe-history' && input;
    }, 'history file diff');
    assert.equal(
      (await v.workspace.openTextDocument(diff.modified)).getText().replace(/\r/g, ''),
      'alpha\nbeta\nc\nd\nold changed\n'
    );
    const prior = (await auto()).length;
    fs.writeFileSync(extra.fsPath, 'new\nnext\n');
    await cmd('refresh');
    await until(async () => (await auto()).length > prior, 'second batch');
    assert.equal((await auto())[0].files.length, 1);
    log('PASS manual snapshot and timed automatic batches');
    assert.equal(await cmd('acceptFile', user), true);
    await cmd('refresh');
    assert.ok(!(await cmd('show')).files.includes('example.txt'));
    fs.writeFileSync(marker, 'run second process');
    log('READY FOR RESTART');
  } catch (e) {
    log('FAIL', e.stack || e);
    throw e;
  }
};
